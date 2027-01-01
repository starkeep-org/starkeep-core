/**
 * The shared entries of an app in the browser's copy (STA-675): what a sync takes
 * along, and the answers at the addresses that the cloud has for them, below
 * `app-data/sets`.
 *
 * Every read of the copy by an app goes through `answer`. It answers null for
 * everything that needs the cloud: another set, a file, a table without the mark,
 * and a copy whose entries have not arrived or that is closed to the person. The
 * page then asks its data proxy.
 */
import {
  ASKED_PEOPLE_WRONG,
  ENTRY_TOO_LARGE,
  EVERYONE_SET_ID,
  NOT_AUTHOR,
  NOT_STORED,
  askedPeople,
  createHLCClock,
  deserializeHLC,
} from "@starkeep/protocol-primitives";
import {
  answerRowRequest,
  createAppSpecificFactory,
  type AppSyncableNamespace,
} from "@starkeep/common-data-api";
import type { RawDatabase } from "@starkeep/storage-adapter";
import {
  SharedCopyClosedError,
  SqliteSharedEntryApplier,
  buildSharedRequest,
  copyFor,
  countSharedCopies,
  endClosedCopies,
  getSharedNamespace,
  listSharedPeople,
  listSharedRefusals,
  newestSharedTime,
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
  const owner = { ...person, setId: EVERYONE_SET_ID };
  // The times of shared entries come from other people, so they have a clock of their own.
  const newest = newestSharedTime(db, appId);
  const clock = createHLCClock({
    nodeId,
    ...(newest ? { initialState: deserializeHLC(newest) } : {}),
  });
  const entries = createAppSpecificFactory({
    namespace: {
      get: (id): AppSyncableNamespace | null => getSharedNamespace(db, id),
      list: () => [],
    },
    applier: new SqliteSharedEntryApplier(db, EVERYONE_SET_ID, { personId }, clock),
    clock,
    userId: () => EVERYONE_SET_ID,
  });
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
    table: string,
    { method, search, body }: OfflineRequest,
  ): Promise<OfflineAnswer | null> {
    const view = entries({ subjectType: "app", subjectId: appId });
    if (!view || !getSharedNamespace(db, appId)?.tableNames.includes(table)) return null;
    try {
      const query = new URLSearchParams(search);
      const answer = await answerRowRequest(view, table, { method, query, body: body || "{}" });
      if (answer && method !== "GET" && answer.status < 300) onChange();
      return answer;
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
      if (code === NOT_AUTHOR) return refusal(403, message, NOT_AUTHOR);
      return refusal(400, message, code === ENTRY_TOO_LARGE ? ENTRY_TOO_LARGE : undefined);
    }
  }

  function people(search: string): OfflineAnswer | null {
    const ids = askedPeople(new URLSearchParams(search).get("ids") ?? undefined);
    if (ids === null) return refusal(400, ASKED_PEOPLE_WRONG);
    const copy = copyFor(db, owner);
    if (typeof copy === "string" || copy.peopleAt === null) return null;
    return answered(listSharedPeople(db, owner, ids));
  }

  const isOpen = () => {
    const copy = copyFor(db, owner);
    return typeof copy !== "string" && copy.loaded.length > 0;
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
          [...sent.keys()].some((setId) => !answer.member.some(({ id }) => id === setId));
        const outcome = loses ? removing(lay) : lay();
        if (outcome.changed) onChange();
        return outcome;
      },
      refused() {
        if (removing(() => takeSharedRefusal(db, person))) onChange();
      },
    },
    get removalFailed() {
      return removalFailed;
    },
    waiting: () => countSharedCopies(db, appId).waiting,
    loaded: isOpen,
    close() {
      const shown = isOpen();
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
        if (method !== "GET" || !isOpen()) return null;
        return answered({ sets: [{ id: EVERYONE_SET_ID, kind: "everyone" }] });
      }
      if (setId !== EVERYONE_SET_ID) return null;
      if (kind === "db" && name) return rows(name, request);
      if (kind === "people" && name === undefined && method === "GET") return people(search);
      if (kind !== "refused") return null;
      // The cloud keeps no list of refused changes, so the copy always answers.
      if (method === "GET" && name === undefined) {
        return answered({ refused: isOpen() ? listSharedRefusals(db, owner) : [] });
      }
      if (method !== "DELETE" || !name) return null;
      removeSharedRefusal(db, owner, name);
      onChange();
      return answered({});
    },
  };
}
