/**
 * The shared entries of an app in the browser's copy: what a sync takes along,
 * and the answers at the addresses that the cloud has for them. The local data
 * server answers the set of all users at the same addresses
 * (`apps/local-data-server/shared-data-routes.ts`).
 */
import {
  ALL_GROUPS_ID,
  APP_NOT_ALLOWED,
  EVERYONE_SET_ID,
  GROUP_ID_PATTERN,
  READ_ONLY,
  SHARED_NOT_LOADED,
  SHARED_SIGN_IN,
  askedPeople,
  type AppGroup,
  type HLCClock,
} from "@starkeep/protocol-primitives";
import { answerRowRequest, createAppSpecificFactory } from "@starkeep/common-data-api";
import { EntryTooLarge, NotTheAuthor, ReadOnly, type RawDatabase } from "@starkeep/storage-adapter";
import {
  SharedCopyClosedError,
  SqliteSharedEntryApplier,
  buildSharedSetsRequest,
  copiedTables,
  copyFor,
  countSharedCopies,
  getSharedNamespace,
  listSharedPeople,
  listSharedRefusals,
  readCopiedEntriesOfGroups,
  readCopiedGroups,
  takeSharedRefusal,
  takeSharedSetsAnswer,
  type SentSharedSets,
} from "@starkeep/storage-sqlite";
import type { SharedEntriesPart } from "@starkeep/sync-engine";
import type { OfflineAnswer, OfflineRequest } from "./handler.js";

const SETS = "app-data/sets";

export interface SharedCopyOfBrowser {
  readonly part: SharedEntriesPart<SentSharedSets>;
  /** The answer to a request below `app-data/sets`, or null for an address of the cloud. */
  answer(request: OfflineRequest): Promise<OfflineAnswer | null>;
  /** How many entries have a change that waits. */
  waiting(): number;
}

const refusal = (status: number, error: string, code?: string): OfflineAnswer => ({
  status,
  body: { error, ...(code === undefined ? {} : { code }) },
});
const CLOSED = {
  "cloud-required": [501, "cloud-required", "This needs a connection"],
  "sign-in": [401, SHARED_SIGN_IN, "Sign in to see the app's shared entries"],
  "not-allowed": [403, APP_NOT_ALLOWED, "Your account may not use this app"],
  "not-loaded": [503, SHARED_NOT_LOADED, "The shared entries have not arrived yet"],
} as const;
const closed = (access: keyof typeof CLOSED) => {
  const [status, code, error] = CLOSED[access];
  return refusal(status, error, code);
};
const noGroup = () => refusal(404, "Not found");

export function createSharedCopyOfBrowser(options: {
  readonly db: RawDatabase;
  readonly appId: string;
  readonly personId: string;
  readonly clock: HLCClock;
  /** A sync changed an entry, a right or a name. */
  readonly onChange: () => void;
}): SharedCopyOfBrowser {
  const { db, appId, personId, clock, onChange } = options;
  const person = { appId, personId };
  let tried = new Set<string>();

  const groups = (): readonly AppGroup[] | null => readCopiedGroups(db, person);

  function people(setId: string, asked: string | undefined): OfflineAnswer {
    const ids = askedPeople(asked);
    if (ids === null) return refusal(400, "The list of people is not valid");
    // The users of the app come with each set, and an app can have no set of all. A
    // group whose entries are on their way has no names yet, and another one has them.
    const appHasNoSetOfAll =
      setId === EVERYONE_SET_ID && copiedTables(db, appId, EVERYONE_SET_ID).length === 0;
    const candidates = appHasNoSetOfAll ? (groups() ?? []).map(({ id }) => id) : [setId];
    if (candidates.length === 0) return closed(groups() === null ? "not-loaded" : "cloud-required");
    const copies = candidates.map((id) => [id, copyFor(db, { ...person, setId: id })] as const);
    const named = copies.find(([, copy]) => typeof copy !== "string" && copy.peopleAt !== null);
    if (!named) {
      const [, copy] = copies[0]!;
      return closed(typeof copy === "string" ? copy : "not-loaded");
    }
    const [from] = named;
    return { status: 200, body: listSharedPeople(db, { appId, setId: from }, ids) };
  }

  async function entries(
    setId: string,
    table: string,
    { method, search, body }: OfflineRequest,
  ): Promise<OfflineAnswer | null> {
    const rows = createAppSpecificFactory({
      namespace: { get: (id) => getSharedNamespace(db, id), list: () => [] },
      applier: new SqliteSharedEntryApplier(db, setId, { personId }, clock),
      clock,
      userId: () => setId,
    })({ subjectType: "app", subjectId: appId })!;
    try {
      const query = new URLSearchParams(search);
      return await answerRowRequest(rows, table, { method, query, body: body || "{}" });
    } catch (error) {
      if (error instanceof SharedCopyClosedError) return closed(error.access);
      if (error instanceof ReadOnly) return refusal(403, error.message, READ_ONLY);
      if (error instanceof NotTheAuthor) return refusal(403, error.message, error.code);
      if (error instanceof EntryTooLarge) return refusal(400, error.message, error.code);
      return refusal(400, (error as Error).message);
    }
  }

  return {
    part: {
      request(first) {
        if (first) tried = new Set();
        return buildSharedSetsRequest(db, person, { tried });
      },
      take(sent, answer) {
        const outcome = takeSharedSetsAnswer(db, person, sent, answer, clock);
        if (outcome.changed) onChange();
        return outcome;
      },
      refused() {
        if (takeSharedRefusal(db, { ...person, setId: EVERYONE_SET_ID })) onChange();
      },
    },
    waiting: () => countSharedCopies(db, appId).waiting,
    async answer(request) {
      const { method, path } = request;
      if (path !== SETS && !path.startsWith(`${SETS}/`)) return null;
      const [setId, kind, name, ...more] = path
        .slice(SETS.length + 1)
        .split("/")
        .map(decodeURIComponent);
      const query = new URLSearchParams(request.search);
      const list = groups();
      if (!setId) {
        const sets = (list ?? []).map(({ id }) => ({ id, kind: "group" }));
        return { status: 200, body: { sets, personId } };
      }
      if (more.length > 0) return null;
      if (setId === ALL_GROUPS_ID) {
        if (method !== "GET") return null;
        if (list === null) return closed("not-loaded");
        if (!kind) return { status: 200, body: { groups: list } };
        if (kind !== "db" || !name) return null;
        const limit = Number(query.get("limit") ?? 30);
        const offset = Number(query.get("page_token") ?? 0);
        const where = JSON.parse(query.get("where") ?? "{}") as Record<string, unknown>;
        const page = readCopiedEntriesOfGroups(db, person, name, { where, limit, offset });
        const page_token = page.more ? String(offset + limit) : null;
        return { status: 200, body: { rows: page.rows, truncated: page.more, page_token } };
      }
      if (GROUP_ID_PATTERN.test(setId)) {
        if (list === null) return closed("not-loaded");
        if (!list.some(({ id }) => id === setId)) return noGroup();
      } else if (setId !== EVERYONE_SET_ID) return noGroup();
      if (kind === "people" && method === "GET") {
        return people(setId, query.get("ids") ?? undefined);
      }
      if (kind === "refused" && method === "GET") {
        return { status: 200, body: { refused: listSharedRefusals(db, { ...person, setId }) } };
      }
      return kind === "db" && name ? entries(setId, name, request) : null;
    },
  };
}
