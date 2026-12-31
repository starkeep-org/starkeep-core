/**
 * The preview picture of a public link: what a chat app shows beside the
 * link's title.
 *
 * The member's own device makes the picture and sends it with the link. The
 * cloud makes none, so no visitor starts such work. One row of
 * `public_sharing.public_share_previews` says what the picture of one link is,
 * and one row of `public_sharing.public_share_preview_bytes` holds its bytes.
 * The database deletes both rows together with the link's row. Code that ends
 * a link therefore deletes the link alone.
 *
 * Aurora DSQL charges a read for the whole row, also for the columns that the
 * query leaves out. So the picture's own address alone reads the table of the
 * bytes, and a list or a page reads the other one.
 *
 * A visitor gets the picture only while the link opens and still shows the
 * record that the picture was made from. The stored row decides nothing by
 * itself: a record that left the album takes the picture out of reach at once.
 */
import { createHash } from "node:crypto";
import { isStarkeepId, type AccessGrants, type StarkeepId } from "@starkeep/protocol-primitives";
import type { DatabaseAdapter } from "@starkeep/storage-adapter";
import { postgresCompiler, type DatabaseClient } from "@starkeep/storage-aurora-dsql";
import type { ExpressionBuilder, Kysely } from "kysely";
import type { APIGatewayResponse } from "./handler-utils.js";
import { cameThroughEdgeCache } from "./origin-header.js";
import { PREVIEW_MAX_BYTES, checkPreviewPicture, type PreviewFormat } from "./preview-picture.js";
import {
  LINK_TOKEN_PATTERN,
  PUBLIC_SHARE_CACHE_SECONDS,
  isFileType,
  loadPublicShareRecord,
  type PublicShareRow,
} from "./public-shares.js";

const PREVIEWS_TABLE = "public_sharing.public_share_previews";
/** Only `answerPublicPreview` reads it; see the head of this file. */
const PREVIEW_BYTES_TABLE = "public_sharing.public_share_preview_bytes";

type Db = Record<string, Record<string, unknown>>;
const compiler = postgresCompiler as unknown as Kysely<Db>;

async function run(
  client: DatabaseClient,
  compiled: { sql: string; parameters: readonly unknown[] },
): Promise<Record<string, unknown>[]> {
  return (await client.query(compiled.sql, [...compiled.parameters])).rows;
}

// ---------------------------------------------------------------------------
// What a device sends and reads
// ---------------------------------------------------------------------------

/** A picture that passed the check, ready to store. */
export interface PreviewPicture {
  /** The record that the picture shows. */
  readonly recordId: string;
  readonly format: PreviewFormat;
  readonly width: number;
  readonly height: number;
  /** A part of the hash of the picture's own bytes. */
  readonly version: string;
  readonly bytes: Buffer;
}

/**
 * A link's picture as its owner's devices see it. The record alone tells
 * whether the picture is current, because a changed file is a record of its own
 * (`contentAddressedId`).
 */
export interface PreviewState {
  readonly recordId: string;
  readonly version: string;
}

export const previewStateOf = ({ recordId, version }: PreviewPicture): PreviewState => ({
  recordId,
  version,
});

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const MAX_BASE64_LENGTH = Math.ceil(PREVIEW_MAX_BYTES / 3) * 4;

/** The `preview` field of an owner's request: `{ recordId, bytes }`, bytes as base64. */
export function parsePreview(
  raw: unknown,
): { ok: true; picture: PreviewPicture } | { ok: false; message: string } {
  const body = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const { recordId, bytes: encoded } = body;
  if (!isStarkeepId(recordId)) {
    return { ok: false, message: "preview needs recordId (a record id)" };
  }
  if (typeof encoded !== "string" || encoded.length % 4 !== 0 || !BASE64.test(encoded)) {
    return { ok: false, message: "preview needs bytes (the picture as base64)" };
  }
  if (encoded.length > MAX_BASE64_LENGTH) {
    return { ok: false, message: `A preview picture holds at most ${PREVIEW_MAX_BYTES} bytes` };
  }
  const bytes = Buffer.from(encoded, "base64");
  const checked = checkPreviewPicture(bytes);
  if (!checked.ok) return checked;
  const { format, width, height } = checked;
  const version = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  return { ok: true, picture: { recordId, format, width, height, version, bytes } };
}

