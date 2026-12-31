/**
 * The cloud's schemas, on Postgres, for tests that run real SQL.
 *
 * `createReleaseOneSchema` writes migration `0001_baseline` the way
 * `admin-installer/src/dsql-schema-init.ts` creates it, minus what only DSQL
 * has (`CREATE INDEX ASYNC`, the IAM role mappings, the grants).
 * Every owned table leads with `user_id`, first in its primary key, and
 * `admin-installer/__tests__/dsql-schema-init.test.ts` holds the installer to
 * the same shape, so the two cannot drift apart without a test noticing on one
 * side.
 *
 * Used by `two-users.test.ts` here and by the broker's two-user route test.
 */
import type { PGlite } from "@electric-sql/pglite";
import { CATEGORIES, hasMetadataTable, pgMetadataDdl } from "@starkeep/protocol-primitives";

/**
 * The cloud's schemas as the code reads them: the baseline, then
 * `0002_common_data`'s renames, the tables of `0005_account_apps` and
 * `0007_library_views`, the columns of `0008_record_live_since`,
 * `0009_account_names` and `0010_app_shared_data`, and the tables of
 * `0011_public_share_previews` and `0012_public_link_page`.
 */
export async function createCloudSchema(pg: PGlite): Promise<void> {
  await createReleaseOneSchema(pg);
  await pg.exec(`
    ALTER SCHEMA shared RENAME TO common_data;
    ALTER TABLE common_data.records ADD COLUMN live_since text;
    ALTER TABLE common_data.records ADD COLUMN live_since_as_of text;
    CREATE SCHEMA IF NOT EXISTS platform;
    ALTER TABLE common_data.access_grants SET SCHEMA platform;
    ALTER TABLE common_data.app_label_keys SET SCHEMA platform;
    ALTER TABLE common_data.app_mobile_identities SET SCHEMA platform;
    ALTER TABLE common_data.app_registry SET SCHEMA platform;
    CREATE TABLE platform.public_link_pages (
      app_id text NOT NULL PRIMARY KEY
        REFERENCES platform.app_registry (app_id) ON DELETE CASCADE,
      page text NOT NULL
    );
    ALTER TABLE common_data.app_syncable_namespaces SET SCHEMA platform;
    ALTER TABLE platform.app_syncable_namespaces ADD COLUMN shared_tables_json text;
    ALTER TABLE platform.app_syncable_namespaces ADD COLUMN shared_files_enabled boolean;
    CREATE TABLE platform.accounts (
      user_id text NOT NULL PRIMARY KEY,
      all_apps boolean NOT NULL,
      display_name text
    );
    CREATE TABLE platform.app_entitlements (
      user_id text NOT NULL,
      app_id text NOT NULL,
      PRIMARY KEY (user_id, app_id)
    );
    CREATE TABLE platform.library_views (
      id text NOT NULL PRIMARY KEY,
      owner_user_id text NOT NULL,
      owner_email text NOT NULL,
      app_id text NOT NULL,
      viewer_user_id text,
      viewer_email text,
      code_hash text,
      code_expires_at_ms bigint,
      created_at_ms bigint NOT NULL,
      accepted_at_ms bigint
    );
    CREATE TABLE public_sharing.public_share_previews (
      share_id text NOT NULL PRIMARY KEY
        REFERENCES public_sharing.public_shares (id) ON DELETE CASCADE,
      record_id text NOT NULL,
      format text NOT NULL CHECK (format IN ('jpeg', 'png')),
      width integer NOT NULL,
      height integer NOT NULL,
      version text NOT NULL
    );
    CREATE TABLE public_sharing.public_share_preview_bytes (
      share_id text NOT NULL PRIMARY KEY
        REFERENCES public_sharing.public_shares (id) ON DELETE CASCADE,
      version text NOT NULL,
      bytes bytea NOT NULL
    );
  `);
}

