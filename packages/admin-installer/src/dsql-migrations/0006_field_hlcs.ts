import { defineMigration } from "@starkeep/storage-adapter";

/**
 * The column that records the HLC of each field of an app's row (STA-22), in
 * every app's tables but the file index. It stays empty in every existing row:
 * an empty value means that every field changed at the row's `updated_at`.
 *
 * It runs after the deploy. The code before it sends every column of a row to
 * a device, and a device without the column refuses such a row.
 */
export default defineMigration({
  id: "0006_field_hlcs",
  afterDeploy: true,
  steps: [
    {
      kind: "addFieldHlcs",
      registry: "platform.app_syncable_namespaces",
      column: "_starkeep_field_hlcs",
      except: ["_starkeep_sync_records"],
    },
  ],
});
