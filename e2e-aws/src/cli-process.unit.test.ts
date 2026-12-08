import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CliFailure, CliTimeout, runCliProcess, stopLiveCliProcesses } from "./cli-process.js";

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
 * A shell that starts a background grandchild, records its pid, prints a line
 * and then waits on it: a CLI whose child hangs.
 */
function hangingShell(pidFile: string): [string, string[]] {
  return ["sh", ["-c", 'sleep 30 & echo $! > "$1"; echo started the hang; wait', "sh", pidFile]];
}

async function pidFrom(pidFile: string): Promise<number> {
  const until = Date.now() + 5_000;
  while (!existsSync(pidFile) || readFileSync(pidFile, "utf-8").trim() === "") {
    if (Date.now() > until) throw new Error("the shell never wrote its grandchild's pid");
    await new Promise((r) => setTimeout(r, 20));
  }
  return Number(readFileSync(pidFile, "utf-8").trim());
}

describe("runCliProcess", () => {
  let dir: string | undefined;
  afterEach(() => {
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

  it("rejects a non-zero exit with the command's output", async () => {
    const run = runCliProcess("sh", ["-c", "echo refused; exit 3"], {
      label: "refuse",
      timeoutMs: 10_000,
      echo: false,
    });
    await expect(run).rejects.toBeInstanceOf(CliFailure);
    await expect(run).rejects.toMatchObject({ output: expect.stringContaining("refused") });
  });

  it("stops the whole process group at its limit and shows the last output", async () => {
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
  });

  it("stops every live process group at the journey's end", async () => {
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
  });
});
