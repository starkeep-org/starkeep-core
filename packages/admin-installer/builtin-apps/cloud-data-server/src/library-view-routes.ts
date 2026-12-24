/**
 * The four requests that start, list and end the views of a library (STA-461),
 * below `/apps/<app>/data/library-views`:
 *
 * - `GET /` lists the views and invitations that the person gave, and the views
 *   that the person received, for this app.
 * - `POST /` makes an invitation. Its code appears in this one answer, and the
 *   row keeps the hash alone.
 * - `POST /accept` turns the invitation of a code into a view for the person.
 * - `DELETE /<id>` ends a view or takes an invitation back, for either person.
 *
 * Each one acts for the person in the own library, so it takes an
 * {@link OwnScope}. The reads of a view stand in `library-views.ts`.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import { postgresCompiler, withOccRetry, type DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { forgetViewsOf, LIBRARY_VIEWS_ROUTE, offerOfManifest, VIEW_ID } from "./library-views.js";
import type { OwnScope } from "./request-scope.js";

/** How long an invitation waits for somebody to accept it. */
const INVITATION_LIFE_MS = 7 * 24 * 60 * 60 * 1000;

/** What `randomBytes(32)` gives as base64url. */
const CODE = /^[A-Za-z0-9_-]{43}$/;

interface ViewRow {
  id: string;
  owner_user_id: string;
  owner_email: string;
  app_id: string;
  viewer_user_id: string | null;
  viewer_email: string | null;
  code_hash: string | null;
  code_expires_at_ms: number | string | null;
  created_at_ms: number | string;
  accepted_at_ms: number | string | null;
  opens: string;
}

const compiler = postgresCompiler as unknown as Kysely<{
  "platform.library_views": ViewRow;
  "platform.app_registry": { app_id: string; manifest: string };
}>;
const TABLE = CLOUD_TABLES.libraryViews;

type ManagingRoute =
  | { readonly kind: "list" | "invite" | "accept" }
  | { readonly kind: "end"; readonly id: string };

/** The managing request that a method and a path name, or null. */
export function libraryViewRouteOf(method: string, subPath: string): ManagingRoute | null {
  if (subPath === LIBRARY_VIEWS_ROUTE) {
    return method === "GET" ? { kind: "list" } : method === "POST" ? { kind: "invite" } : null;
  }
  if (!subPath.startsWith(`${LIBRARY_VIEWS_ROUTE}/`)) return null;
  const rest = subPath.slice(LIBRARY_VIEWS_ROUTE.length + 1);
  if (method === "POST" && rest === "accept") return { kind: "accept" };
  return method === "DELETE" && VIEW_ID.test(rest) ? { kind: "end", id: rest } : null;
}

export interface LibraryViewAnswer {
  readonly status: number;
  readonly body: unknown;
}

const refusal = (status: number, error: string, code?: string): LibraryViewAnswer => ({
  status,
  body: { error, ...(code ? { code } : {}) },
});

const NEEDS_ADDRESS = refusal(
  403,
  "This account has no confirmed email address",
  "NO_CONFIRMED_ADDRESS",
);

interface Statement {
  readonly sql: string;
  readonly parameters: readonly unknown[];
}
const rowsOf = async <T>(client: DatabaseClient, { sql, parameters }: Statement) =>
  (await client.query(sql, [...parameters])).rows as unknown as T[];

const hashOf = (code: string) => createHash("sha256").update(code).digest("hex");

/**
 * Answer one managing request. `address` is the email address of the person's
 * verified token, or null when the token marks none as confirmed: each person
 * reads the other's address, so an unconfirmed one could name somebody else.
 */
