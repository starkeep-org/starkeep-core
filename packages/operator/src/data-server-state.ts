/**
 * The local data server's state while it starts (STA-295, plan D14).
 *
 * The data server runs its migrations before it listens, so `/health` cannot
 * say that it is upgrading. It writes `data-server-state.json` in the
 * Starkeep folder instead: `upgrading` while a migration runs, `failed` with
 * the message before it exits on a refusal or a failure, and no file once it
 * listens. admin-web's Data Server card reads the file (MIGRATE-005,
 * MIGRATE-011, MIGRATE-012, MIGRATE-014).
 *
 * The data server writes the file, and admin-web reads it; this module has
 * no dependency beyond Node, so both import it.
 */
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const DATA_SERVER_STATE_FILE = "data-server-state.json";

export type DataServerState =
  | { state: "upgrading"; migration: string }
  | { state: "failed"; message: string }
  /**
   * The data is ready and the server is about to listen. `lines` are the
   * data's lines, such as "data.db: recorded at 0001_baseline.", for the
   * terminal that started the server (MIGRATE-029).
   */
  | { state: "ready"; lines: string[] };

export function writeDataServerState(dir: string, state: DataServerState): void {
  const path = join(dir, DATA_SERVER_STATE_FILE);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(state));
  renameSync(temp, path);
}

export function clearDataServerState(dir: string): void {
  rmSync(join(dir, DATA_SERVER_STATE_FILE), { force: true });
}

/** The state the last start left, or null when it listens or never wrote one. */
export function readDataServerState(dir: string): DataServerState | null {
  const path = join(dir, DATA_SERVER_STATE_FILE);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (raw.state === "upgrading" && typeof raw.migration === "string") {
      return { state: "upgrading", migration: raw.migration };
    }
    if (raw.state === "failed" && typeof raw.message === "string") {
      return { state: "failed", message: raw.message };
    }
    if (raw.state === "ready" && Array.isArray(raw.lines)) {
      return { state: "ready", lines: raw.lines.filter((l): l is string => typeof l === "string") };
    }
  } catch {
    // A file cut short by a crash says nothing.
  }
  return null;
}

/** Where the copy before a breaking migration goes, beside `data.db`. */
export function upgradeCopyPath(dir: string, migrationId: string): string {
  return join(dir, `data.db.before-${migrationId}`);
}

/**
 * Delete the copies earlier starts left, after a start that listens: the
 * upgrade they guarded has finished and served (MIGRATE-009). `keep` names the
 * copies this start made, which stay until the next one (MIGRATE-008).
 */
export function removeUpgradeCopies(dir: string, keep: readonly string[]): string[] {
  const removed: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("data.db.before-") || keep.includes(join(dir, name))) continue;
    rmSync(join(dir, name), { force: true });
    removed.push(name);
  }
  return removed;
}
