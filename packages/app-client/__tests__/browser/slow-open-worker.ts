/**
 * A worker entry whose pool takes a second to open, so a test can close the
 * client while the leader waits for its worker's open.
 */
import { openSahPool } from "@starkeep/storage-sqlite/browser";
import { serveOfflineCopy } from "../../src/browser/serve.js";

serveOfflineCopy({
  openPool: async (directory) => {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    return openSahPool(directory);
  },
});
