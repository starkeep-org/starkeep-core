import { defineMigration } from "@starkeep/storage-adapter";

/**
 * Files in the groups of an app (STA-625): whether an app keeps some. The column
 * stands apart from `shared_files_enabled`, so a call that names no group opens
 * nothing in an app that keeps files in groups alone.
 */
export default defineMigration({
  id: "0014_app_group_files",
  // The record of kept data first, because an uninstall copies each column that the
  // registry of installed apps has.
  steps: ["platform.retained_app_data", "platform.app_syncable_namespaces"].map((table) => ({
    kind: "addColumn" as const,
    table,
    column: "group_files_enabled",
    type: "boolean",
  })),
});
