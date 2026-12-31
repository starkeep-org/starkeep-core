import { defineMigration } from "@starkeep/storage-adapter";

/**
 * The HTML file that an app's public links open (STA-64). An install writes it
 * together with the manifest that declares it, once the script files that the
 * page names are up.
 *
 * It has a table of its own, because Aurora DSQL charges a read for the whole
 * row, and many requests read the app's row in `platform.app_registry`. The
 * database deletes the page with that row. Every role may read the page, as it
 * may read the app's row: anyone on the internet gets it.
 */
export default defineMigration({
  id: "0012_public_link_page",
  steps: [
    {
      kind: "createTable",
      table: "platform.public_link_pages",
      sql: `CREATE TABLE IF NOT EXISTS platform.public_link_pages (
        app_id text NOT NULL PRIMARY KEY
          REFERENCES platform.app_registry (app_id) ON DELETE CASCADE,
        page text NOT NULL
      )`,
    },
    {
      kind: "grant",
      sql: "GRANT SELECT, INSERT, UPDATE, DELETE ON platform.public_link_pages TO {installer}",
    },
    { kind: "grant", sql: "GRANT SELECT ON platform.public_link_pages TO PUBLIC" },
  ],
});