// ---------------------------------------------------------------------------
// The stored picture
// ---------------------------------------------------------------------------

const factsOf = (picture: PreviewPicture) => ({
  record_id: picture.recordId,
  format: picture.format,
  width: picture.width,
  height: picture.height,
  version: picture.version,
});

/** What the pictures of these links are. A link without a picture is absent. */
export async function loadPreviewStates(
  client: DatabaseClient,
  shareIds: readonly string[],
): Promise<Map<string, PreviewState>> {
  if (shareIds.length === 0) return new Map();
  const rows = await run(
    client,
    compiler
      .selectFrom(PREVIEWS_TABLE)
      .select(["share_id", "record_id", "version"])
      .where("share_id", "in", [...shareIds])
      .compile(),
  );
  return new Map(
    rows.map((row) => [
      row.share_id as string,
      { recordId: row.record_id as string, version: row.version as string },
    ]),
  );
}

/**
 * Give a link its picture, or take it away with `null`, when the link still
 * has the picture that the device saw. `seenVersion` names that picture, and
 * null says that the device saw none. Answers false, and changes nothing, when
 * another device came first.
 *
 * The caller runs it in one transaction, so the bytes change together with what
 * the other table says about them.
 */
export async function changePreview(
  client: DatabaseClient,
  shareId: string,
  seenVersion: string | null,
  picture: PreviewPicture | null,
): Promise<boolean> {
  if (!(await changeFacts(client, shareId, seenVersion, picture))) return false;
  if (picture === null) {
    await run(
      client,
      compiler.deleteFrom(PREVIEW_BYTES_TABLE).where("share_id", "=", shareId).compile(),
    );
    return true;
  }
  const { version, bytes } = picture;
  await run(
    client,
    compiler
      .insertInto(PREVIEW_BYTES_TABLE)
      .values({ share_id: shareId, version, bytes })
      .onConflict((oc) => oc.column("share_id").doUpdateSet({ version, bytes }))
      .compile(),
  );
  return true;
}

/** Whether the link still had the picture that the device saw, and now has the new one. */
async function changeFacts(
  client: DatabaseClient,
  shareId: string,
  seenVersion: string | null,
  picture: PreviewPicture | null,
): Promise<boolean> {
  if (seenVersion === null) {
    if (picture === null) return !(await loadPreviewStates(client, [shareId])).has(shareId);
    const added = await run(
      client,
      compiler
        .insertInto(PREVIEWS_TABLE)
        .values({ share_id: shareId, ...factsOf(picture) })
        .onConflict((oc) => oc.column("share_id").doNothing())
        .returning("share_id")
        .compile(),
    );
    return added.length > 0;
  }
  const seenPicture = (eb: ExpressionBuilder<Db, string>) =>
    eb.and([eb("share_id", "=", shareId), eb("version", "=", seenVersion)]);
  const changed = await run(
    client,
    picture === null
      ? compiler.deleteFrom(PREVIEWS_TABLE).where(seenPicture).returning("share_id").compile()
      : compiler
          .updateTable(PREVIEWS_TABLE)
          .set(factsOf(picture))
          .where(seenPicture)
          .returning("share_id")
          .compile(),
  );
  return changed.length > 0;
}

/** Whether the database refused a picture because its link is gone. */
export const isMissingLink = (err: unknown): boolean =>
  (err as { code?: unknown } | null)?.code === "23503";

// ---------------------------------------------------------------------------
// The public address
// ---------------------------------------------------------------------------

