/**
 * The local schema of origin/main 61e644c8, the build before the migration
 * ledger (STA-295), generated from its `initializeLocalSchema`, tables first.
 * A TypeScript string rather than a .sql file, so the browser suite reads it
 * without `node:fs`.
 */
export const PRE_LEDGER_SCHEMA = `
-- The local schema of origin/main 61e644c8, before the migration ledger (STA-295).
-- Generated from that commit's initializeLocalSchema; tests adopt a store built from it.
CREATE TABLE "app_syncable_namespaces" ("app_id" text primary key, "tables_json" text not null, "files_enabled" integer default 0 not null, "created_at" text default (datetime('now')) not null);
CREATE TABLE "retained_app_data" ("app_id" text primary key, "name" text not null, "tables_json" text not null, "files_enabled" integer default 0 not null, "retained_at" text default (datetime('now')) not null);
CREATE TABLE "shared_access_grants" ("app_id" text not null, "type_id" text not null, "access" text not null check (access IN ('read', 'readwrite')), "metadata_write" integer default 0 not null, "created_at" text default (datetime('now')) not null, constraint "pk_shared_access_grants" primary key ("app_id", "type_id"));
CREATE TABLE "shared_app_install_steps" ("app_id" text not null, "operation" text not null check (operation IN ('install', 'uninstall')), "step" text not null, "status" text not null check (status IN ('pending', 'done', 'failed')), "error" text, "updated_at" text default (datetime('now')) not null, constraint "pk_shared_app_install_steps" primary key ("app_id", "operation", "step"));
CREATE TABLE "shared_app_label_keys" ("app_id" text not null, "key" text not null, "description" text, "created_at" text default (datetime('now')) not null, constraint "pk_shared_app_label_keys" primary key ("app_id", "key"));
CREATE TABLE "shared_app_registry" ("app_id" text primary key, "name" text not null, "version" text not null, "tier" text default 'app' not null, "manifest" text not null, "status" text default 'installing' not null, "hmac_secret" text not null, "installed_at" text default (datetime('now')) not null, "updated_at" text default (datetime('now')) not null, "source_dir" text);
CREATE TABLE "shared_object_availability" ("object_storage_key" text primary key, "state" text not null, "tier" text, "expected_latency_hours" integer, "ready_at_ms" integer, "restored_until_ms" integer, "observed_at_ms" integer not null);
CREATE TABLE shared_record_archive_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      entry_count INTEGER,
      uncompressed_bytes INTEGER,
      compression TEXT
    );
CREATE TABLE shared_record_audio_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      duration_ms INTEGER,
      sample_rate INTEGER,
      channels INTEGER,
      bitrate INTEGER,
      codec TEXT,
      title TEXT,
      artist TEXT,
      album TEXT,
      track_number INTEGER,
      year INTEGER,
      genre TEXT
    );
CREATE TABLE shared_record_code_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      line_count INTEGER,
      encoding TEXT
    );
CREATE TABLE shared_record_data_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      row_count INTEGER,
      column_count INTEGER,
      schema_json TEXT
    );
CREATE TABLE shared_record_document_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      page_count INTEGER,
      word_count INTEGER,
      author TEXT,
      title TEXT,
      created_at TEXT,
      modified_at TEXT,
      language TEXT
    );
CREATE TABLE shared_record_example_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      line_count INTEGER,
      word_count INTEGER,
      char_count INTEGER
    );
CREATE TABLE shared_record_font_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      family TEXT,
      subfamily TEXT,
      weight INTEGER,
      style TEXT,
      format TEXT
    );
CREATE TABLE shared_record_image_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      width INTEGER,
      height INTEGER,
      color_space TEXT,
      orientation INTEGER,
      captured_at TEXT,
      camera_make TEXT,
      camera_model TEXT,
      lens_model TEXT,
      f_number REAL,
      exposure_time TEXT,
      iso INTEGER,
      focal_length_mm REAL,
      gps_lat REAL,
      gps_lon REAL,
      exif_present INTEGER,
      perceptual_hash TEXT,
      thumb_hash TEXT
    );
CREATE TABLE "shared_record_labels" ("record_id" text not null, "app_id" text not null, "key" text not null, "value" text not null, "record_type" text not null, "created_at" text not null, "updated_at" text not null, "node_id" text not null, "deleted_at" text, constraint "pk_shared_record_labels" primary key ("record_id", "app_id", "key", "value"));
CREATE TABLE shared_record_model3d_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      vertex_count INTEGER,
      face_count INTEGER,
      has_textures INTEGER,
      has_animation INTEGER
    );
CREATE TABLE shared_record_text_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      line_count INTEGER,
      encoding TEXT
    );
CREATE TABLE shared_record_video_metadata (
      record_id TEXT PRIMARY KEY,
      record_type TEXT NOT NULL,
      deleted_at TEXT,
      width INTEGER,
      height INTEGER,
      duration_ms INTEGER,
      frame_rate REAL,
      video_codec TEXT,
      audio_codec TEXT,
      bitrate INTEGER,
      captured_at TEXT,
      gps_lat REAL,
      gps_lon REAL,
      thumb_hash TEXT
    );
CREATE TABLE "shared_records" ("id" text primary key, "type" text not null, "created_at" text not null, "updated_at" text not null, "node_id" text not null, "deleted_at" text, "version" integer default 1 not null, "content_hash" text not null, "object_storage_key" text not null, "mime_type" text, "size_bytes" integer not null, "original_filename" text, "original_created_at" text, "original_updated_at" text, "origin_app_id" text not null, "parent_id" text, "stand_in_role" text check (stand_in_role IN ('canonical', 'smaller')), "fidelity" integer, "canonical_threshold" integer, "self_canonical" integer, "stand_in_slot" text);
CREATE INDEX "idx_shared_access_grants_app" on "shared_access_grants" ("app_id");
CREATE INDEX "idx_shared_record_image_metadata_type_captured_at" ON shared_record_image_metadata("record_type", "captured_at");
CREATE INDEX "idx_shared_record_labels_node_watermark" on "shared_record_labels" ("node_id", "updated_at");
CREATE INDEX "idx_shared_record_labels_reverse" on "shared_record_labels" ("app_id", "key", "deleted_at", "value", "record_id");
CREATE INDEX "idx_shared_record_video_metadata_type_captured_at" ON shared_record_video_metadata("record_type", "captured_at");
CREATE INDEX "idx_shared_records_content_hash" on "shared_records" ("content_hash", "parent_id", "deleted_at");
CREATE INDEX "idx_shared_records_node_watermark" on "shared_records" ("node_id", "updated_at");
CREATE INDEX "idx_shared_records_origin_app" on "shared_records" ("origin_app_id");
CREATE INDEX "idx_shared_records_parent_id" on "shared_records" ("parent_id");
CREATE INDEX "idx_shared_records_type" on "shared_records" ("type");
CREATE UNIQUE INDEX "uq_shared_records_parent_filename_hash" on "shared_records" (COALESCE(parent_id, ''), COALESCE(original_filename, ''), content_hash) where "deleted_at" is null;
CREATE UNIQUE INDEX "uq_shared_records_stand_in_slot" on "shared_records" ("parent_id", "stand_in_slot");
`;
