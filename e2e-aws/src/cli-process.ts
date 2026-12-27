/**
 * Runs the harness's command-line children: the installer CLIs, the teardown
 * scripts, the update-bootstrap preview and the custom-domain suite's
 * `starkeep` commands.
 *
 * Each child leads its own process group, so the harness can stop everything
 * it started, grandchildren included (pnpm → tsx → node → Pulumi). Pulumi's
 * plugins lead groups of their own; a SIGKILL reaches them by ancestry. Each call
 * has a limit below its step's timeout: a hung call fails with its own output
 * instead of running into the step's timeout, and nothing it started outlives
 * the run (STA-324). The journey's `afterAll` calls
 * {@link stopLiveCliProcesses}; the process's exit and its termination signals
 * stop any group still running.
 */

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** A CLI run that exited non-zero, or did not finish, with what it printed. */
export class CliFailure extends Error {
  constructor(
    message: string,
    readonly output: string,
    /** The exit code, when the command exited on its own with one. */
    readonly exitCode?: number,
  ) {
    super(message);
  }
}

/** A CLI run that ran past its limit, so the harness stopped its process group. */
export class CliTimeout extends CliFailure {}

/** A CLI run that the harness stopped on purpose, at the line of `stopAtLine`. */
export class CliStopped extends CliFailure {}

export interface CliProcessOptions {
  /** Names the call in messages, for example the script and its arguments. */
  readonly label: string;
  /** How long the call may run before the harness stops its process group. */
  readonly timeoutMs: number;
  readonly cwd?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Stream the child's output to this process as it arrives. Default true. */
  readonly echo?: boolean;
  /** Gets each piece of output as it arrives, for a step that acts while the command runs. */
  readonly onOutput?: (text: string) => void;
  /**
   * Stop the call once its output holds this text, for a test of a command that
   * a person interrupts. The call then rejects with a {@link CliStopped}. An
   * operation that the command started as a detached run goes on
   * ({@link killDetachedRun}).
   */
  readonly stopAtLine?: string;
  /** How long a stopped group gets after SIGTERM before SIGKILL. Default 10 s. */
  readonly killGraceMs?: number;
  /** What a stop leaves behind and how to clear it, appended when the harness stopped the call. */
  readonly stoppedNote?: string;
}

const DEFAULT_KILL_GRACE_MS = 10_000;
/** How long the harness waits for `ps` to list the processes. */
const PS_TIMEOUT_MS = 5_000;
/** How many of the last output lines a timeout's message carries. */
const TAIL_LINES = 40;

interface LiveProcess {
  readonly child: ChildProcess;
  readonly closed: Promise<void>;
  readonly killGraceMs: number;
  stopping: boolean;
  /** Set when a SIGKILL went out without a `ps` listing, so processes that left the group may still run. */
  straysUnknown: boolean;
}

const live = new Set<LiveProcess>();

/**
 * Send a signal to a child's whole process group. A group already gone is
 * fine. So is EPERM: macOS answers it for a group whose only member is a
 * zombie the harness has not reaped yet, and the stop must go on to wait for
 * the pipes rather than throw from a timer or an exit handler.
 */
function signalGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ESRCH" && code !== "EPERM") throw err;
  }
}

/**
 * Processes that descend from the child's group but lead groups of their own.
 * Pulumi starts each plugin that way (pulumi-language-*, pulumi-resource-*),
 * and a SIGKILL to `pulumi` leaves its plugins running, so the harness kills
 * them by ancestry. A SIGTERM lets `pulumi` stop its plugins itself.
 * Read before the group dies, while the parent links still hold. Returns
 * `undefined` when `ps` is missing, fails or does not answer in time.
 */