/**
 * The link token in `/public-shares/<token>/preview`, or null for any other
 * path. A page names `/public-shares/<token>/preview/<version>.jpg`, and the
 * edge drops the version (`mainAddressOnlyFunctionCode`), so it keeps one copy
 * for each link whatever a visitor puts behind the slash.
 */
export function publicPreviewToken(rawPath: string): string | null {
  const token = rawPath.match(/^\/public-shares\/([^/]+)\/preview$/)?.[1];
  return token !== undefined && LINK_TOKEN_PATTERN.test(token) ? token : null;
}

/** An opened link, as the address of the picture needs it. */
export interface OpenedLink {
  readonly share: PublicShareRow;
  readonly db: DatabaseAdapter;
  readonly grants: AccessGrants;
  readonly client: DatabaseClient;
}

/** Whether a visitor of the link would still meet the record. */
async function stillShows({ share, db, grants }: OpenedLink, recordId: string): Promise<boolean> {
  if (share.source_kind === "record" && share.record_id !== recordId) return false;
  const record = await loadPublicShareRecord(db, grants, recordId);
  if (!record) return false;
  if (share.source_kind === "record") return true;
  if (isFileType(record.type)) return false;
  const labels = (await db.getLabelsByRecordIds([recordId as StarkeepId])).get(record.id) ?? [];
  return labels.some(
    (label) =>
      label.appId === share.app_id &&
      label.key === share.label_key &&
      label.value === share.label_value,
  );
}

/** What a link's page says about its picture, or null when a visitor would get none. */
export async function shownPreviewOf(
  link: OpenedLink,
): Promise<{ version: string; format: PreviewFormat; width: number; height: number } | null> {
  const [row] = await run(
    link.client,
    compiler
      .selectFrom(PREVIEWS_TABLE)
      .select(["record_id", "version", "format", "width", "height"])
      .where("share_id", "=", link.share.id)
      .compile(),
  );
  if (!row || !(await stillShows(link, row.record_id as string))) return null;
  return {
    version: row.version as string,
    format: row.format as PreviewFormat,
    width: Number(row.width),
    height: Number(row.height),
  };
}

const HEADERS = {
  "Cache-Control": `public, max-age=${PUBLIC_SHARE_CACHE_SECONDS}`,
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex",
};

/** One answer for every reason, so a visitor learns nothing about a link that shows no picture. */
const NO_PICTURE: APIGatewayResponse = {
  statusCode: 404,
  headers: { "Content-Type": "text/plain; charset=utf-8", ...HEADERS },
  body: "Not found",
};

/**
 * Answer the address of a link's picture. Only a request through the edge's
 * copies gets the picture, because the edge then answers all but one request a
 * minute itself.
 */
export async function answerPublicPreview(
  headers: Record<string, string | undefined>,
  open: () => Promise<OpenedLink | null>,
): Promise<APIGatewayResponse> {
  if (!cameThroughEdgeCache(headers)) return NO_PICTURE;
  const link = await open();
  if (!link) return NO_PICTURE;
  // One statement, so a change in the same moment mixes no two pictures.
  const [row] = await run(
    link.client,
    compiler
      .selectFrom(`${PREVIEWS_TABLE} as facts`)
      .innerJoin(`${PREVIEW_BYTES_TABLE} as file`, (join) =>
        join
          .onRef("file.share_id", "=", "facts.share_id")
          .onRef("file.version", "=", "facts.version"),
      )
      .select(["facts.record_id", "facts.format", "file.bytes"])
      .where("facts.share_id", "=", link.share.id)
      .compile(),
  );
  if (!row || !(await stillShows(link, row.record_id as string))) return NO_PICTURE;
  return {
    statusCode: 200,
    headers: { "Content-Type": `image/${row.format as PreviewFormat}`, ...HEADERS },
    body: Buffer.from(row.bytes as Uint8Array).toString("base64"),
    isBase64Encoded: true,
  };
}
