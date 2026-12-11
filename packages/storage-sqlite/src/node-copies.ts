/** A Node store's copies before breaking migrations (`StoreCopies`). */
import { closeSync, fsyncSync, openSync, renameSync, rmSync } from "node:fs";
import type { StoreCopies } from "./migrations/runner.js";

/** The copies at the paths that `path` names, or no copy where it answers null. */
export function nodeStoreCopies(path: StoreCopies["path"]): StoreCopies {
  return {
    path,
    partial: (file) => `${file}.${process.pid}.partial`,
    remove: (file) => rmSync(file, { force: true }),
    rename: (from, to) => {
      // SQLite does not flush the file that `VACUUM INTO` writes.
      const fd = openSync(from, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(from, to);
    },
  };
}
