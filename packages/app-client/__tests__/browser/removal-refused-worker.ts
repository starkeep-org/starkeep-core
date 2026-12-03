/**
 * A worker entry whose pool refuses to be removed, as a browser may refuse to
 * delete the origin-private file system's files. The copy opens and syncs as
 * usual; only a sign-out's deletion fails.
 */
import { openSahPool } from "@starkeep/storage-sqlite/browser";
import { serveOfflineCopy } from "../../src/browser/serve.js";

serveOfflineCopy({
  openPool: async (directory) => {
    const pool = await openSahPool(directory);
    return {
      driver: pool.driver,
      remove: async () => {
        throw new Error("the browser refused to delete the pool");
      },
    };
  },
});