export async function answerLibraryViewRoute(
  route: ManagingRoute,
  person: { readonly scope: OwnScope; readonly address: string | null },
  body: Buffer,
  client: DatabaseClient,
  nowMs: number = Date.now(),
): Promise<LibraryViewAnswer> {
  const { scope, address } = person;
  switch (route.kind) {
    case "list":
      return list(client, scope, nowMs);
    case "invite":
      return address === null ? NEEDS_ADDRESS : invite(client, scope, address, nowMs);
    case "accept":
      return address === null ? NEEDS_ADDRESS : accept(client, scope, address, codeOf(body), nowMs);
    case "end":
      return end(client, scope, route.id);
  }
}

async function list(
  client: DatabaseClient,
  { personId, appId }: OwnScope,
  nowMs: number,
): Promise<LibraryViewAnswer> {
  const rows = await withOccRetry("library-views", () =>
    rowsOf<ViewRow>(
      client,
      compiler
        .selectFrom(TABLE)
        .selectAll()
        .where("app_id", "=", appId)
        .where((eb) =>
          eb.or([eb("owner_user_id", "=", personId), eb("viewer_user_id", "=", personId)]),
        )
        .orderBy("created_at_ms", "desc")
        .orderBy("id", "desc")
        .compile(),
    ),
  );
  // Two invitations accepted in the same moment can leave two rows for one pair.
  const pairs = new Set<string>();
  const isFirst = (person: string) => !pairs.has(person) && pairs.add(person);
  const given = rows
    .filter((row) => row.owner_user_id === personId)
    .filter((row) =>
      row.viewer_user_id === null
        ? Number(row.code_expires_at_ms) > nowMs
        : isFirst(row.viewer_user_id),
    )
    .map((row) => ({
      id: row.id,
      viewerEmail: row.viewer_email,
      expiresAt: row.viewer_user_id === null ? Number(row.code_expires_at_ms) : null,
    }));
  pairs.clear();
  const received = rows
    .filter((row) => row.viewer_user_id === personId && isFirst(row.owner_user_id))
    .map((row) => ({ id: row.id, ownerEmail: row.owner_email }));
  return { status: 200, body: { given, received } };
}

async function invite(
  client: DatabaseClient,
  { personId, appId }: OwnScope,
  address: string,
  nowMs: number,
): Promise<LibraryViewAnswer> {
  const [app] = await rowsOf<{ manifest: string }>(
    client,
    compiler
      .selectFrom(CLOUD_TABLES.appRegistry)
      .select("manifest")
      .where("app_id", "=", appId)
      .compile(),
  );
  // The offer is the cloud operator's approval, so an app without one opens nothing.
  const offer = offerOfManifest(app?.manifest);
  if (!offer) return refusal(403, "This app does not let anybody view a library");

  const code = randomBytes(32).toString("base64url");
  const row: ViewRow = {
    id: randomUUID(),
    owner_user_id: personId,
    owner_email: address,
    app_id: appId,
    viewer_user_id: null,
    viewer_email: null,
    code_hash: hashOf(code),
    code_expires_at_ms: nowMs + INVITATION_LIFE_MS,
    created_at_ms: nowMs,
    accepted_at_ms: null,
    opens: JSON.stringify(offer),
  };
  await inTransaction(client, async () => {
    await rowsOf(client, compiler.insertInto(TABLE).values(row).compile());
    // An expired invitation opens nothing, and nobody sees it any more.
    await rowsOf(
      client,
      compiler
        .deleteFrom(TABLE)
        .where("owner_user_id", "=", personId)
        .where("app_id", "=", appId)
        .where("viewer_user_id", "is", null)
        .where("code_expires_at_ms", "<=", nowMs)
        .compile(),
    );
  });
  return { status: 200, body: { id: row.id, code, expiresAt: row.code_expires_at_ms } };
}

/** The code of a body `{ "code": … }`, or null for a body without a possible one. */
function codeOf(body: Buffer): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  const code = (parsed as { code?: unknown } | null)?.code;
  return typeof code === "string" && CODE.test(code) ? code : null;
}

