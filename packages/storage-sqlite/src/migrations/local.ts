/**
 * The platform's migrations of every SQLite store, in order (STA-295).
 *
 * A released migration never changes. A change to the local layout adds the
 * next numbered migration here, such as `0004_<name>`, made of typed steps
 * from `@starkeep/storage-adapter`. A migration with a breaking step must
 * declare `pendingChanges`. A migration spells every stored name as a
 * literal, so a later rename of a constant never changes it.
 */
import {
  BASELINE_ID,
  defineMigration,
  type Migration,
  type MigrationStep,
} from "@starkeep/storage-adapter";
import { compiler as qb } from "../query-builder.js";

const renameTables = (names: Record<string, string>): MigrationStep[] =>
  Object.entries(names).map(([from, to]) => ({ kind: "renameTable", from, to }));

const renameIndexes = (names: Record<string, string>): MigrationStep[] =>
  Object.entries(names).map(([from, to]) => ({ kind: "renameIndex", from, to }));

/** Every column that can hold the key of a common file, as `[table, column]`. */
const moveKeys = (columns: [table: string, column: string][]): MigrationStep[] =>
  columns.map(([table, column]) => ({
    kind: "rewriteKeyPrefix",
    table,
    column,
    key: column,
    from: "shared/",
    to: "common-data/",
  }));

/**
 * The move to the common data layout: common data under `common_data_`, the
 * platform's own tables under `platform_`, and files under `common-data/`.
 *
 * The sync engine's tables (`resident_keys`, `upload_queue`, `upload_sent`)
 * exist only where it ran, and a step on a missing table does nothing. Each
 * app's `_starkeep_sync_records` holds keys under `apps/`, which stay.
 */
const COMMON_DATA: Migration = defineMigration({
  id: "0002_common_data",
  pendingChanges: "carried",
  steps: [
    { kind: "moveObjects", from: "shared/", to: "common-data/" },
    ...renameTables({
      shared_records: "common_data_records",
      shared_record_labels: "common_data_record_labels",
      shared_object_availability: "common_data_object_availability",
      shared_record_archive_metadata: "common_data_record_archive_metadata",
      shared_record_audio_metadata: "common_data_record_audio_metadata",
      shared_record_code_metadata: "common_data_record_code_metadata",
      shared_record_data_metadata: "common_data_record_data_metadata",
      shared_record_document_metadata: "common_data_record_document_metadata",
      shared_record_example_metadata: "common_data_record_example_metadata",
      shared_record_font_metadata: "common_data_record_font_metadata",
      shared_record_image_metadata: "common_data_record_image_metadata",
      shared_record_model3d_metadata: "common_data_record_model3d_metadata",
      shared_record_text_metadata: "common_data_record_text_metadata",
      shared_record_video_metadata: "common_data_record_video_metadata",
      shared_access_grants: "platform_access_grants",
      shared_app_install_steps: "platform_app_install_steps",
      shared_app_label_keys: "platform_app_label_keys",
      shared_app_registry: "platform_app_registry",
      app_syncable_namespaces: "platform_app_syncable_namespaces",
      retained_app_data: "platform_retained_app_data",
    }),
    ...renameIndexes({
      idx_shared_records_type: "idx_common_data_records_type",
      idx_shared_records_node_watermark: "idx_common_data_records_node_watermark",
      idx_shared_records_origin_app: "idx_common_data_records_origin_app",
      idx_shared_records_parent_id: "idx_common_data_records_parent_id",
      idx_shared_records_content_hash: "idx_common_data_records_content_hash",
      uq_shared_records_stand_in_slot: "uq_common_data_records_stand_in_slot",
      uq_shared_records_parent_filename_hash: "uq_common_data_records_parent_filename_hash",
      idx_shared_access_grants_app: "idx_platform_access_grants_app",
      idx_shared_record_labels_reverse: "idx_common_data_record_labels_reverse",
      idx_shared_record_labels_node_watermark: "idx_common_data_record_labels_node_watermark",
      idx_shared_record_image_metadata_type_captured_at:
        "idx_common_data_record_image_metadata_type_captured_at",
      idx_shared_record_video_metadata_type_captured_at:
        "idx_common_data_record_video_metadata_type_captured_at",
    }),
    ...moveKeys([
      ["common_data_records", "object_storage_key"],
      ["common_data_object_availability", "object_storage_key"],
      ["resident_keys", "object_storage_key"],
      // An entry adopted from a manifest names its record by the key.
      ["resident_keys", "record_id"],
      ["upload_queue", "key"],
      ["upload_queue", "file_hash"],
      ["upload_sent", "key"],
      ["upload_sent", "file_hash"],
    ]),
  ],
});

/**
 * The column that records the HLC of each field of an app's row (STA-22). It
 * stays empty in every existing row: an empty value means that every field
 * changed at the row's `updated_at`.
 */
