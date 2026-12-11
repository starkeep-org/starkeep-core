import { defineMigration } from "@starkeep/storage-adapter";

/** The platform's own tables, which leave the schema that holds the members' data. */
const PLATFORM_TABLES = [
  "app_registry",
  "access_grants",
  "app_install_steps",
  "app_syncable_namespaces",
  "app_label_keys",
  "app_mobile_identities",
  "retained_app_data",
];

/**
 * The move to the common data layout: the `shared` schema becomes
 * `common_data`, the platform's own tables move into `platform`, and every
 * file's key starts with `common-data/`.
 *
 * The caller copied the files first; see `moveObjects`. Grants follow a
 * renamed schema and a moved table, and `platform` already lets every role
 * resolve its names, so no step grants anything. An app's own
 * `_starkeep_sync_records` holds keys under `apps/`, which stay.
 */
export default defineMigration({
  id: "0002_common_data",
  pendingChanges: "carried",
  steps: [
    { kind: "moveObjects", from: "shared/", to: "common-data/" },
    { kind: "renameSchema", from: "shared", to: "common_data" },
    ...PLATFORM_TABLES.map((table) => ({
      kind: "renameTable" as const,
      from: `common_data.${table}`,
      to: table,
      toSchema: "platform",
    })),
    {
      kind: "rewriteKeyPrefix",
      table: "common_data.records",
      column: "object_storage_key",
      key: "user_id, id",
      from: "shared/",
      to: "common-data/",
    },
    {
      kind: "rewriteKeyPrefix",
      table: "common_data.object_availability",
      column: "object_storage_key",
      key: "user_id, object_storage_key",
      from: "shared/",
      to: "common-data/",
    },
  ],
});
