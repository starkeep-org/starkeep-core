/**
 * The names under which every store keeps its tables. One module, because a
 * migration that renames a table changes the name for every package at once.
 * Released migrations spell their names as literals instead, so a later
 * rename here never changes one.
 */

/** The cloud schema that holds common records and what describes them. */
export const COMMON_DATA_SCHEMA = "common_data";

/** The cloud database's tables, each with its schema: common data, and the platform's own in `platform`. */
export const CLOUD_TABLES = {
  records: "common_data.records",
  recordLabels: "common_data.record_labels",
  objectAvailability: "common_data.object_availability",
  recordWatermarks: "common_data.node_watermarks_records",
  labelWatermarks: "common_data.node_watermarks_labels",
  appRegistry: "platform.app_registry",
  accessGrants: "platform.access_grants",
  appInstallSteps: "platform.app_install_steps",
  appSyncableNamespaces: "platform.app_syncable_namespaces",
  appLabelKeys: "platform.app_label_keys",
  appMobileIdentities: "platform.app_mobile_identities",
  retainedAppData: "platform.retained_app_data",
  accounts: "platform.accounts",
  appEntitlements: "platform.app_entitlements",
  libraryViews: "platform.library_views",
  publicLinkPages: "platform.public_link_pages",
  appGroups: "platform.app_groups",
  appGroupMembers: "platform.app_group_members",
} as const;

/** The cloud schema that holds every app's own tables. */
export const APP_DATA_SCHEMA = "app_data";

/**
 * The name of an app's own table in {@link APP_DATA_SCHEMA}:
 * `photos` and `image_enriched` give `photos__image_enriched`. A name that
 * starts with a digit needs its quotes, so raw SQL always quotes it.
 *
 * Two pairs of an app and a table can give one name, such as `a--b` with `c`
 * and `a` with `b__c`. The cloud install refuses the second.
 */
export function cloudAppTableName(appId: string, table: string): string {
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(appId))
    throw new Error(
      `The cloud cannot hold tables for the app ID "${appId}": use lower-case letters, digits, "-" and "_".`,
    );
  return `${appId.replace(/-/g, "_")}__${table}`;
}

/** {@link cloudAppTableName} with its schema, as {@link CLOUD_TABLES} spells a table. */
export function cloudAppTable(appId: string, table: string): string {
  return `${APP_DATA_SCHEMA}.${cloudAppTableName(appId, table)}`;
}

/**
 * What the cloud stores a table under that all users of the app keep together,
 * for {@link cloudAppTableName}: `league` and `todos` give
 * `league___starkeep_set_todos`. No manifest may name a table this way, so a
 * personal table never takes the place of a shared one, whatever the app's
 * earlier versions declared.
 *
 * A table whose entries belong to groups has a prefix of its own. A request for
 * the entries of all users therefore never meets such a table, also when it
 * reads the registry wrongly.
 */
export function sharedTableStoredAs(table: string, belongsTo?: "groups"): string {
  return belongsTo === "groups" ? `_starkeep_group_${table}` : `_starkeep_set_${table}`;
}

/**
 * The column of an app's table that records the HLC of each field. The platform
 * alone reads and writes it, and no app can name it. An empty value means that
 * every field changed at the row's `updated_at`. `app-row-merge.ts` of
 * `@starkeep/storage-adapter` owns the format of the value.
 */
export const FIELD_HLCS_COLUMN = "_starkeep_field_hlcs";

/**
 * How the name of each unique index ends that keeps the numbers of a shared table
 * apart. A write learns from this name that its number was taken.
 */
export const NUMBER_INDEX_SUFFIX = "$number";

/** The column of a shared table's copy in a browser that names the set. The key starts with it. */
export const COPY_SET_COLUMN = "_starkeep_set_id";

/**
 * The column of a shared table's copy in a browser that holds the changes for
 * which no answer of the cloud has arrived. `shared-copy.ts` of
 * `@starkeep/storage-sqlite` owns the format of the value.
 */
export const COPY_WAITING_COLUMN = "_starkeep_waiting";

/** What a SQLite table of common data starts with; SQLite has no schemas. */
export const LOCAL_COMMON_DATA_PREFIX = "common_data_";

/** The tables of every SQLite store: common data, and the platform's own under `platform_`. */
export const LOCAL_TABLES = {
  records: "common_data_records",
  recordLabels: "common_data_record_labels",
  objectAvailability: "common_data_object_availability",
  appRegistry: "platform_app_registry",
  accessGrants: "platform_access_grants",
  appInstallSteps: "platform_app_install_steps",
  appLabelKeys: "platform_app_label_keys",
  appSyncableNamespaces: "platform_app_syncable_namespaces",
  retainedAppData: "platform_retained_app_data",
  appSharedCopies: "platform_app_shared_copies",
  appSharedRefusals: "platform_app_shared_refusals",
  appSharedPeople: "platform_app_shared_people",
} as const;

/** The SQLite index that refuses a second file with one name and content under one parent. */
export const LOCAL_FILENAME_HASH_INDEX = "uq_common_data_records_parent_filename_hash";
