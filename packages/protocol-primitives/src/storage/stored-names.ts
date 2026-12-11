/**
 * The names under which every store keeps its tables. One module, because a
 * migration that renames a table changes the name for every package at once.
 * Released migrations spell their names as literals instead, so a later
 * rename here never changes one.
 */

/** The cloud schema that holds common records and what describes them. */
export const COMMON_DATA_SCHEMA = "shared";

/** The cloud database's tables, each with its schema. */
export const CLOUD_TABLES = {
  records: "shared.records",
  recordLabels: "shared.record_labels",
  objectAvailability: "shared.object_availability",
  recordWatermarks: "shared.node_watermarks_records",
  labelWatermarks: "shared.node_watermarks_labels",
  appRegistry: "shared.app_registry",
  accessGrants: "shared.access_grants",
  appInstallSteps: "shared.app_install_steps",
  appSyncableNamespaces: "shared.app_syncable_namespaces",
  appLabelKeys: "shared.app_label_keys",
  appMobileIdentities: "shared.app_mobile_identities",
  retainedAppData: "shared.retained_app_data",
} as const;

/** What a SQLite table of common data starts with; SQLite has no schemas. */
export const LOCAL_COMMON_DATA_PREFIX = "shared_";

/** The tables of every SQLite store. */
export const LOCAL_TABLES = {
  records: "shared_records",
  recordLabels: "shared_record_labels",
  objectAvailability: "shared_object_availability",
  appRegistry: "shared_app_registry",
  accessGrants: "shared_access_grants",
  appInstallSteps: "shared_app_install_steps",
  appLabelKeys: "shared_app_label_keys",
  appSyncableNamespaces: "app_syncable_namespaces",
  retainedAppData: "retained_app_data",
} as const;

/** The SQLite index that refuses a second file with one name and content under one parent. */
export const LOCAL_FILENAME_HASH_INDEX = "uq_shared_records_parent_filename_hash";
