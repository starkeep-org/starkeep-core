import { defineMigration } from "@starkeep/storage-adapter";

/**
 * Which apps each account may use (STA-351). An account without a row in
 * `platform.accounts`, or with `all_apps`, may use every app. Any other
 * account may use the apps that `platform.app_entitlements` lists for it.
 *
 * The operator's screens and commands write both tables as the installer. The
 * cloud data server reads them as Drive on every path that serves an app. No
 * app's role reaches them, unlike the registry tables that PUBLIC reads: the
 * rows say what one person may do, and no app needs them.
 */
export default defineMigration({
  id: "0004_account_apps",
  steps: [
    {
      kind: "createTable",
      table: "platform.accounts",
      sql: `CREATE TABLE IF NOT EXISTS platform.accounts (
        user_id text NOT NULL PRIMARY KEY,
        all_apps boolean NOT NULL
      )`,
    },
    {
      kind: "createTable",
      table: "platform.app_entitlements",
      sql: `CREATE TABLE IF NOT EXISTS platform.app_entitlements (
        user_id text NOT NULL,
        app_id text NOT NULL,
        PRIMARY KEY (user_id, app_id)
      )`,
    },
    {
      kind: "grant",
      sql: "GRANT SELECT, INSERT, UPDATE, DELETE ON platform.accounts TO {installer}",
    },
    {
      kind: "grant",
      sql: "GRANT SELECT, INSERT, UPDATE, DELETE ON platform.app_entitlements TO {installer}",
    },
    { kind: "grant", sql: "GRANT SELECT ON platform.accounts TO {drive}" },
    { kind: "grant", sql: "GRANT SELECT ON platform.app_entitlements TO {drive}" },
  ],
});
