import { defineMigration } from "@starkeep/storage-adapter";

/**
 * The preview picture of a public link (STA-64): what the picture is, and its
 * bytes in a table of their own, one row in each for a link that has one. Aurora
 * DSQL charges a read for the whole row, also for the columns that the query
 * leaves out, so a list of links beside the bytes would pay for every picture.
 *
 * The database deletes both rows with the link's row, so every way to end a
 * link ends its picture, also in an older admin-web or installer. It refuses a
 * picture for a link that is gone.
 *
 * The rights are those of `public_sharing.public_shares`: the cut by app and by
 * owner is the broker's.
 */
export default defineMigration({
  id: "0011_public_share_previews",
  steps: [
    {
      kind: "createTable",
      table: "public_sharing.public_share_previews",
      sql: `CREATE TABLE IF NOT EXISTS public_sharing.public_share_previews (
        share_id text NOT NULL PRIMARY KEY
          REFERENCES public_sharing.public_shares (id) ON DELETE CASCADE,
        record_id text NOT NULL,
        format text NOT NULL CHECK (format IN ('jpeg', 'png')),
        width integer NOT NULL,
        height integer NOT NULL,
        version text NOT NULL
      )`,
    },
    {
      kind: "createTable",
      table: "public_sharing.public_share_preview_bytes",
      sql: `CREATE TABLE IF NOT EXISTS public_sharing.public_share_preview_bytes (
        share_id text NOT NULL PRIMARY KEY
          REFERENCES public_sharing.public_shares (id) ON DELETE CASCADE,
        version text NOT NULL,
        bytes bytea NOT NULL
      )`,
    },
    {
      kind: "grant",
      sql: "GRANT SELECT, INSERT, UPDATE, DELETE ON public_sharing.public_share_previews TO PUBLIC",
    },
    {
      kind: "grant",
      sql: "GRANT SELECT, INSERT, UPDATE, DELETE ON public_sharing.public_share_preview_bytes TO PUBLIC",
    },
  ],
});
