import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CliFailure,
  CliStopped,
  CliTimeout,
  killDetachedRun,
  runCliProcess,
  stopLiveCliProcesses,
} from "./cli-process.js";

/** True while a process with this pid exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return !alive(pid);
}

/**
 * Each test that stops a process group finishes well inside this limit. The
 * hang lasts 30 seconds, so a group the harness fails to stop fails the test
 * here instead of passing once the hang ends by itself.
 */
const GROUP_TEST_LIMIT_MS = 10_000;

/**
 * A shell that starts a background grandchild, records its pid, prints a line
 * and then waits on it: a CLI whose child hangs. With `ignoreTerm`, the shell
 * and the grandchild ignore SIGTERM.
 */
function hangingShell(pidFile: string, options: { ignoreTerm?: boolean } = {}): [string, string[]] {
  const trap = options.ignoreTerm ? "trap '' TERM; " : "";
  return [
    "sh",
    ["-c", `${trap}sleep 30 & echo $! > "$1"; echo started the hang; wait`, "sh", pidFile],
  ];
}

async function pidFrom(pidFile: string): Promise<number> {
  const until = Date.now() + 5_000;
  while (!existsSync(pidFile) || readFileSync(pidFile, "utf-8").trim() === "") {
    if (Date.now() > until) throw new Error("the shell never wrote its grandchild's pid");
    await new Promise((r) => setTimeout(r, 20));
  }
  return Number(readFileSync(pidFile, "utf-8").trim());
}

/**
 * A dead process keeps its pid until its parent collects it. This parent
 * starts a run that leads its own process group, and collects the dead run
 * only when `collect` is called.
 */
async function runWithSlowParent(
  dir: string,
): Promise<{ runDir: string; pid: number; collect: () => void; stop: () => void }> {
  const runDir = join(dir, "slow-parent");
  mkdirSync(runDir);
  const parent = spawn(
    "perl",
    [
      "-e",
      `my $pid = fork(); if (!$pid) { setpgrp(0, 0); exec "sleep", "30"; }
       setpgrp($pid, $pid); open(my $f, ">", $ARGV[0]); print $f $pid; close($f);
       <STDIN>; waitpid($pid, 0);`,
      join(runDir, "pid"),
    ],
    { stdio: ["pipe", "ignore", "inherit"] },
  );
  const pid = await pidFrom(join(runDir, "pid"));
  return {
    runDir,
    pid,
    collect: () => parent.stdin.end(),
    stop: () => {
      parent.kill("SIGKILL");
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The run is gone.
      }
    },
  };
}

/** What a stop's message says when `ps` gave no listing and the kill may have missed processes. */
const MAY_STILL_RUN = /Processes that left the group, such as Pulumi's plugins, may still run/;

