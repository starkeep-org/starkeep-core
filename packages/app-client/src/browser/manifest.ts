/**
 * The part of an app's manifest the offline data client reads (STA-95). The
 * type is structural, so a page passes its bundled manifest object without
 * the manifest package and its validator.
 */
import type { DeclaredSharedTable } from "@starkeep/common-data-api";
import type { AppSyncableDeclaration, SyncableTableDeclaration } from "@starkeep/storage-sqlite";

export type OfflineSharedTable = DeclaredSharedTable &
  Pick<SyncableTableDeclaration, "columns" | "indexes">;

export interface OfflineManifest {
  id: string;
  name?: string;
  infraRequirements?: {
    /** The app's tables. */
    appSpecificSyncable?: AppSyncableDeclaration;
    /** The app's shared tables. A browser keeps those with `offline`. */
    appSharedData?: { tables?: readonly OfflineSharedTable[] };
    /** Asks for an offline copy of the member's data in each browser. */
    offline?: { replica?: boolean };
  };
}

/**
 * The app's id and tables, for a manifest that asks for an offline copy. A
 * manifest that does not ask is refused before the client touches any storage
 * (APP-DEV-138); the cloud refuses such an app's browser key too (ACCESS-258).
 */
export function offlineApp(manifest: OfflineManifest): {
  appId: string;
  declaration: AppSyncableDeclaration;
  sharedTables: readonly OfflineSharedTable[];
} {
  const infra = manifest.infraRequirements;
  if (infra?.offline?.replica !== true) {
    throw new Error(`${manifest.id}'s manifest does not set infraRequirements.offline.replica.`);
  }
  const sharedTables = (infra.appSharedData?.tables ?? []).filter((t) => t.offline === true);
  if (!infra.appSpecificSyncable && sharedTables.length === 0) {
    throw new Error(`${manifest.id}'s manifest declares no tables that a browser keeps.`);
  }
  const declaration = infra.appSpecificSyncable ?? { tables: [] };
  return { appId: manifest.id, declaration, sharedTables };
}

/** The names of a table's key fields, in one order. */
const keyOf = (table: SyncableTableDeclaration) =>
  table.columns
    .filter(({ primaryKey }) => primaryKey)
    .map(({ name }) => name)
    .sort()
    .join();

/**
 * `held` with the tables, fields and indexes that only `other` declares. A
 * field that both declare stays as `held` has it, and so does a table with
 * another key, because every write to it would fail. Returns `held` itself when
 * `other` adds nothing.
 */
export function withTablesOf(
  held: AppSyncableDeclaration,
  other: AppSyncableDeclaration,
): AppSyncableDeclaration {
  let adds = other.files === true && held.files !== true;
  const tables = held.tables.map((table) => {
    const theirs = other.tables.find(({ name }) => name === table.name);
    if (!theirs || keyOf(theirs) !== keyOf(table)) return table;
    const names = new Set(table.columns.map(({ name }) => name));
    const columns = theirs.columns.filter(({ name }) => !names.has(name));
    const indexed = new Set(table.indexes?.map((index) => index.columns.join()));
    const indexes = theirs.indexes?.filter((index) => !indexed.has(index.columns.join())) ?? [];
    if (columns.length === 0 && indexes.length === 0) return table;
    adds = true;
    return {
      ...table,
      columns: [...table.columns, ...columns],
      indexes: [...(table.indexes ?? []), ...indexes],
    };
  });
  const more = other.tables.filter(({ name }) => !held.tables.some((t) => t.name === name));
  if (!adds && more.length === 0) return held;
  return { tables: [...tables, ...more], files: held.files === true || other.files === true };
}

/** The manifest's subset that the browser remembers, with nothing the copy does not read. */
export function offlineManifest(manifest: OfflineManifest): OfflineManifest {
  return {
    id: manifest.id,
    ...(manifest.name !== undefined ? { name: manifest.name } : {}),
    infraRequirements: {
      ...(manifest.infraRequirements?.appSpecificSyncable
        ? { appSpecificSyncable: manifest.infraRequirements.appSpecificSyncable }
        : {}),
      ...(manifest.infraRequirements?.appSharedData
        ? { appSharedData: manifest.infraRequirements.appSharedData }
        : {}),
      offline: { replica: manifest.infraRequirements?.offline?.replica === true },
    },
  };
}
