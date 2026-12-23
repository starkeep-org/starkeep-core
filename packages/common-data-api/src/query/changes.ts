/**
 * `POST /data/records/changes`: every change since a value the server handed
 * out, planned and answered once for the cloud, a computer and a browser's
 * offline copy.
 *
 * The value holds the newest change of each writer, over the types the caller
 * may read. `change-queries.ts` in storage-adapter says why one instant, as in
 * `updated_after`, cannot hold a reader's place. Callers treat the value as
 * opaque. It needs no signature, because the grants apply to every answer and
 * a changed value only selects other rows the caller may read.
 *
 * The value travels in the body: it grows by an entry per device and per cloud
 * container that ever wrote, and an address has a size limit.
 */
import {
  base64UrlDecode,
  base64UrlEncode,
  deserializeHLC,
  serializeHLC,
  utf8Decode,
  utf8Encode,
  type AccessGrants,
  type DataRecord,
  type StarkeepId,
} from "@starkeep/protocol-primitives";
import type { ChangeMarks, ChangeScope, DatabaseAdapter } from "@starkeep/storage-adapter";
import { ApiError } from "../errors.js";
import { boundedLimit, labelRef, type RecordHydration } from "./records-plan.js";

/** What the caller asks, decided once for every server. */
export interface ChangesPlan extends RecordHydration {
  /** The browser's offline copy that answers, or null for a data server. */
  readonly copyId: string | null;
  /** Null asks for the value that means "now", and for no records. */
  readonly since: ChangeMarks | null;
  readonly limit: number;
  readonly scope: ChangeScope;
}

/** An answer before a server renders its records. */
export interface ChangesAnswer {
  /** The changed live records. */
  readonly records: DataRecord[];
  readonly deleted: StarkeepId[];
  readonly hasMore: boolean;
  /** The value to ask with next. */
  readonly next: string;
}

const FIELDS = ["since", "limit", "include", "notLabel"];
const INCLUDES = ["metadata", "labels", "stand-in-urls"];
const DEFAULT_LIMIT = 100;
/** Names the value's layout, so a later layout refuses this one. */
const LAYOUT = 1;
const STAMP = /^[0-9a-f]{12}:[0-9a-f]{4,12}$/;

const refuse = (message: string): never => {
  throw new ApiError(message, 400);
};

/** The parts of a plan that a value belongs to. */
type ValueOwner = Pick<ChangesPlan, "copyId"> & { readonly types: ChangeScope["types"] };

/**
 * The readable types are part of the value. After the caller's access grew,
 * the marks say nothing about older records of the new types, so such a value
 * is refused and the caller reads its list again.
 *
 * So is the offline copy that answered. A copy can lag the network, and a page
 * moves between the two. A page that took its value from the network and its
 * list from the copy would never hear of the records the copy still lacks.
 */
function encodeSince({ copyId, types }: ValueOwner, marks: ChangeMarks): string {
  const entries = Object.entries(marks).map(([writer, at]) => [
    writer,
    // The stamp without its writer, which the entry already names.
    serializeHLC({ ...at, nodeId: "" }).slice(0, -1),
  ]);
  const value = [LAYOUT, copyId, types, Object.fromEntries(entries)];
  return base64UrlEncode(utf8Encode(JSON.stringify(value)));
}

function decodeSince(value: unknown, { copyId, types }: ValueOwner): ChangeMarks {
  const unusable = "since is not a value this server can continue from; read the records again";
  if (typeof value !== "string") return refuse(unusable);
  let parsed: unknown;
  try {
    parsed = JSON.parse(utf8Decode(base64UrlDecode(value)));
  } catch {
    return refuse(unusable);
  }
  if (!Array.isArray(parsed) || parsed.length !== 4) return refuse(unusable);
  const entries: unknown = parsed.pop();
  if (JSON.stringify(parsed) !== JSON.stringify([LAYOUT, copyId, types])) return refuse(unusable);
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    return refuse(unusable);
  }
  return Object.fromEntries(
    Object.entries(entries).map(([writer, at]) =>
      typeof at === "string" && STAMP.test(at)
        ? [writer, { ...deserializeHLC(`${at}:`), nodeId: writer }]
        : refuse(unusable),
    ),
  );
}

/**
 * Plan one request from its body. Throws an {@link ApiError} for a body it
 * cannot answer. A browser's offline copy passes its own id as `copyId`.
 */
export function planChanges(
  grants: AccessGrants,
  bodyText: string,
  copyId: string | null = null,
): ChangesPlan {
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return refuse("the body must be JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return refuse("the body must be a JSON object");
  }
  for (const name of Object.keys(body)) {
    if (!FIELDS.includes(name)) {
      refuse(`"${name}" is not a field of /data/records/changes. Fields: ${FIELDS.join(", ")}`);
    }
  }
  const { since, limit, include = [], notLabel } = body as Record<string, unknown>;
  if (since === undefined) {
    refuse("since is required: null for the current value, or the last answer's next");
  }
  if (!Array.isArray(include) || !include.every((edge) => INCLUDES.includes(edge as string))) {
    return refuse(`include must be a list of ${INCLUDES.join(", ")}`);
  }
  if (notLabel !== undefined && typeof notLabel !== "string") {
    return refuse('notLabel must be of the form "<appId>/<key>"');
  }

  const types = grants.allAccess ? null : [...grants.readableTypes].sort();
  return {
    copyId,
    since: since === null ? null : decodeSince(since, { copyId, types }),
    limit: boundedLimit(limit === undefined ? undefined : String(limit), DEFAULT_LIMIT),
    scope: {
      types,
      // One item per original, as the listing answers.
      where: [{ column: "stand_in_role", predicate: { op: "is", value: null } }],
      ...(notLabel === undefined ? {} : { excludeLabel: labelRef("notLabel", notLabel) }),
    },
    includeMetadata: include.includes("metadata"),
    includeLabels: include.includes("labels"),
    includeStandInUrls: include.includes("stand-in-urls"),
    labelApps: undefined,
    variant: null,
  };
}

/** Answer a plan from one store. */
export async function readChanges(
  db: Pick<DatabaseAdapter, "queryChanges">,
  plan: ChangesPlan,
): Promise<ChangesAnswer> {
  const { types } = plan.scope;
  // `type IN ()` is not a predicate either engine compiles.
  const page =
    types?.length === 0
      ? { records: [], hasMore: false, marks: {} }
      : await db.queryChanges(plan.since, plan.limit, plan.scope);
  return {
    records: page.records.filter((r) => !r.deletedAt),
    deleted: page.records.filter((r) => r.deletedAt).map((r) => r.id),
    hasMore: page.hasMore,
    next: encodeSince({ copyId: plan.copyId, types }, page.marks),
  };
}
