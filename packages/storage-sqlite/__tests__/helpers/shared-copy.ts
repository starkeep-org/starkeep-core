import { DatabaseSync } from "node:sqlite";
import {
  createAppSpecificFactory,
  sharedTableInfo,
  type DeclaredSharedTable,
} from "@starkeep/common-data-api";
import {
  createHLCClock,
  type HLCClock,
  type SharedExchangeAnswer,
  type SharedExchangeRequest,
} from "@starkeep/protocol-primitives";
import type { RawDatabase, SharedEntryWriter } from "@starkeep/storage-adapter";
import {
  LOCAL_MIGRATIONS,
  SqliteSharedEntryApplier,
  buildSharedRequest,
  createSharedCopyTables,
  getSharedNamespace,
  migrateLocalStore,
  sharedCopyTableName,
  takeSharedAnswer,
  upsertAppSyncableNamespace,
  type SentSharedRequest,
  type SentSharedSets,
  type SharedCopyOwner,
} from "../../src/index.js";
import {
  copiedTables,
  startSharedCopy,
  updateSharedCopy,
} from "../../src/app-syncable/shared-copy.js";

export const APP = "league";
export const SET = "set-everyone";

/** A shared table with a text, a flag and a whole number beside the key. */
export const sharedTable = (
  name: string,
  changeBy: string,
  offline?: boolean,
): DeclaredSharedTable => ({
  name,
  changeBy,
  ...(offline === undefined ? {} : { offline }),
  columns: [
    { name: "id", type: "text", primaryKey: true, notNull: true },
    { name: "title", type: "text", notNull: true },
    { name: "done", type: "boolean" },
    { name: "size", type: "bigint" },
  ],
});

export function openStore(file = ":memory:"): RawDatabase {
  const db = new DatabaseSync(file) as unknown as RawDatabase;
  migrateLocalStore(db as never, { migrations: LOCAL_MIGRATIONS });
  return db;
}

/** What the installer does with the shared tables of an app. */
export function installShared(
  db: RawDatabase,
  tables: readonly DeclaredSharedTable[],
  appId = APP,
): void {
  createSharedCopyTables(db, appId, tables);
  upsertAppSyncableNamespace(db, appId, [], false, tables.map(sharedTableInfo));
}

/** The person's copy, with every entry of its tables, as after the first sync. */
export function openCopy(
  db: RawDatabase,
  personId: string,
  appId = APP,
  mayDeleteAny = false,
): void {
  db.prepare("DELETE FROM platform_app_shared_copies WHERE app_id = ?").run(appId);
  startSharedCopy(db, ownerOf(personId, appId));
  const loaded = copiedTables(db, appId).map(({ name }) => name);
  updateSharedCopy(db, appId, SET, { mark: "m0", loaded, mayDeleteAny });
}

export const ownerOf = (personId: string, appId = APP): SharedCopyOwner => ({
  appId,
  setId: SET,
  personId,
});

/** The four functions of an app for one person, as the local data server builds them. */
export function entriesOf(
  db: RawDatabase,
  writer: SharedEntryWriter,
  clock: HLCClock = createHLCClock({ nodeId: "computer" }),
  appId = APP,
) {
  return createAppSpecificFactory({
    namespace: { get: (id) => getSharedNamespace(db, id), list: () => [] },
    applier: new SqliteSharedEntryApplier(db, SET, writer, clock),
    clock,
    userId: () => SET,
  })({ subjectType: "app", subjectId: appId })!;
}

export function storedRow(
  db: RawDatabase,
  table: string,
  id: string,
): Record<string, unknown> | undefined {
  return db
    .prepare(`SELECT * FROM "${sharedCopyTableName(APP, table)}" WHERE id = ?`)
    .get(id) as never;
}

/** The part of the person's request about one set, or null without that part. */
export function requestOfSet(
  db: RawDatabase,
  owner: SharedCopyOwner,
  options?: Parameters<typeof buildSharedRequest>[2],
): { readonly request: SharedExchangeRequest; readonly sent: SentForSet } | null {
  const built = buildSharedRequest(db, owner, options);
  const sent = built?.sent.sets.get(owner.setId);
  if (!built || !sent) return null;
  const sets = built.request.sets.filter(({ id }) => id === owner.setId);
  return { request: { ...built.request, sets }, sent: { ...sent, people: built.sent.people } };
}

type SentForSet = SentSharedRequest & Pick<SentSharedSets, "people">;

/** Lay an answer to {@link requestOfSet} over the copy. */
export const takeForSet = (
  db: RawDatabase,
  owner: SharedCopyOwner,
  { people, ...sent }: SentForSet,
  answer: SharedExchangeAnswer,
  clock: HLCClock,
  now?: number,
) => {
  const sets = new Map([[owner.setId, sent]]);
  return takeSharedAnswer(db, owner, { sets, people }, answer, clock, now);
};
