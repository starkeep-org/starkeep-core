/**
 * A stand-in for the cloud's app shared data: the addresses below
 * `/apps/<appId>/app-data/sets`, for one app and a list of people.
 *
 * The stand-in checks the app's signature and the person's token, as the cloud
 * does. Queries, value checks and the answers of a write come from the
 * platform's own code over SQLite in memory. The rule about who may change an
 * entry is the stand-in's own.
 *
 * It answers one request at a time, so it shows nothing about two requests at
 * the same moment.
 */
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  APP_ID_HEADER,
  APP_SERVER_HEADER,
  APP_SIG_HEADER,
  APP_SIG_MAX_SKEW_MS,
  APP_TS_HEADER,
  USER_TOKEN_HEADER,
  canonicalSignedPath,
  type AppCredentials,
} from "@starkeep/app-client";
import {
  createAppSpecificFactory,
  queryParamsFrom,
  refuseMisplacedConditions,
  rowWriteResponse,
} from "@starkeep/common-data-api";
import {
  APP_NOT_ALLOWED,
  AUTHOR_COLUMN,
  ENTRY_TOO_LARGE,
  EVERYONE_SET_ID,
  NOT_AUTHOR,
  SHARED_ENTRY_MAX_BYTES,
  createHLCClock,
  sharedEntryBytes,
} from "@starkeep/protocol-primitives";
import {
  MockObjectStorageAdapter,
  appRowFields,
  classifySkippedWrite,
} from "@starkeep/storage-adapter";
import {
  SqliteAppSyncableApplier,
  appSyncableNamespaceTables,
  appSyncableTableName,
  createAppSyncableTables,
  type SyncableTableDeclaration,
} from "@starkeep/storage-sqlite";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";

/** A shared table, as a manifest's `appSharedData.tables` declares it. */
export type FakeSharedTable = SyncableTableDeclaration & {
  readonly changeBy: "author" | "everyone";
};

export interface FakePerson {
  readonly id: string;
  /** The name that an admin typed, or null. */
  name: string | null;
  /** Whether an admin lets the person use the app. */
  mayUseApp: boolean;
  readonly admin: boolean;
}

export interface FakeSharedData {
  /** Credentials for `@starkeep/app-client`. The address exists only in {@link FakeSharedData.fetch}. */
  readonly creds: AppCredentials;
  readonly people: readonly FakePerson[];
  /** The ID token of a person, for the `userToken` of a call. */
  tokenOf(personId: string): string;
  /** Answers a request as the cloud would. A test puts it in the place of `fetch`. */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  close(): void;
}

export interface FakeSharedDataOptions {
  readonly appId: string;
  readonly tables: readonly FakeSharedTable[];
  readonly people: readonly FakePerson[];
}

type Row = Record<string, unknown>;

const HOST = "https://cloud.invalid";

