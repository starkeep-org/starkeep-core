/** A Node store's copies before breaking migrations (`StoreCopies`). */
import { closeSync, fsyncSync, openSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import process from "node:process";
import type { StoreCopies } from "./migrations/runner.js";

/** The copies at the paths that `path` names, or no copy where it answers null. */
export function nodeStoreCopies(path: StoreCopies["path"]): StoreCopies {
  return {
    path,
    // The name holds the process id, so a later run can tell a stopped
    // process's file, which holds as much space as the store, from a running
    // one's. A process writes one copy at a time, so its own file is stale too.
    begin: (file) => {
      const dir = dirname(file);
      const prefix = `${basename(file)}.`;
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(prefix)) continue;
        const pid = /^(\d+)\.partial$/.exec(name.slice(prefix.length))?.[1];
        if (pid && (Number(pid) === process.pid || !isRunning(Number(pid)))) {
          rmSync(join(dir, name), { force: true });
        }
      }
      return `${file}.${process.pid}.partial`;
    },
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

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // Another user's process refuses the signal, and runs all the same.
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
