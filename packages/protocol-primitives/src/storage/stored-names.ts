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
} as const;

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
} as const;

/** The SQLite index that refuses a second file with one name and content under one parent. */
export const LOCAL_FILENAME_HASH_INDEX = "uq_common_data_records_parent_filename_hash";
