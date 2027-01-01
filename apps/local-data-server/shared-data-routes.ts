/**
 * The shared entries of an app on this computer (STA-463), at the addresses that
 * the cloud has for them. The computer answers from its copy alone.
 *
 * - `GET /app-data/sets` lists the sets, and names the signed-in person.
 * - `/app-data/sets/<set>/db/<table>` reads and changes the entries of a table.
 * - `GET /app-data/sets/<set>/people` names the people who use the app, and with
 *   `?ids=` the authors of entries.
 * - `GET /app-data/sets/<set>/refused` lists the changes that the cloud refused,
 *   and `DELETE /app-data/sets/<set>/refused/<id>` takes one off the list.
 *
 * Every other address of a set needs the cloud, so it answers 404 here.
 */
import {
  answerRowRequest,
  createAppSpecificFactory,
  type RowWriteResponse,
} from "@starkeep/common-data-api";
import {
  APP_NOT_ALLOWED,
  ASKED_PEOPLE_WRONG,
  EVERYONE_SET_ID,
  SHARED_NOT_LOADED,
  SHARED_SIGN_IN,
  askedPeople,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import {
  EntryTooLarge,
  NotTheAuthor,
  UnknownChangeRule,
  type RawDatabase,
} from "@starkeep/storage-adapter";
import {
  SharedCopyClosedError,
  SqliteSharedEntryApplier,
  copiedTables,
  copyFor,
  getSharedNamespace,
  listSharedPeople,
  listSharedRefusals,
  removeSharedRefusal,
} from "@starkeep/storage-sqlite";
import type { ChangeNotifier } from "@starkeep/sync-engine";

const SETS = "/app-data/sets";
const SET = `${SETS}/${EVERYONE_SET_ID}`;

export interface SharedDataOptions {
  readonly db: RawDatabase;
  /** The signed-in person whose library this computer holds, or null. */
  readonly personId: () => string | null;
  readonly clock: HLCClock;
  /** A write tells it, which starts the app's sync and reaches open pages. */
  readonly changeNotifier: ChangeNotifier;
}

export interface SharedDataRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly body: () => Promise<string>;
}

/** The answer for a closed copy. An app tells its person what to do by the code. */
const CLOSED = {
  "cloud-required": [
    501,
    "cloud-required",
    "This computer does not hold this, so the app needs the cloud",
  ],
  "sign-in": [401, SHARED_SIGN_IN, "Sign this computer in to see the app's shared entries"],
  "not-allowed": [403, APP_NOT_ALLOWED, "Your account may not use this app"],
  "not-loaded": [
    503,
    SHARED_NOT_LOADED,
    "The shared entries have not arrived on this computer yet",
  ],
} as const;

const refusal = (status: number, error: string, code?: string): RowWriteResponse => ({
  status,
  body: { error, ...(code === undefined ? {} : { code }) },
});
const closed = (access: keyof typeof CLOSED) => {
  const [status, code, error] = CLOSED[access];
  return refusal(status, error, code);
};

/** The people address answers a bare list, as the cloud does. */
interface PeopleResponse {
  readonly status: number;
  readonly body: ReturnType<typeof listSharedPeople>;
}

/** The answer to a request below `/app-data/sets`, or null for an address of the cloud. */
export async function answerSharedDataRequest(
  appId: string,
  request: SharedDataRequest,
  { db, personId, clock, changeNotifier }: SharedDataOptions,
): Promise<RowWriteResponse | PeopleResponse | null> {
  const { method, path } = request;
  if (copiedTables(db, appId).length === 0) return null;
  const table = path.startsWith(`${SET}/db/`) ? path.slice(`${SET}/db/`.length) : "";
  const refused = path.startsWith(`${SET}/refused/`) ? path.slice(`${SET}/refused/`.length) : "";
  const removes = method === "DELETE" && /^[A-Za-z0-9_-]+$/.test(refused);
  const reads = method === "GET" && [SETS, `${SET}/people`, `${SET}/refused`].includes(path);
  if (!reads && !removes && !/^[A-Za-z0-9_-]+$/.test(table)) return null;

  const person = personId();
  if (reads || removes) {
    if (person === null) return closed("sign-in");
    const owner = { appId, setId: EVERYONE_SET_ID, personId: person };
    if (removes) {
      removeSharedRefusal(db, owner, refused);
      return { status: 200, body: {} };
    }
    if (path === `${SET}/people`) {
      const copy = copyFor(db, owner);
      if (typeof copy === "string") return closed(copy);
      // An older cloud sends no names.
      if (copy.peopleAt === null) return closed("cloud-required");
      const ids = askedPeople(request.query.get("ids") ?? undefined);
      if (ids === null) return refusal(400, ASKED_PEOPLE_WRONG);
      return { status: 200, body: listSharedPeople(db, owner, ids) };
    }
    const body =
      path === SETS
        ? { sets: [{ id: EVERYONE_SET_ID, kind: "everyone" }], personId: person }
        : { refused: listSharedRefusals(db, owner) };
    return { status: 200, body };
  }

  const entries = createAppSpecificFactory({
    namespace: { get: (id) => getSharedNamespace(db, id), list: () => [] },
    applier: new SqliteSharedEntryApplier(db, EVERYONE_SET_ID, { personId: person }, clock),
    clock,
    changeNotifier,
    userId: () => EVERYONE_SET_ID,
  })({ subjectType: "app", subjectId: appId })!;
  try {
    const body = method === "GET" ? "" : await request.body();
    return await answerRowRequest(entries, table, { method, query: request.query, body });
  } catch (error) {
    if (error instanceof SharedCopyClosedError) return closed(error.access);
    if (error instanceof NotTheAuthor) return refusal(403, error.message, error.code);
    if (error instanceof EntryTooLarge) return refusal(400, error.message, error.code);
    if (error instanceof UnknownChangeRule) return refusal(503, error.message);
    return refusal(400, (error as Error).message);
  }
}