export function createFakeSharedData(options: FakeSharedDataOptions): FakeSharedData {
  const { appId, people } = options;
  const hmacSecret = randomUUID();
  const tokens = new Map<string, FakePerson>(people.map((person) => [randomUUID(), person]));
  const rules = new Map(options.tables.map((table) => [table.name, table.changeBy]));

  const tables = options.tables.map((table) => ({
    ...table,
    columns: [...table.columns, { name: "created_by", type: "text" as const, notNull: true }],
  }));
  const db = nodeSqliteDriver.open(":memory:");
  createAppSyncableTables(db, appId, tables);
  const infos = appSyncableNamespaceTables(db, appId, { tables });
  const namespace = {
    appId,
    tables: infos,
    tableNames: infos.map((info) => info.name),
    filesEnabled: false,
  };
  const store = {
    get: (id: string) => (id === appId ? namespace : null),
    list: () => [namespace],
  };
  const rows = createAppSpecificFactory({
    namespace: store,
    applier: new SqliteAppSyncableApplier(db, store),
    fileStorage: new MockObjectStorageAdapter(),
    clock: createHLCClock({ nodeId: "stand-in" }),
    userId: () => EVERYONE_SET_ID,
  })({ subjectType: "app", subjectId: appId })!;

  /** The stored entry with this key, deleted or not, or undefined without one. */
  function heldOf(table: string, key: Row): Row | undefined {
    const info = infos.find((candidate) => candidate.name === table);
    if (!info) return undefined;
    const values = info.pkColumns.map((column) => key[column]);
    if (values.some((value) => typeof value !== "string" && typeof value !== "number"))
      return undefined;
    const where = info.pkColumns.map((column) => `"${column}" = ?`).join(" AND ");
    return db
      .prepare(`SELECT * FROM "${appSyncableTableName(appId, table)}" WHERE ${where}`)
      .get(...(values as (string | number)[])) as Row | undefined;
  }

  /** Whether an entry with these values is larger than the cloud takes. */
  function isTooLarge(table: string, after: Row): boolean {
    const info = infos.find((candidate) => candidate.name === table);
    if (!info) return false;
    const columns = [...info.pkColumns, ...appRowFields(info)].filter((c) => c !== AUTHOR_COLUMN);
    return sharedEntryBytes(columns.map((column) => after[column])) > SHARED_ENTRY_MAX_BYTES;
  }

  async function answerRows(
    method: string,
    table: string,
    url: URL,
    body: string,
    person: FakePerson,
  ): Promise<Response> {
    if (method === "GET") {
      const result = await rows.query(table, queryParamsFrom(url.searchParams));
      return Response.json(
        result.mode === "rows"
          ? { rows: result.rows, truncated: result.truncated, page_token: result.pageToken }
          : { groups: result.groups, truncated: result.truncated },
      );
    }
    if (method !== "POST" && method !== "PATCH" && method !== "DELETE") {
      return refusal(405, "Method not allowed");
    }
    const sent = JSON.parse(body || "{}") as {
      row?: Row;
      where?: Row;
      patch?: Row;
      ifAbsent?: boolean;
      ifUpdatedAt?: string;
    };
    refuseMisplacedConditions(method, sent);
    const key = method === "POST" ? sent.row : sent.where;
    if (!key) return refusal(400, `${method === "POST" ? "row" : "where"} is required`);
    if (method === "PATCH" && !sent.patch) return refusal(400, "where and patch are required");

    const held = heldOf(table, key);
    const author = held ? String(held[AUTHOR_COLUMN]) : null;
    const mayChange =
      rules.get(table) !== "author" ||
      author === null ||
      author === person.id ||
      (method === "DELETE" && person.admin);
    if (!mayChange) {
      return refusal(403, "Only the person who added the entry may change it", NOT_AUTHOR);
    }

    const { ifAbsent, ifUpdatedAt } = sent;
    const { created_by: _author, ...patch } = sent.patch ?? {};
    const op = method === "POST" ? "insert" : "update";
    const skipped = classifySkippedWrite(op, held, { ifAbsent, ifUpdatedAt });
    const goesOn = skipped === "superseded" || (op === "insert" && skipped === "missing");
    if (method !== "DELETE" && goesOn && isTooLarge(table, { ...held, ...key, ...patch })) {
      const limit = SHARED_ENTRY_MAX_BYTES / 1024;
      return refusal(400, `An entry may hold at most ${limit} KiB`, ENTRY_TOO_LARGE);
    }
    const result =
      method === "POST"
        ? await rows.insertRow(table, { ...key, created_by: author ?? person.id }, { ifAbsent })
        : method === "PATCH"
          ? await rows.updateRow(table, key, patch, { ifUpdatedAt })
          : await rows.deleteRow(table, key, { ifUpdatedAt });
    const answer = rowWriteResponse(method, result);
    return Response.json(answer.body, { status: answer.status });
  }

  function answerPeople(url: URL): Response {
    const ids = url.searchParams.get("ids");
    const shown =
      ids === null
        ? people.filter((person) => person.mayUseApp && person.name !== null)
        : ids.split(",").map((id) => people.find((p) => p.id === id) ?? { id, name: null });
    return Response.json(shown.map(({ id, name }) => (name === null ? { id } : { id, name })));
  }

  async function answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const mount = `/apps/${appId}`;
    if (url.origin !== HOST || !url.pathname.startsWith(`${mount}/`)) {
      throw new TypeError(`The stand-in does not know ${request.url}`);
    }
    const path = url.pathname.slice(mount.length);
    const body = await request.text();
    const signed = signedBy(request, `${path}${url.search}`, body);
    if (!signed) {
      return refusal(401, "Invalid app signature");
    }
    const person = tokens.get(request.headers.get(USER_TOKEN_HEADER) ?? "");
    if (!person) return refusal(401, "Invalid or expired end-user token");
    if (!person.mayUseApp) {
      return refusal(403, "Your account may not use this app", APP_NOT_ALLOWED);
    }

    if (path === "/app-data/sets" && request.method === "GET") {
      return Response.json({ sets: [{ id: EVERYONE_SET_ID, kind: "everyone" }] });
    }
    const set = `/app-data/sets/${EVERYONE_SET_ID}`;
    if (path === `${set}/people` && request.method === "GET") return answerPeople(url);
    const table = path.startsWith(`${set}/db/`) ? path.slice(`${set}/db/`.length) : "";
    if (table === "" || table.includes("/")) return refusal(404, "Not found");
    try {
      return await answerRows(request.method, decodeURIComponent(table), url, body, person);
    } catch (err) {
      return refusal(400, err instanceof Error ? err.message : String(err));
    }
  }

  /** Whether the app signed the request, and whether its own server code marked it. */
  function signedBy(
    request: Request,
    signedPath: string,
    body: string,
  ): "app-server" | "app" | null {
    const ts = Number(request.headers.get(APP_TS_HEADER));
    if (request.headers.get(APP_ID_HEADER) !== appId) return null;
    if (!(Math.abs(Date.now() - ts) <= APP_SIG_MAX_SKEW_MS)) return null;
    const sent = Buffer.from(request.headers.get(APP_SIG_HEADER) ?? "", "hex");
    const signs = (prefix: string): boolean => {
      const text = `${prefix}${appId}:${request.method}:${canonicalSignedPath(signedPath)}:${ts}:`;
      const expected = createHmac("sha256", hmacSecret).update(`${text}${body}`).digest();
      return sent.length === expected.length && timingSafeEqual(sent, expected);
    };
    if (request.headers.has(APP_SERVER_HEADER) && signs("app-server:")) return "app-server";
    return signs("") ? "app" : null;
  }

  let last: Promise<unknown> = Promise.resolve();
  return {
    creds: { appId, hmacSecret, dataServerUrl: `${HOST}/apps/${appId}` },
    people,
    tokenOf(personId) {
      for (const [token, person] of tokens) if (person.id === personId) return token;
      throw new Error(`The stand-in knows no person ${personId}`);
    },
    fetch(input, init) {
      const next = last.then(() => answer(new Request(input, init)));
      last = next.catch(() => undefined);
      return next;
    },
    close: () => nodeSqliteDriver.close(db),
  };
}

function refusal(status: number, error: string, code?: string): Response {
  return Response.json(code === undefined ? { error } : { error, code }, { status });
}
