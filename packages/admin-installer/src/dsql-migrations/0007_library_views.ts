import { defineMigration } from "@starkeep/storage-adapter";

/**
 * Who may view whose library in which app (STA-461). A row starts as an
 * invitation with the hash of its code and becomes a view when somebody
 * accepts it. `opens` keeps, as JSON, what the app offered at the invitation.
 *
 * The cloud data server reads and writes the rows as Drive. The installer, which
 * the operator's screens and commands use, sees and ends views and can open
 * none. No app's role reaches the table.
 */
export default defineMigration({
  id: "0007_library_views",
  steps: [
    {
      kind: "createTable",
      table: "platform.library_views",
      sql: `CREATE TABLE IF NOT EXISTS platform.library_views (
        id text NOT NULL PRIMARY KEY,
        owner_user_id text NOT NULL,
        owner_email text NOT NULL,
        app_id text NOT NULL,
        viewer_user_id text,
        viewer_email text,
        code_hash text,
        code_expires_at_ms bigint,
        created_at_ms bigint NOT NULL,
        accepted_at_ms bigint,
        opens text NOT NULL
      )`,
    },
    {
      kind: "grant",
      sql: "GRANT SELECT, DELETE ON platform.library_views TO {installer}",
    },
    {
      kind: "grant",
      sql: "GRANT SELECT, INSERT, UPDATE, DELETE ON platform.library_views TO {drive}",
    },
  ],
});
