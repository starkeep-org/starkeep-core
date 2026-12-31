import { defineMigration } from "@starkeep/storage-adapter";

/**
 * Groups in the shared data of an app (STA-625): who owns each group, and who
 * else reads or writes in it. A deleted group keeps its row, so its ID never
 * names a new group. The owner stands in the row of the group alone, so a group
 * has one owner.
 *
 * The cloud data server reads and writes the lists as Drive, after its own
 * check of the person. No app's role and no screen of Admin reaches them. Drive's
 * role cannot delete a group's row.
 *
 * The tables whose entries belong to groups stand in a registry column of their
 * own, because code from before them would open such a table to all users.
 */
export default defineMigration({
  id: "0013_app_groups",
  steps: [
    {
      kind: "createTable",
      table: "platform.app_groups",
      sql: `CREATE TABLE IF NOT EXISTS platform.app_groups (
        app_id text NOT NULL,
        id text NOT NULL,
        owner_user_id text NOT NULL,
        deleted_at_ms bigint,
        PRIMARY KEY (app_id, id)
      )`,
    },
    {
      kind: "createTable",
      table: "platform.app_group_members",
      sql: `CREATE TABLE IF NOT EXISTS platform.app_group_members (
        app_id text NOT NULL,
        group_id text NOT NULL,
        user_id text NOT NULL,
        can text NOT NULL,
        PRIMARY KEY (app_id, group_id, user_id)
      )`,
    },
    { kind: "grant", sql: "GRANT SELECT, INSERT, UPDATE ON platform.app_groups TO {drive}" },
    {
      kind: "grant",
      sql: "GRANT SELECT, INSERT, UPDATE, DELETE ON platform.app_group_members TO {drive}",
    },
    // The record of kept data first, because an uninstall copies each column that the
    // registry of installed apps has.
    ...["platform.retained_app_data", "platform.app_syncable_namespaces"].map((table) => ({
      kind: "addColumn" as const,
      table,
      column: "group_tables_json",
      type: "text",
    })),
  ],
});
