import { defineMigration } from "@starkeep/storage-adapter";

/**
 * The name of each person, as an admin typed it (STA-463). An account without
 * a name has none here, and pages show the email address. The table's grants
 * cover the column, so the installer writes names and Drive reads them.
 */
export default defineMigration({
  id: "0009_account_names",
  steps: [{ kind: "addColumn", table: "platform.accounts", column: "display_name", type: "text" }],
});