/** Migration `0001_baseline`'s schemas, as release 1 left them. */
export async function createReleaseOneSchema(pg: PGlite): Promise<void> {
  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS shared;
    CREATE TABLE shared.records (
      user_id text NOT NULL,
      id text NOT NULL,
      type text NOT NULL,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      node_id text NOT NULL,
      deleted_at text,
      version integer NOT NULL DEFAULT 1,
      content_hash text NOT NULL,
      object_storage_key text NOT NULL,
      mime_type text,
      size_bytes bigint NOT NULL,
      original_filename text,
      original_created_at text,
      original_updated_at text,
      origin_app_id text NOT NULL,
      parent_id text,
      stand_in_role text CHECK (stand_in_role IN ('canonical', 'smaller')),
      fidelity integer,
      canonical_threshold integer,
      self_canonical boolean,
      stand_in_slot text,
      PRIMARY KEY (user_id, id)
    );
    CREATE UNIQUE INDEX uq_records_parent_filename_hash
      ON shared.records (user_id, parent_id, original_filename, content_hash, deleted_at) NULLS NOT DISTINCT;
    CREATE UNIQUE INDEX uq_records_stand_in_slot ON shared.records (user_id, parent_id, stand_in_slot);
    CREATE TABLE shared.record_labels (
      user_id text NOT NULL,
      record_id text NOT NULL,
      app_id text NOT NULL,
      key text NOT NULL,
      value text NOT NULL,
      record_type text NOT NULL,
      created_at text NOT NULL,
      updated_at text NOT NULL,
      node_id text NOT NULL,
      deleted_at text,
      PRIMARY KEY (user_id, record_id, app_id, key, value)
    );
    CREATE TABLE shared.node_watermarks_records (
      user_id text NOT NULL,
      type text NOT NULL,
      node_id text NOT NULL,
      updated_at text NOT NULL,
      PRIMARY KEY (user_id, type, node_id)
    );
    CREATE TABLE shared.node_watermarks_labels (
      user_id text NOT NULL,
      record_type text NOT NULL,
      node_id text NOT NULL,
      updated_at text NOT NULL,
      PRIMARY KEY (user_id, record_type, node_id)
    );
    CREATE TABLE shared.object_availability (
      user_id text NOT NULL,
      object_storage_key text NOT NULL,
      state text NOT NULL,
      tier text,
      expected_latency_hours integer,
      ready_at_ms bigint,
      restored_until_ms bigint,
      observed_at_ms bigint NOT NULL,
      PRIMARY KEY (user_id, object_storage_key)
    );
    CREATE TABLE shared.access_grants (
      app_id text NOT NULL,
      type_id text NOT NULL,
      access text NOT NULL,
      metadata_write boolean NOT NULL DEFAULT false,
      PRIMARY KEY (app_id, type_id)
    );
    CREATE TABLE shared.app_label_keys (
      app_id text NOT NULL,
      key text NOT NULL,
      description text,
      PRIMARY KEY (app_id, key)
    );
    CREATE TABLE shared.app_mobile_identities (
      app_id text PRIMARY KEY,
      android_package text NOT NULL,
      android_cert_digests text NOT NULL,
      callback_scheme text NOT NULL
    );
    CREATE TABLE shared.app_syncable_namespaces (
      app_id text PRIMARY KEY,
      tables_json text NOT NULL,
      files_enabled boolean NOT NULL DEFAULT false
    );
    CREATE SCHEMA IF NOT EXISTS public_sharing;
    CREATE TABLE public_sharing.app_capabilities (
      app_id text PRIMARY KEY
    );
    CREATE TABLE public_sharing.public_shares (
      id text PRIMARY KEY,
      link_token text NOT NULL,
      owner_user_id text NOT NULL,
      app_id text NOT NULL,
      source_kind text NOT NULL CHECK (source_kind IN ('label', 'record')),
      label_key text,
      label_value text,
      record_id text,
      serves text NOT NULL CHECK (serves IN ('stand-in', 'original')),
      title text NOT NULL,
      item_id_salt text NOT NULL,
      created_at_ms bigint NOT NULL,
      expires_at_ms bigint
    );
    CREATE UNIQUE INDEX uq_public_shares_link_token ON public_sharing.public_shares (link_token);
    CREATE TABLE shared.app_registry (
      app_id text PRIMARY KEY,
      version text NOT NULL,
      name text,
      web_app boolean NOT NULL DEFAULT false,
      mobile_app boolean NOT NULL DEFAULT false,
      manifest text
    );
    CREATE SCHEMA IF NOT EXISTS delegation;
    CREATE TABLE delegation.grants (
      id text PRIMARY KEY,
      user_id text NOT NULL,
      app_id text NOT NULL,
      channel text NOT NULL CHECK (channel IN ('app', 'platform')),
      mode text NOT NULL CHECK (mode IN ('read', 'readwrite')),
      client_name text NOT NULL,
      cognito_refresh_ciphertext text NOT NULL,
      created_at_ms bigint NOT NULL,
      expires_at_ms bigint NOT NULL,
      revoked_at_ms bigint,
      last_used_at_ms bigint,
      last_write_at_ms bigint,
      client_id text,
      redirect_host text
    );
    CREATE TABLE delegation.authorizations (
      id text PRIMARY KEY,
      user_id text NOT NULL,
      user_email text NOT NULL,
      app_id text NOT NULL,
      resource text NOT NULL,
      client_id text NOT NULL,
      client_name text NOT NULL,
      redirect_uri text NOT NULL,
      state text,
      code_challenge text NOT NULL,
      requested_scope text NOT NULL,
      mode text CHECK (mode IN ('read', 'readwrite')),
      days integer,
      cognito_refresh_ciphertext text NOT NULL,
      code_hash text,
      code_expires_at_ms bigint,
      created_at_ms bigint NOT NULL,
      expires_at_ms bigint NOT NULL,
      used_at_ms bigint
    );
    CREATE INDEX idx_delegation_authorizations_code ON delegation.authorizations (code_hash);
    CREATE TABLE delegation.refresh_tokens (
      token_hash text PRIMARY KEY,
      grant_id text NOT NULL,
      app_id text NOT NULL,
      created_at_ms bigint NOT NULL,
      expires_at_ms bigint NOT NULL,
      rotated_at_ms bigint
    );
    CREATE TABLE delegation.jobs (
      id text PRIMARY KEY,
      user_id text NOT NULL,
      app_id text NOT NULL,
      job text NOT NULL,
      mode text NOT NULL CHECK (mode IN ('read', 'readwrite')),
      time_zone text NOT NULL,
      time_of_day text,
      cognito_refresh_ciphertext text NOT NULL,
      created_at_ms bigint NOT NULL,
      updated_at_ms bigint NOT NULL,
      revoked_at_ms bigint,
      next_due_at_ms bigint,
      lease_id text,
      lease_until_ms bigint,
      last_started_at_ms bigint,
      last_finished_at_ms bigint,
      last_status text,
      last_message text,
      attention text,
      failures integer NOT NULL DEFAULT 0
    );
    CREATE SCHEMA IF NOT EXISTS platform;
    CREATE TABLE platform.sign_in_handoffs (
      id text PRIMARY KEY,
      payload_ciphertext text NOT NULL,
      created_at_ms bigint NOT NULL,
      expires_at_ms bigint NOT NULL
    );
    CREATE TABLE platform.browser_keys (
      key_id text PRIMARY KEY,
      user_id text NOT NULL,
      app_id text NOT NULL,
      public_key text NOT NULL,
      created_at_ms bigint NOT NULL,
      last_used_at_ms bigint NOT NULL
    );
  `);
  for (const c of CATEGORIES.filter((c) => hasMetadataTable(c.id))) {
    await pg.exec(pgMetadataDdl(c, `shared.record_${c.id}_metadata`));
  }
}

/**
 * An app's node watermark table, as `admin-installer/src/dsql-ddl.ts` creates
 * it beside the app's synced tables. `appTables` is what the names of the app's
 * tables start with, such as `app_data.planner__`.
 */
export async function createAppNodeWatermarks(pg: PGlite, appTables: string): Promise<void> {
  await pg.exec(`
    CREATE TABLE ${appTables}_starkeep_node_watermarks (
      user_id text NOT NULL,
      table_name text NOT NULL,
      node_id text NOT NULL,
      updated_at text NOT NULL,
      PRIMARY KEY (user_id, table_name, node_id)
    );
  `);
}
