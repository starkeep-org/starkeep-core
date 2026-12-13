/**
 * Whether a local platform service runs older code than its checkout
 * (STA-392).
 *
 * A service runs older code when its process started before the checkout's
 * HEAD last moved. Git appends to the HEAD log at every pull, checkout,
 * reset, commit and rebase, and a pull that brings nothing writes nothing, so
 * the log's newest entry carries the moment of the last move. The judge reads
 * the process that holds the service's port, else its recorded pid, because a
 * data server that replaced itself after a settings change, or an orphan that
 * was adopted by its port, serves from a process the pid file may not name.
 *
 * Whenever a step cannot say, because the service does not run, `lsof` or
 * `ps` fails, or git has no HEAD log, the answer is "unknown", and callers
 * keep their earlier behaviour.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { DAEMON_COMMANDS, daemonPort } from "./commands";
import { isAlive, pidFile } from "./daemons";
import { findRepoRoot } from "./repo-root";

/** The services the judge knows: the two workspace daemons and admin-web. */
export type FreshnessServiceId = "local-data-server" | "drive" | "admin-web";

export type Freshness =
  | {
      state: "current" | "stale";
      /** The real path of the checkout the service runs from. */
      checkout: string;
    }
  | { state: "unknown" };

/** The system reads the judge makes; tests stand in for them. */
export interface FreshnessProbe {
  /** The pid that listens on `port`, or null. */
  portHolder(port: number): number | null;
  /** The pid recorded for `id` when it still lives, or null. */
  recordedPid(id: string): number | null;
  /** The process's start time in epoch milliseconds, or null. */
  startTime(pid: number): number | null;
  /** The process's working folder, or null. */
  cwd(pid: number): string | null;
  /** When the checkout's HEAD last moved, in epoch milliseconds, or null. */
  headMovedAt(checkout: string): number | null;
}

/** The port each service listens on, by the same variables the services read. */
export function freshnessPort(id: FreshnessServiceId): number {
  if (id === "admin-web") return daemonPort("STARKEEP_ADMIN_PORT", 3000);
  return DAEMON_COMMANDS[id].port ?? (id === "drive" ? 9830 : 9820);
}

function portHolder(port: number): number | null {
  // -sTCP:LISTEN: only the listener, not a lingering client socket.
  const result = spawnSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" });
  const pid = parseInt((result.stdout ?? "").trim().split("\n")[0] ?? "", 10);
  return isNaN(pid) ? null : pid;
}

function recordedPid(id: string): number | null {
  try {
    const pid = parseInt(readFileSync(pidFile(id), "utf8"), 10);
    return !isNaN(pid) && isAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

function startTime(pid: number): number | null {
  // LC_ALL=C keeps the English day and month names that Date parses.
  const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "C" },
  });
  const text = (result.stdout ?? "").trim();
  if (result.status !== 0 || !text) return null;
  const ms = Date.parse(text);
  return isNaN(ms) ? null : ms;
}

function cwd(pid: number): string | null {
  const result = spawnSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
    encoding: "utf8",
  });
  const line = (result.stdout ?? "").split("\n").find((l) => l.startsWith("n"));
  return line ? line.slice(1) : null;
}

function headMovedAt(checkout: string): number | null {
  // The newest entry's own time, not the log file's: `git gc` and
  // `git reflog expire` rewrite the file without moving HEAD.
  const result = spawnSync(
    "git",
    ["-C", checkout, "log", "-g", "-1", "--date=unix", "--format=%gd", "HEAD"],
    { encoding: "utf8" },
  );
  if (result.status !== 0) return null;
  const match = /@\{(\d+)\}/.exec(result.stdout);
  return match ? Number(match[1]) * 1000 : null;
}

export const systemProbe: FreshnessProbe = {
  portHolder,
  recordedPid,
  startTime,
  cwd,
  headMovedAt,
};

function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Whether `id` runs older code than the checkout it runs from. */
export function serviceFreshness(
  id: FreshnessServiceId,
  probe: FreshnessProbe = systemProbe,
): Freshness {
  const pid = probe.portHolder(freshnessPort(id)) ?? probe.recordedPid(id);
  if (pid === null) return { state: "unknown" };
  const folder = probe.cwd(pid);
  const checkout = folder === null ? null : findRepoRoot(realPath(folder));
  if (checkout === null) return { state: "unknown" };
  const started = probe.startTime(pid);
  const moved = probe.headMovedAt(checkout);
  if (started === null || moved === null) return { state: "unknown" };
  // `ps` reports whole seconds, so a start in the same second as the move
  // counts as current.
  const stale = Math.floor(started / 1000) < Math.floor(moved / 1000);
  return { state: stale ? "stale" : "current", checkout: realPath(checkout) };
}

/**
 * Whether `id` runs older code than `checkout`. False when the service runs
 * another checkout's code, or when the judge cannot say.
 */
export function staleInCheckout(
  id: FreshnessServiceId,
  checkout: string,
  probe: FreshnessProbe = systemProbe,
): boolean {
  const freshness = serviceFreshness(id, probe);
  return freshness.state === "stale" && freshness.checkout === realPath(checkout);
}