function strayDescendants(
  child: ChildProcess,
): Array<{ pid: number; leader: boolean }> | undefined {
  if (child.pid === undefined) return [];
  // The limit keeps a hung `ps` from blocking the event loop.
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid=,pgid="], {
    encoding: "utf-8",
    timeout: PS_TIMEOUT_MS,
    killSignal: "SIGKILL",
  });
  if (ps.status !== 0) return undefined;
  const rows = ps.stdout
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter((row) => row.length === 3 && row.every(Number.isInteger)) as Array<
    [number, number, number]
  >;
  const group = child.pid;
  const tree = new Set(rows.filter(([, , pgid]) => pgid === group).map(([pid]) => pid));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [pid, ppid] of rows) {
      if (!tree.has(pid) && tree.has(ppid)) {
        tree.add(pid);
        grew = true;
      }
    }
  }
  return rows
    .filter(([pid, , pgid]) => tree.has(pid) && pgid !== group)
    .map(([pid, , pgid]) => ({ pid, leader: pid === pgid }));
}

/**
 * SIGKILL the child's group and every descendant that left it. Without a `ps`
 * listing, only the group gets the SIGKILL, and the result says so.
 */
function killTree(child: ChildProcess): { straysUnknown: boolean } {
  const strays = strayDescendants(child);
  signalGroup(child, "SIGKILL");
  for (const { pid, leader } of strays ?? []) {
    try {
      process.kill(leader ? -pid : pid, "SIGKILL");
    } catch {
      // Gone already, or no longer ours to signal.
    }
  }
  return { straysUnknown: strays === undefined };
}