const FIELD_HLCS: Migration = defineMigration({
  id: "0003_field_hlcs",
  steps: [
    {
      kind: "addFieldHlcs",
      registry: "platform_app_syncable_namespaces",
      column: "_starkeep_field_hlcs",
      except: ["_starkeep_sync_records"],
    },
  ],
});

/**
 * When a member last added or restored each common record, which sync compares
 * with the record's deletion. A row from before the column keeps null, and its
 * last change counts instead: see `DataRecord.liveSince`. The second column
 * holds the row's change time at that write, so a later change by code that
 * does not know the columns shows.
 */
const RECORD_LIVE_SINCE: Migration = defineMigration({
  id: "0004_record_live_since",
  steps: [
    { kind: "addColumn", table: "common_data_records", column: "live_since", type: "TEXT" },
    { kind: "addColumn", table: "common_data_records", column: "live_since_as_of", type: "TEXT" },
  ],
});

/**
 * The copies of shared entries in a browser (STA-463): the shared tables that
 * each app declares, one row for each copy, and the changes that the cloud
 * refused.
 */
const APP_SHARED_COPIES: Migration = defineMigration({
  id: "0005_app_shared_copies",
  steps: [
    {
      kind: "addColumn",
      table: "platform_app_syncable_namespaces",
      column: "shared_tables_json",
      type: "TEXT",
    },
    {
      kind: "createTable",
      table: "platform_app_shared_copies",
      sql: qb.schema
        .createTable("platform_app_shared_copies")
        .ifNotExists()
        .addColumn("app_id", "text", (c) => c.notNull())
        .addColumn("set_id", "text", (c) => c.notNull())
        .addColumn("person_id", "text", (c) => c.notNull())
        .addColumn("copy_id", "text", (c) => c.notNull())
        .addColumn("mark", "text")
        .addColumn("loaded_json", "text", (c) => c.notNull())
        .addColumn("not_allowed", "integer", (c) => c.notNull())
        .addColumn("may_delete_any", "integer", (c) => c.notNull())
        .addColumn("last_given_time", "text")
        .addPrimaryKeyConstraint("pk_platform_app_shared_copies", ["app_id", "set_id"] as never[])
        .compile().sql,
    },
    {
      kind: "createTable",
      table: "platform_app_shared_refusals",
      sql: qb.schema
        .createTable("platform_app_shared_refusals")
        .ifNotExists()
        .addColumn("id", "text", (c) => c.primaryKey())
        .addColumn("app_id", "text", (c) => c.notNull())
        .addColumn("set_id", "text", (c) => c.notNull())
        .addColumn("table_name", "text", (c) => c.notNull())
        .addColumn("key_json", "text", (c) => c.notNull())
        .addColumn("changes_json", "text", (c) => c.notNull())
        .addColumn("code", "text", (c) => c.notNull())
        .addColumn("refused_at", "text", (c) => c.notNull())
        .compile().sql,
    },
  ],
});

/**
 * The names of a set's people in a browser, when they came, and which stored
 * data of the cloud the entries of each table come from (STA-463).
 */
const APP_SHARED_PEOPLE: Migration = defineMigration({
  id: "0006_app_shared_people",
  steps: [
    {
      kind: "addColumn",
      table: "platform_app_shared_copies",
      column: "people_at",
      type: "TEXT",
    },
    {
      kind: "addColumn",
      table: "platform_app_shared_copies",
      column: "data_json",
      type: "TEXT",
    },
    {
      kind: "createTable",
      table: "platform_app_shared_people",
      sql: qb.schema
        .createTable("platform_app_shared_people")
        .ifNotExists()
        .addColumn("app_id", "text", (c) => c.notNull())
        .addColumn("set_id", "text", (c) => c.notNull())
        .addColumn("person_id", "text", (c) => c.notNull())
        .addColumn("name", "text")
        .addColumn("place", "integer")
        .addColumn("answered", "integer", (c) => c.notNull())
        .addPrimaryKeyConstraint("pk_platform_app_shared_people", [
          "app_id",
          "set_id",
          "person_id",
        ] as never[])
        .compile().sql,
    },
  ],
});

/** The groups of the person, on the record of the copy for all users of the app (STA-675). */
const APP_SHARED_GROUPS: Migration = defineMigration({
  id: "0007_app_shared_groups",
  steps: [
    {
      kind: "addColumn",
      table: "platform_app_shared_copies",
      column: "groups_json",
      type: "TEXT",
    },
  ],
});

export const LOCAL_MIGRATIONS: readonly Migration[] = [
  defineMigration({ id: BASELINE_ID, steps: [{ kind: "baseline" }] }),
  COMMON_DATA,
  FIELD_HLCS,
  RECORD_LIVE_SINCE,
  APP_SHARED_COPIES,
  APP_SHARED_PEOPLE,
  APP_SHARED_GROUPS,
];
