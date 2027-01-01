/**
 * A worker entry whose disk gets full when a test says so, on the channel
 * `full-disk`. `full`: the database file may grow no more, so SQLite answers a
 * larger change as on a full disk. `stuck`: nothing can leave the file either.
 */
import { openSahPool } from "@starkeep/storage-sqlite/browser";
import { serveOfflineCopy } from "../../src/browser/serve.js";

serveOfflineCopy({
  openPool: async (directory) => {
    const pool = await openSahPool(directory);
    let stuck = false;
    return {
      ...pool,
      driver: {
        ...pool.driver,
        open(path) {
          const db = pool.driver.open(path);
          new BroadcastChannel("full-disk").onmessage = ({ data }) => {
            if (data === "stuck") stuck = true;
            else db.exec("PRAGMA max_page_count = 1");
          };
          return {
            exec: (sql) => db.exec(sql),
            prepare(sql) {
              if (stuck && /^delete from "shared_/i.test(sql)) {
                throw Object.assign(new Error("database or disk is full"), { resultCode: 13 });
              }
              return db.prepare(sql);
            },
          };
        },
      },
    };
  },
});