describe("runCliProcess", () => {
  let dir: string | undefined;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("resolves with what the command printed", async () => {
    const output = await runCliProcess("sh", ["-c", "echo out; echo err >&2"], {
      label: "echo",
      timeoutMs: 10_000,
      echo: false,
    });
    expect(output).toContain("out");
    expect(output).toContain("err");
  });

  it("hands over the output while the command still runs", async () => {
    dir = mkdtempSync(join(tmpdir(), "cli-process-"));
    const answer = join(dir, "answer");
    // The command waits for a file that only the output callback writes.
    const output = await runCliProcess(
      "sh",
      ["-c", 'echo ready; until [ -e "$1" ]; do sleep 0.05; done; echo answered', "sh", answer],
      {
        label: "wait for an answer",
        timeoutMs: 10_000,
        echo: false,
        onOutput: (text) => {
          if (text.includes("ready")) writeFileSync(answer, "");
        },
      },
    );
    expect(output).toContain("answered");
  });

  it("rejects a non-zero exit with the command's output", async () => {
    const run = runCliProcess("sh", ["-c", "echo refused; exit 3"], {
      label: "refuse",
      timeoutMs: 10_000,
      echo: false,
    });
    await expect(run).rejects.toBeInstanceOf(CliFailure);
    await expect(run).rejects.toMatchObject({ output: expect.stringContaining("refused") });
  });

  it(
    "stops the whole process group at its limit and shows the last output",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const pidFile = join(dir, "grandchild.pid");
      const [command, args] = hangingShell(pidFile);
      const run = runCliProcess(command, args, {
        label: "hang",
        timeoutMs: 1_000,
        killGraceMs: 500,
        echo: false,
      });
      const grandchild = await pidFrom(pidFile);
      const error = await run.then(
        () => undefined,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(CliTimeout);
      expect((error as CliTimeout).message).toContain("hang");
      expect((error as CliTimeout).message).toContain("started the hang");
      expect(await goneWithin(grandchild, 3_000), "the grandchild outlived the timeout").toBe(true);
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "stops every live process group at the journey's end",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const pidFile = join(dir, "grandchild.pid");
      const [command, args] = hangingShell(pidFile);
      const run = runCliProcess(command, args, {
        label: "left running",
        timeoutMs: 60_000,
        killGraceMs: 500,
        echo: false,
      });
      const grandchild = await pidFrom(pidFile);
      await stopLiveCliProcesses();
      await expect(run).rejects.toBeInstanceOf(CliFailure);
      expect(await goneWithin(grandchild, 3_000), "the grandchild outlived the journey").toBe(true);
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "goes on stopping a group whose signal macOS refuses with EPERM",
    async () => {
      // macOS refuses a signal to a group whose only member is an unreaped
      // zombie with EPERM rather than ESRCH. A leader that exits just before
      // the stop is such a group for a moment.
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const pidFile = join(dir, "grandchild.pid");
      const [command, args] = hangingShell(pidFile);
      const run = runCliProcess(command, args, {
        label: "refused",
        timeoutMs: 60_000,
        killGraceMs: 500,
        echo: false,
      });
      const grandchild = await pidFrom(pidFile);
      const kill = process.kill.bind(process);
      vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid < 0 && signal === "SIGTERM") {
          throw Object.assign(new Error("kill EPERM"), { code: "EPERM" });
        }
        return kill(pid, signal);
      });
      await stopLiveCliProcesses();
      await expect(run).rejects.toBeInstanceOf(CliFailure);
      expect(await goneWithin(grandchild, 3_000), "the grandchild outlived the stop").toBe(true);
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "kills a group that ignores SIGTERM once the grace period ends",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const pidFile = join(dir, "grandchild.pid");
      const [command, args] = hangingShell(pidFile, { ignoreTerm: true });
      const run = runCliProcess(command, args, {
        label: "deaf",
        timeoutMs: 500,
        killGraceMs: 500,
        echo: false,
      });
      const grandchild = await pidFrom(pidFile);
      await expect(run).rejects.toBeInstanceOf(CliTimeout);
      expect(await goneWithin(grandchild, 3_000), "the grandchild outlived SIGKILL").toBe(true);
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "puts only the last 40 lines of output in a timeout's message, and keeps all of it",
    async () => {
      const run = runCliProcess(
        "sh",
        ["-c", "i=1; while [ $i -le 100 ]; do echo line-$i; i=$((i+1)); done; exec sleep 30"],
        {
          label: "chatty",
          timeoutMs: 500,
          killGraceMs: 500,
          echo: false,
        },
      );
      const error = (await run.then(
        () => undefined,
        (err: unknown) => err,
      )) as CliTimeout;
      expect(error).toBeInstanceOf(CliTimeout);
      expect(error.message).toContain("line-61\n");
      expect(error.message).toContain("line-100");
      expect(error.message).not.toContain("line-60\n");
      expect(error.output).toContain("line-1\n");
    },
    GROUP_TEST_LIMIT_MS,
  );
  it(
    "kills a child that left the group for one of its own, as Pulumi's plugins do",
    async () => {
      // Pulumi starts each plugin as the leader of a new process group, so a
      // SIGKILL to the call's group misses them, and a killed `pulumi` leaves
      // them running. The shell stands in for a `pulumi` that ignores SIGTERM.
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const pidFile = join(dir, "plugin.pid");
      const run = runCliProcess(
        "sh",
        [
          "-c",
          `trap '' TERM; perl -e 'setpgrp(0, 0); $SIG{TERM} = "IGNORE"; sleep 30' & echo $! > "$1"; wait`,
          "sh",
          pidFile,
        ],
        { label: "plugin host", timeoutMs: 500, killGraceMs: 500, echo: false },
      );
      const plugin = await pidFrom(pidFile);
      await expect(run).rejects.toBeInstanceOf(CliTimeout);
      await expect(run).rejects.not.toThrow(MAY_STILL_RUN);
      expect(await goneWithin(plugin, 3_000), "the plugin outlived its host").toBe(true);
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "leaves a process outside the call's tree alone, even one that leads its own group",
    async () => {
      // A sibling of the call, as another worktree's run or the user's own
      // process would be: same parent, a group of its own, never a descendant.
      const sibling = spawn("sh", ["-c", "exec sleep 30"], { detached: true, stdio: "ignore" });
      try {
        const run = runCliProcess("sh", ["-c", "trap '' TERM; sleep 30 & wait"], {
          label: "deaf host",
          timeoutMs: 500,
          killGraceMs: 500,
          echo: false,
        });
        await expect(run).rejects.toBeInstanceOf(CliTimeout);
        expect(alive(sibling.pid!), "the harness killed a process it did not start").toBe(true);
      } finally {
        process.kill(-sibling.pid!, "SIGKILL");
      }
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "still kills the group when ps hangs, even through SIGTERM, and says what may still run",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const bin = join(dir, "bin");
      mkdirSync(bin);
      writeFileSync(
        join(bin, "ps"),
        `#!/bin/sh\nexec perl -e '$SIG{TERM} = "IGNORE"; sleep 60'\n`,
        { mode: 0o755 },
      );
      const childPath = process.env.PATH;
      vi.stubEnv("PATH", `${bin}:${childPath}`);
      const pidFile = join(dir, "grandchild.pid");
      const [command, args] = hangingShell(pidFile, { ignoreTerm: true });
      const run = runCliProcess(command, args, {
        label: "deaf",
        timeoutMs: 500,
        killGraceMs: 500,
        echo: false,
        env: { ...process.env, PATH: childPath },
      });
      const grandchild = await pidFrom(pidFile);
      await expect(run).rejects.toBeInstanceOf(CliTimeout);
      await expect(run).rejects.toThrow(MAY_STILL_RUN);
      expect(await goneWithin(grandchild, 3_000), "the grandchild outlived SIGKILL").toBe(true);
    },
    GROUP_TEST_LIMIT_MS + 10_000,
  );

  it(
    "still kills the group when ps is missing, and says what may still run",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const childPath = process.env.PATH;
      vi.stubEnv("PATH", join(dir, "nothing-here"));
      const pidFile = join(dir, "grandchild.pid");
      const [command, args] = hangingShell(pidFile, { ignoreTerm: true });
      const run = runCliProcess(command, args, {
        label: "deaf",
        timeoutMs: 500,
        killGraceMs: 500,
        echo: false,
        env: { ...process.env, PATH: childPath },
      });
      const grandchild = await pidFrom(pidFile);
      await expect(run).rejects.toBeInstanceOf(CliTimeout);
      await expect(run).rejects.toThrow(MAY_STILL_RUN);
      expect(await goneWithin(grandchild, 3_000), "the grandchild outlived SIGKILL").toBe(true);
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "names what a stop leaves behind, only when the harness stopped the call",
    async () => {
      const note = "The stack stays locked.";
      const stopped = runCliProcess("sh", ["-c", "exec sleep 30"], {
        label: "locked",
        timeoutMs: 300,
        killGraceMs: 500,
        echo: false,
        stoppedNote: note,
      });
      await expect(stopped).rejects.toThrow(new RegExp(`${note}$`));
      const failed = runCliProcess("sh", ["-c", "exit 3"], {
        label: "refused",
        timeoutMs: 10_000,
        echo: false,
        stoppedNote: note,
      });
      await expect(failed).rejects.toThrow(/^refused exited with code 3$/);
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "stops one call at a line of its output, and no other call",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const pidFile = join(dir, "grandchild.pid");
      const other = runCliProcess("sh", ["-c", "echo started the hang; sleep 2; echo finished"], {
        label: "other",
        timeoutMs: 10_000,
        echo: false,
      });
      const [command, args] = hangingShell(pidFile);
      const run = runCliProcess(command, args, {
        label: "interrupted",
        timeoutMs: 20_000,
        killGraceMs: 500,
        echo: false,
        stopAtLine: "started the hang",
      });
      await expect(run).rejects.toBeInstanceOf(CliStopped);
      await expect(run).rejects.toMatchObject({
        message: expect.stringContaining('interrupted reached "started the hang"'),
        output: expect.stringContaining("started the hang"),
      });
      expect(await goneWithin(await pidFrom(pidFile), 3_000)).toBe(true);
      expect(await other).toContain("finished");
    },
    GROUP_TEST_LIMIT_MS,
  );

  it("lets a call end by itself when its output never shows the line", async () => {
    const options = { label: "short", timeoutMs: 10_000, echo: false, stopAtLine: "never" };
    expect(await runCliProcess("sh", ["-c", "echo done"], options)).toContain("done");
  });

  it(
    "ends a detached run with everything it started, and leaves no exit code",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      vi.stubEnv("STARKEEP_DIR", dir);
      // Imported here, because the module reads the folder as it loads.
      const { runStatus, startRun } = await import("../../packages/operator/src/runs.js");
      const runDir = join(dir, "installs", "slot");
      expect(await killDetachedRun(runDir)).toBe(false);
      const pidFile = join(dir, "grandchild.pid");
      const [command, args] = hangingShell(pidFile, { ignoreTerm: true });
      startRun("slot", command, args, { cwd: dir, env: process.env });
      const grandchild = await pidFrom(pidFile);
      expect(runStatus("slot")).toMatchObject({ state: "running" });
      expect(await killDetachedRun(runDir)).toBe(true);
      expect(await goneWithin(grandchild, 3_000)).toBe(true);
      expect(runStatus("slot")).toMatchObject({ state: "ended", code: null });
      expect(await killDetachedRun(runDir)).toBe(false);
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "waits for the parent of a detached run to collect the dead run",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const run = await runWithSlowParent(dir);
      try {
        let resolved = false;
        const killed = killDetachedRun(run.runDir).finally(() => (resolved = true));
        await new Promise((r) => setTimeout(r, 500));
        expect(alive(run.pid), "the parent collected the run too early").toBe(true);
        expect(resolved, "the kill resolved while the run's pid still answered").toBe(false);
        run.collect();
        expect(await killed).toBe(true);
        expect(alive(run.pid)).toBe(false);
      } finally {
        run.stop();
      }
    },
    GROUP_TEST_LIMIT_MS,
  );

  it(
    "says so when nothing collects a dead detached run",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "cli-process-"));
      const run = await runWithSlowParent(dir);
      try {
        await expect(killDetachedRun(run.runDir, 300)).rejects.toThrow(
          /still exists 0\.3 s after SIGKILL.*until the process that started it collects it/,
        );
      } finally {
        run.stop();
      }
    },
    GROUP_TEST_LIMIT_MS,
  );

  it("keeps the exit code of a failed call", async () => {
    const run = runCliProcess("sh", ["-c", "exit 3"], {
      label: "three",
      timeoutMs: 10_000,
      echo: false,
    });
    await expect(run).rejects.toMatchObject({ exitCode: 3 });
  });
});
