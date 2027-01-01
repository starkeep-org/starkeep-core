/**
 * The shared entries of an app in the browser's copy (STA-675): what a sync takes
 * along, and the answers at the addresses that the cloud has for them, below
 * `app-data/sets`.
 *
 * Every read of the copy by an app goes through `answer`. It answers null for
 * everything that needs the cloud: a group that the copy lacks, a change of a
 * group's people, a file, a table without the mark, and a copy whose entries have
 * not arrived or that is closed to the person. The page then asks its data proxy.
 */
import {
  ALL_GROUPS_ID,
  ASKED_PEOPLE_WRONG,
  ENTRY_TOO_LARGE,
  EVERYONE_SET_ID,
  NOT_AUTHOR,
  NOT_STORED,
  PARENT_DELETED,
  READ_ONLY,
  askedPeople,
  createHLCClock,
  deserializeHLC,
} from "@starkeep/protocol-primitives";
import {
  answerRowRequest,
  createAppSpecificFactory,
  queryParamsFrom,
  type AppSyncableNamespace,
} from "@starkeep/common-data-api";
import type { RawDatabase } from "@starkeep/storage-adapter";
import {
  SharedCopyClosedError,
  SqliteSharedEntryApplier,
  buildSharedRequest,
  copyFor,
  countSharedCopies,
  countSharedRefusals,
  endClosedCopies,
  getSharedNamespace,
  groupsInCopy,
  listSharedPeople,
  listSharedRefusals,
  loadedGroups,
  newestSharedTime,
  readGroupsInCopy,
  removeSharedRefusal,
  takeSharedAnswer,
  takeSharedRefusal,
  type SentSharedSets,
} from "@starkeep/storage-sqlite";
import type { SharedEntriesPart } from "@starkeep/sync-engine";
import type { OfflineAnswer, OfflineRequest } from "./handler.js";

const SETS = "app-data/sets";

export interface SharedCopyOfBrowser {
  /** What each sync of the app's own channel takes along. */
  readonly part: SharedEntriesPart<SentSharedSets>;
  /** The answer to a request below `app-data/sets`, or null for one that needs the cloud. */
  answer(request: OfflineRequest): Promise<OfflineAnswer | null>;
  /** How many entries have a change that the cloud has not judged. */
  waiting(): number;
  /** How many changes stand on the lists of refused changes. */
  refusals(): number;
  /** Whether the entries of a first sync have arrived. */
  loaded(): boolean;
  /**
   * Nobody is signed in any more, or somebody else is. The entries with a waiting
   * change stay for the person's next sign-in, and no page shows them before.
   */
  close(): void;
  /**
   * Whether entries had to leave and stayed, as on a full disk. The whole copy has
   * to go then, because the person may see them no longer.
   */
  readonly removalFailed: boolean;
}

const answered = (body: unknown): OfflineAnswer => ({ status: 200, body });
const refusal = (status: number, error: string, code?: string): OfflineAnswer => ({
  status,
  body: { error, ...(code === undefined ? {} : { code }) },
});

/** SQLite's results for a value that the table does not take: a constraint and a wrong type. */
const WRONG_VALUES = new Set([19, 20]);

/**
 * The number of SQLite's result, or null for an error of another kind. The two
 * drivers name it in two ways.
 */
function sqliteResult(error: unknown): number | null {
  const { resultCode, errcode } = (error ?? {}) as { resultCode?: unknown; errcode?: unknown };
  const code = typeof resultCode === "number" ? resultCode : errcode;
  return typeof code === "number" ? code & 0xff : null;
}