async function accept(
  client: DatabaseClient,
  { personId, appId }: OwnScope,
  address: string,
  code: string | null,
  nowMs: number,
): Promise<LibraryViewAnswer> {
  // One answer for an unknown, a used and an expired code, and for one of another
  // app, so nobody learns whether a code ever existed.
  const gone = refusal(404, "This link no longer works", "NO_INVITATION");
  if (code === null) return gone;
  const hash = hashOf(code);

  const accepted = await inTransaction(client, async () => {
    const [invitation] = await rowsOf<Pick<ViewRow, "owner_user_id">>(
      client,
      compiler
        .selectFrom(TABLE)
        .select("owner_user_id")
        .where("code_hash", "=", hash)
        .where("app_id", "=", appId)
        .where("viewer_user_id", "is", null)
        .where("code_expires_at_ms", ">", nowMs)
        .compile(),
    );
    if (!invitation) return null;
    if (invitation.owner_user_id === personId) return "own" as const;
    // One statement decides who wins. The conditions stand here again, because
    // another person can accept between the two statements.
    const [view] = await rowsOf<Pick<ViewRow, "id" | "owner_user_id" | "owner_email">>(
      client,
      compiler
        .updateTable(TABLE)
        .set({
          viewer_user_id: personId,
          viewer_email: address,
          code_hash: null,
          code_expires_at_ms: null,
          accepted_at_ms: nowMs,
        })
        .where("code_hash", "=", hash)
        .where("app_id", "=", appId)
        .where("viewer_user_id", "is", null)
        .where("code_expires_at_ms", ">", nowMs)
        .where("owner_user_id", "<>", personId)
        .returning(["id", "owner_user_id", "owner_email"])
        .compile(),
    );
    if (!view) return null;
    // The new view replaces an older one of the same two people.
    await rowsOf(
      client,
      compiler
        .deleteFrom(TABLE)
        .where("owner_user_id", "=", view.owner_user_id)
        .where("viewer_user_id", "=", personId)
        .where("app_id", "=", appId)
        .where("id", "<>", view.id)
        .compile(),
    );
    return view;
  });
  if (accepted === null) return gone;
  if (accepted === "own") return refusal(409, "This is your own link", "OWN_INVITATION");
  forgetViewsOf([accepted.owner_user_id, personId]);
  return { status: 200, body: { id: accepted.id, ownerEmail: accepted.owner_email } };
}

/**
 * End a view, or take an invitation back. A view of two other people answers as
 * one that is gone, and stays.
 */
async function end(
  client: DatabaseClient,
  { personId, appId }: OwnScope,
  id: string,
): Promise<LibraryViewAnswer> {
  const ended = await inTransaction(client, async () => {
    const [row] = await rowsOf<ViewRow>(
      client,
      compiler
        .deleteFrom(TABLE)
        .where("id", "=", id)
        .where("app_id", "=", appId)
        .where((eb) =>
          eb.or([eb("owner_user_id", "=", personId), eb("viewer_user_id", "=", personId)]),
        )
        .returningAll()
        .compile(),
    );
    // Every other row of the same two people goes too: two invitations accepted
    // in the same moment could otherwise keep the library open.
    if (row?.viewer_user_id) {
      await rowsOf(
        client,
        compiler
          .deleteFrom(TABLE)
          .where("owner_user_id", "=", row.owner_user_id)
          .where("viewer_user_id", "=", row.viewer_user_id)
          .where("app_id", "=", appId)
          .compile(),
      );
    }
    return row;
  });
  if (ended) forgetViewsOf([ended.owner_user_id, ended.viewer_user_id ?? ""]);
  return { status: 200, body: {} };
}

/** Run `work` in one transaction, again from its start when another writer came first. */
function inTransaction<T>(client: DatabaseClient, work: () => Promise<T>): Promise<T> {
  return withOccRetry("library-views", async () => {
    await client.query("BEGIN");
    try {
      const result = await work();
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}
