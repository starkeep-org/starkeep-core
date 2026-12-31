/**
 * The cloud database's migrations as IDs and kinds, with no dependencies, so
 * the cloud data server's bundle and admin-web can judge the ledger without
 * loading the runner (STA-295). A test holds this list to
 * `CLOUD_MIGRATIONS`, and the `--to` guard reads the IDs at another commit
 * from the file names in this folder.
 */
export interface CloudCatalogEntry {
  id: string;
  kind: "additive" | "breaking";
  /** The migration runs once the new code serves, so that code serves without it. */
  afterDeploy?: true;
}

/** The upgrade that moves the stored files to `common-data/`. */
export const COMMON_DATA_MIGRATION_ID = "0002_common_data";

/** The upgrade that moves every app's tables into `app_data`. */
export const APP_DATA_MIGRATION_ID = "0003_app_data";

/** The upgrade that adds the column for the HLC of each field to every app's tables. */
export const FIELD_HLCS_MIGRATION_ID = "0006_field_hlcs";

/** The upgrade that adds the name of each person. */
export const ACCOUNT_NAMES_MIGRATION_ID = "0009_account_names";

/** The upgrade that registers the tables that all users of an app keep together. */
export const APP_SHARED_DATA_MIGRATION_ID = "0010_app_shared_data";

/** The upgrade that keeps the page of each app's public links. */
export const PUBLIC_LINK_PAGE_MIGRATION_ID = "0012_public_link_page";

/** The upgrade that holds the lists of groups and registers the tables with groups. */
export const APP_GROUPS_MIGRATION_ID = "0013_app_groups";

/** The upgrade that registers the apps with files in groups. */
export const APP_GROUP_FILES_MIGRATION_ID = "0014_app_group_files";

/** The cleanup's refusal before that upgrade finished (CLOUD-SETUP-225). */
export const NOTHING_TO_CLEAN_UP =
  "Nothing to clean up yet: the cloud has not finished the move to the common data layout.";

/**
 * The cleanup's refusal once the ledger holds it. A new database beside a
 * kept bucket holds it from the start, and the files in that bucket can be
 * the only copy, so the operation refuses whatever `shared/` holds.
 */
export const NO_OLD_LAYOUT =
  "Nothing to clean up: the cloud never held the old layout, or the cleanup already ran.";

export const CLOUD_MIGRATION_CATALOG: readonly CloudCatalogEntry[] = [
  { id: "0001_baseline", kind: "additive" },
  { id: COMMON_DATA_MIGRATION_ID, kind: "breaking" },
  { id: APP_DATA_MIGRATION_ID, kind: "breaking" },
  { id: "0004_own_address_moved_at", kind: "additive" },
  { id: "0005_account_apps", kind: "additive" },
  { id: FIELD_HLCS_MIGRATION_ID, kind: "additive", afterDeploy: true },
  { id: "0007_library_views", kind: "additive" },
  { id: "0008_record_live_since", kind: "additive" },
  { id: ACCOUNT_NAMES_MIGRATION_ID, kind: "additive" },
  { id: APP_SHARED_DATA_MIGRATION_ID, kind: "additive" },
  { id: "0011_public_share_previews", kind: "additive" },
  { id: PUBLIC_LINK_PAGE_MIGRATION_ID, kind: "additive" },
  { id: APP_GROUPS_MIGRATION_ID, kind: "additive" },
  { id: APP_GROUP_FILES_MIGRATION_ID, kind: "additive" },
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