/** Whether the child's pipes close within `ms`. */
async function closedWithin(entry: LiveProcess, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), ms);
  });
  try {
    return await Promise.race([entry.closed.then(() => true as const), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** SIGTERM to the group, SIGKILL after the grace period, then wait for the pipes to close. */
async function stopGroup(entry: LiveProcess): Promise<void> {
  entry.stopping = true;
  signalGroup(entry.child, "SIGTERM");
  if (await closedWithin(entry, entry.killGraceMs)) return;
  entry.straysUnknown = killTree(entry.child).straysUnknown;
  if (await closedWithin(entry, 2_000)) return;
  // A process that left the group still holds the pipes; stop reading them.
  entry.child.stdout?.destroy();
  entry.child.stderr?.destroy();
  await entry.closed;
}

/** Stop every process group the harness started that still runs. */
export async function stopLiveCliProcesses(): Promise<void> {
  await Promise.all([...live].map((entry) => stopGroup(entry)));
}

/**
 * End the detached run that keeps its files in `runDir`, as a computer that
 * loses power does: no cleanup runs, and no exit code is written. The run leads
 * a process group of its own (`packages/operator/src/runs.ts`). Resolves with
 * true once the group and the run's own process are gone, and with false when no
 * run was alive.
 */
export async function killDetachedRun(runDir: string, limitMs = 5_000): Promise<boolean> {
  if (!existsSync(join(runDir, "pid")) || existsSync(join(runDir, "exit"))) return false;
  const pid = Number(readFileSync(join(runDir, "pid"), "utf-8").trim());
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    // macOS answers EPERM for a group whose last member is a zombie, so any error means no live run.
    process.kill(-pid, "SIGKILL");
  } catch {
    return false;
  }
  const exists = (target: number) => {
    try {
      process.kill(target, 0);
      return true;
    } catch {
      return false;
    }
  };
  // The dead leader keeps its pid until its parent collects it, and `runStatus` asks for that pid.
  const until = Date.now() + limitMs;
  while (exists(-pid) || exists(pid)) {
    if (Date.now() >= until) {
      throw new Error(
        `The run in ${runDir} (pid ${pid}) still exists ${limitMs / 1000} s after SIGKILL. ` +
          "A dead run exists until the process that started it collects it.",
      );
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

let exitHooksInstalled = false;

/**
 * Stop the live groups when this process ends. `exit` handlers run only
 * synchronously, so they send SIGKILL, to strays outside the group too. A termination signal sends SIGTERM to
 * the groups, then takes its usual effect: the handler removes itself and
 * raises the signal again when no other listener handles it.
 */
function installExitHooks(): void {
  if (exitHooksInstalled) return;
  exitHooksInstalled = true;
  process.on("exit", () => {
    for (const entry of live) killTree(entry.child);
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const onSignal = () => {
      for (const entry of live) signalGroup(entry.child, "SIGTERM");
      process.off(signal, onSignal);
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
  }
}

function lastLines(output: string): string {
  return output.trimEnd().split("\n").slice(-TAIL_LINES).join("\n");
}

function describeLimit(ms: number): string {
  return ms >= 60_000 && ms % 60_000 === 0 ? `${ms / 60_000}-minute` : `${ms / 1000}-second`;
}

/**
 * Run one command in its own process group and resolve with everything it
 * printed. A non-zero exit rejects with a {@link CliFailure}, a call past its
 * limit with a {@link CliTimeout}, a call that reached `stopAtLine` with a
 * {@link CliStopped}, and a call that {@link stopLiveCliProcesses}
 * ended with a {@link CliFailure}; each carries the output.
 */
export function runCliProcess(
  command: string,
  args: string[],
  options: CliProcessOptions,
): Promise<string> {
  installExitHooks();
  const echo = options.echo ?? true;
  return new Promise<string>((resolveDone, rejectDone) => {
    const chunks: Buffer[] = [];
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      // Every call runs non-interactively; a prompt by mistake then meets EOF
      // at once instead of waiting on a terminal the group does not own.
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const closed = new Promise<void>((r) => child.once("close", () => r()));
    const entry: LiveProcess = {
      child,
      closed,
      killGraceMs: options.killGraceMs ?? DEFAULT_KILL_GRACE_MS,
      stopping: false,
      straysUnknown: false,
    };
    live.add(entry);
    const output = () => Buffer.concat(chunks).toString("utf-8");
    const afterStop = () =>
      (entry.straysUnknown
        ? "\n`ps` did not list the processes, so the harness killed only the call's process " +
          "group. Processes that left the group, such as Pulumi's plugins, may still run."
        : "") + (options.stoppedNote ? `\n${options.stoppedNote}` : "");

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void stopGroup(entry);
    }, options.timeoutMs);
    timer.unref();

    let reachedLine = false;
    const stopAtLine = () => {
      if (!options.stopAtLine || reachedLine || entry.stopping) return;
      if (!output().includes(options.stopAtLine)) return;
      reachedLine = true;
      void stopGroup(entry);
    };

    child.stdout!.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      stopAtLine();
      options.onOutput?.(chunk.toString("utf-8"));
      if (echo) process.stdout.write(chunk);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      stopAtLine();
      options.onOutput?.(chunk.toString("utf-8"));
      if (echo) process.stderr.write(chunk);
    });
    child.once("error", (err) => {
      clearTimeout(timer);
      live.delete(entry);
      rejectDone(err);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      live.delete(entry);
      const text = output();
      if (timedOut) {
        rejectDone(
          new CliTimeout(
            `${options.label} ran past its ${describeLimit(options.timeoutMs)} limit, so the ` +
              `harness stopped its process group. Last output:\n${lastLines(text)}${afterStop()}`,
            text,
          ),
        );
      } else if (reachedLine) {
        rejectDone(
          new CliStopped(
            `${options.label} reached "${options.stopAtLine}", so the harness stopped its process ` +
              `group.${afterStop()}`,
            text,
          ),
        );
      } else if (entry.stopping) {
        rejectDone(
          new CliFailure(
            `${options.label} was still running when the run ended, so the harness stopped its ` +
              `process group. Last output:\n${lastLines(text)}${afterStop()}`,
            text,
          ),
        );
      } else if (code === 0) {
        resolveDone(text);
      } else {
        const how = code === null ? `was ended by ${signal}` : `exited with code ${code}`;
        rejectDone(new CliFailure(`${options.label} ${how}`, text, code ?? undefined));
      }
    });
  });
}
