import { defineMigration } from "@starkeep/storage-adapter";

/**
 * The tables that all users of an app keep together, beside the app's personal
 * tables (STA-463). They stand in columns of their own, because code from before
 * them reads `tables_json` and would take a shared table for a personal one.
 * An empty value means that the app has none.
 */
export default defineMigration({
  id: "0010_app_shared_data",
  steps: ["platform.app_syncable_namespaces", "platform.retained_app_data"].flatMap((table) => [
    { kind: "addColumn" as const, table, column: "shared_tables_json", type: "text" },
    { kind: "addColumn" as const, table, column: "shared_files_enabled", type: "boolean" },
  ]),
});