export function createSharedCopyOfBrowser(options: {
  readonly db: RawDatabase;
  readonly appId: string;
  readonly personId: string;
  /** The name of this copy in the times of its changes. */
  readonly nodeId: string;
  /** An entry, a right, a name or the list of refused changes differs from before. */
  readonly onChange: () => void;
}): SharedCopyOfBrowser {
  const { db, appId, personId, nodeId, onChange } = options;
  const person = { appId, personId };
  // The times of shared entries come from other people, so they have a clock of their own.
  const newest = newestSharedTime(db, appId);
  const clock = createHLCClock({
    nodeId,
    ...(newest ? { initialState: deserializeHLC(newest) } : {}),
  });
  /**
   * The tables at the address of a set. One belongs to groups or to all users, and
   * the cloud knows it at no other address, also in a join or a subquery.
   */
  const tablesAt = (setId: string): AppSyncableNamespace | null => {
    const all = getSharedNamespace(db, appId);
    if (!all) return null;
    const ofGroups = setId !== EVERYONE_SET_ID;
    const tables = all.tables.filter((table) => (table.in === "groups") === ofGroups);
    return { ...all, tables, tableNames: tables.map(({ name }) => name) };
  };
  const entriesOf = (setId: string) =>
    createAppSpecificFactory({
      namespace: { get: () => tablesAt(setId), list: () => [] },
      applier: new SqliteSharedEntryApplier(db, setId, { personId }, clock),
      clock,
      userId: () => setId,
    })({ subjectType: "app", subjectId: appId });
  let tried = new Set<string>();
  let removalFailed = false;
  /**
   * How often a session ended, and the count at each request. An answer to a
   * request from before an end would fill the closed copy again.
   */
  let ends = 0;
  const askedAt = new WeakMap<SentSharedSets, number>();
  /** A step that takes entries away from the person. */
  const removing = <T>(step: () => T): T => {
    try {
      return step();
    } catch (error) {
      removalFailed = true;
      throw error;
    }
  };

  async function rows(
    setId: string,
    table: string,
    { method, search, body }: OfflineRequest,
  ): Promise<OfflineAnswer | null> {
    const view = entriesOf(setId);
    if (!view || !tablesAt(setId)?.tableNames.includes(table)) return null;
    const query = new URLSearchParams(search);
    return refusing(async () => {
      const answer = await answerRowRequest(view, table, { method, query, body: body || "{}" });
      if (answer && method !== "GET" && answer.status < 300) onChange();
      return answer;
    });
  }

  /** The answer, or the refusal that an error of the copy stands for. */
  async function refusing(
    answer: () => Promise<OfflineAnswer | null>,
  ): Promise<OfflineAnswer | null> {
    try {
      return await answer();
    } catch (error) {
      if (error instanceof SharedCopyClosedError) return null;
      const { message, code } = error as { message: string; code?: unknown };
      const result = sqliteResult(error);
      if (result !== null && !WRONG_VALUES.has(result)) {
        return refusal(
          507,
          `The browser could not store or read the entry: ${message}`,
          NOT_STORED,
        );
      }
      if (code === NOT_AUTHOR || code === READ_ONLY) return refusal(403, message, code);
      if (code === PARENT_DELETED) return refusal(409, message, code);
      return refusal(400, message, code === ENTRY_TOO_LARGE ? ENTRY_TOO_LARGE : undefined);
    }
  }

  function people(setId: string, search: string): OfflineAnswer | null {
    const ids = askedPeople(new URLSearchParams(search).get("ids") ?? undefined);
    if (ids === null) return refusal(400, ASKED_PEOPLE_WRONG);
    // The people of the app stand at the address of all users alone.
    if (setId !== EVERYONE_SET_ID && ids === undefined) return null;
    const copy = copyFor(db, { ...person, setId: EVERYONE_SET_ID });
    if (typeof copy === "string" || copy.peopleAt === null) return null;
    return answered(listSharedPeople(db, appId, ids));
  }

  /** What stands at the address of all groups together. */
  async function allGroups(
    kind: string | undefined,
    table: string | undefined,
    { method, search }: OfflineRequest,
  ): Promise<OfflineAnswer | null> {
    if (method !== "GET") return null;
    if (kind === undefined) {
      const { tables = [] } = getSharedNamespace(db, appId) ?? {};
      // Without a copy of a group's entries, the cloud's answers name no group.
      const keeps = tables.some((one) => one.in === "groups" && one.offline === true);
      const groups = keeps ? loadedGroups(db, person) : null;
      return groups && answered({ groups });
    }
    if (kind !== "db" || table === undefined) return null;
    return refusing(async () => {
      const params = queryParamsFrom(new URLSearchParams(search));
      const page = await readGroupsInCopy(db, person, table, params);
      if (page === null) return null;
      return answered({
        rows: page.rows,
        truncated: page.truncated,
        page_token: page.pageToken,
      });
    });
  }

  /** Whether the entries of the set have arrived, and the person may see them. */
  const isOpen = (setId: string) => {
    if (setId !== EVERYONE_SET_ID) {
      return loadedGroups(db, person)?.some(({ id }) => id === setId) === true;
    }
    const copy = copyFor(db, { ...person, setId });
    return typeof copy !== "string" && copy.loaded.length > 0;
  };
  /**
   * Whether the page has something to show. A new group whose entries have not
   * arrived holds back nothing, unless the person has no other.
   */
  const isLoaded = () => {
    const shown = loadedGroups(db, person);
    return shown !== null && (shown.length > 0 || groupsInCopy(db, appId)?.length === 0);
  };

  return {
    part: {
      request(first) {
        if (first) tried = new Set();
        const built = buildSharedRequest(db, person, { tried });
        if (built) askedAt.set(built.sent, ends);
        return built;
      },
      take(sent, answer) {
        if (askedAt.get(sent) !== ends) return { moved: false, more: false, unanswered: true };
        const lay = () => takeSharedAnswer(db, person, sent, answer, clock);
        const loses =
          !("error" in answer) &&
          [...sent.sets.keys()].some((setId) => !answer.member.some(({ id }) => id === setId));
        try {
          const outcome = lay();
          if (outcome.changed) onChange();
          return outcome;
        } catch (error) {
          if (loses) {
            // The list of the person's sets alone, without entries and names, so that the lost
            // ones leave in every case and the waiting changes of the others stay.
            const list = { member: answer.member, sets: [] };
            removing(() => takeSharedAnswer(db, person, sent, list, clock));
            onChange();
          }
          throw error;
        }
      },
      refused() {
        if (removing(() => takeSharedRefusal(db, person))) onChange();
      },
    },
    get removalFailed() {
      return removalFailed;
    },
    waiting: () => countSharedCopies(db, appId).waiting,
    refusals: () => countSharedRefusals(db, appId),
    loaded: isLoaded,
    close() {
      const shown = loadedGroups(db, person) !== null;
      ends += 1;
      removing(() => endClosedCopies(db));
      if (shown) onChange();
    },
    async answer(request) {
      const { method, search } = request;
      const [app, sets, setId, kind, name, ...more] = request.path
        .split("/")
        .map(decodeURIComponent);
      if (`${app}/${sets}` !== SETS || more.length > 0) return null;
      if (setId === undefined) {
        if (method !== "GET" || !isOpen(EVERYONE_SET_ID)) return null;
        return answered({ sets: [{ id: EVERYONE_SET_ID, kind: "everyone" }] });
      }
      if (setId === ALL_GROUPS_ID) return allGroups(kind, name, request);
      const held = setId === EVERYONE_SET_ID || isOpen(setId);
      if (held && kind === "db" && name) return rows(setId, name, request);
      if (held && kind === "people" && name === undefined && method === "GET") {
        return people(setId, search);
      }
      if (kind !== "refused") return null;
      const owner = { ...person, setId };
      // The cloud keeps no list of refused changes, so the copy always answers.
      if (method === "GET" && name === undefined) {
        return answered({ refused: isOpen(setId) ? listSharedRefusals(db, owner) : [] });
      }
      if (method !== "DELETE" || !name) return null;
      removeSharedRefusal(db, owner, name);
      onChange();
      return answered({});
    },
  };
}
