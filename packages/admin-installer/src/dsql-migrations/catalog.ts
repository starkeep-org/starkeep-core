/**
 * The cloud database's migrations as IDs and kinds, with no dependencies, so
 * the cloud data server's bundle and admin-web can judge the ledger without
 * loading the runner (STA-295, plan D1, D10). A test holds this list to
 * `CLOUD_MIGRATIONS`, and the `--to` guard reads the IDs at another commit
 * from the file names in this folder.
 */
export interface CloudCatalogEntry {
  id: string;
  kind: "additive" | "breaking";
}

/** The upgrade that moves the stored files to `common-data/`. */
export const COMMON_DATA_MIGRATION_ID = "0002_common_data";

export const CLOUD_MIGRATION_CATALOG: readonly CloudCatalogEntry[] = [
  { id: "0001_baseline", kind: "additive" },
  { id: COMMON_DATA_MIGRATION_ID, kind: "breaking" },
];

/** The ledger table of the cloud database. */
export const CLOUD_LEDGER_TABLE = "platform.schema_migrations";

/**
 * The ledger row that says nothing of the layout before a migration remains.
 * `starkeep update --cleanup` writes it once it deleted what the migration
 * kept, and the runner writes it for a database it creates, which never held
 * an older layout. Its namespace keeps it out of every comparison with a
 * build's migrations.
 */
export function cleanupId(migrationId: string): string {
  return `cleanup/${migrationId}`;
}

/** The one-row maintenance flag of the cloud database (F51). */
export const CLOUD_MAINTENANCE_TABLE = "platform.maintenance";
