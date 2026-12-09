/**
 * runCloud: a run of the same operation that another terminal holds is
 * followed, as admin-web follows it, and anything else refuses. With the lock
 * free, a run that was already going is followed, a busy slot refuses, and a
 * failed run names its log.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

process.env.STARKEEP_DIR = mkdtempSync(join(tmpdir(), "cli-cloud-run-"));

const world = vi.hoisted(() => ({
  slot: { state: "idle", owner: null as string | null },
  followed: 0,
  started: 0,
  /** Whether this process gets the lock. */
  lockFree: false,
  released: 0,
  /** What a started run does: return its outcome, or throw. */
  run: null as null | ((options: { owner: string }) => unknown),
}));

vi.mock("@starkeep/operator/locks", () => ({
  acquireLock: () =>
    world.lockFree
      ? { ok: true, release: () => world.released++ }
      : {
          ok: false,
          holder: { pid: 4242, command: "starkeep install probe --cloud", since: "now" },
        },
}));
vi.mock("@starkeep/operator/admin-session", async (original) => ({
  ...(await original<object>()),
  adminCredentials: async () => ({
    email: "admin@example.com",
    region: "us-west-2",
    stsCredentials: { accessKeyId: "AKIA", secretAccessKey: "s", sessionToken: "t" },
  }),
}));
vi.mock("@starkeep/operator/runs", () => ({
  runStatus: () => world.slot,
  runLogPath: () => "/logs/app.log",
}));
vi.mock("@starkeep/operator/operation-runs", async (original) => ({
  ...(await original<object>()),
  followOperation: async (_slot: string, _from: number, onEvent: (e: unknown) => void) => {
    world.followed++;
    onEvent({ type: "progress", message: "Deploying probe…" });
    return { result: { type: "result", ok: true, data: { url: "https://x/apps/probe" } }, code: 0 };
  },
  runOperationInSlot: async (options: { owner: string }) => {
    world.started++;
    if (!world.run) throw new Error("must not start a second run");
    return world.run(options);
  },
}));

const { runCloud } = await import("../src/cloud");
const { SlotBusyError, PLATFORM_RUN_OWNERS } = await import("@starkeep/operator/operation-runs");
const { backUpBeforeUpgrade } = await import("../src/commands/backup");
const { createIo } = await import("../src/io");

function io() {
  const lines: string[] = [];
  return {
    io: createIo({
      json: false,
      cwd: ".",
      stdout: (t) => lines.push(t),
      stderr: (t) => lines.push(t),
    }),
    lines,
  };
}

const RUN = {
  name: "install-cloud-app" as const,
  input: { appId: "probe" },
  owner: "probe (every surface)",
  lock: "app-probe",
  command: "starkeep install probe --cloud",
};

beforeEach(() => {
  world.followed = 0;
  world.started = 0;
  world.lockFree = false;
  world.released = 0;
  world.run = null;
});

describe("runCloud with the app's lock held elsewhere", () => {
  it("follows another terminal's run of the same operation to its end (APP-LIFE-266)", async () => {
    world.slot = { state: "running", owner: "probe (every surface)" };
    const { io: out, lines } = io();
    await expect(runCloud(out, RUN)).resolves.toEqual({ url: "https://x/apps/probe" });
    expect(world.followed).toBe(1);
    expect(world.started).toBe(0);
    expect(lines.join("")).toContain(
      "Following the probe (every surface) run that another command started (pid 4242: starkeep install probe --cloud).",
    );
    expect(lines.join("")).toContain("Deploying probe…");
  });

  it("refuses, naming the holder, when the slot runs something else or nothing yet", async () => {
    world.slot = { state: "idle", owner: null };
    await expect(runCloud(io().io, RUN)).rejects.toMatchObject({
      message:
        "Another operation holds app-probe (pid 4242: starkeep install probe --cloud). Try again once it ends.",
      exitCode: 1,
      code: "BUSY",
    });
    expect(world.followed).toBe(0);
  });
});

describe("runCloud with the lock free", () => {
  const failed = (code: string, message: string) => () => ({
    result: { type: "result", ok: false, error: { code, message } },
    logPath: "/logs/app.log",
    followed: false,
  });

  it("says it followed a run that was already going (APP-LIFE-248)", async () => {
    world.lockFree = true;
    world.run = () => ({
      result: { type: "result", ok: true, data: { url: "https://x/apps/probe" } },
      logPath: "/logs/app.log",
      followed: true,
    });
    const { io: out, lines } = io();
    await expect(runCloud(out, RUN)).resolves.toEqual({ url: "https://x/apps/probe" });
    expect(lines.join("")).toContain(
      "Followed a probe (every surface) run that was already going.",
    );
    expect(world.released).toBe(1);
  });

  it("refuses while another cloud operation runs, and names it (APP-LIFE-249)", async () => {
    world.lockFree = true;
    world.run = () => {
      throw new SlotBusyError("app", "notes (every surface)");
    };
    await expect(runCloud(io().io, RUN)).rejects.toMatchObject({
      message:
        "Another cloud operation is running (notes (every surface)). Wait for it to end, or follow it in admin-web.",
      exitCode: 1,
      code: "BUSY",
    });
    expect(world.released).toBe(1);
  });

  it("shows the refusal and the whole log, with status 1 (APP-LIFE-250)", async () => {
    world.lockFree = true;
    world.run = failed("AWS_ERROR", "AWS refused the stack update.");
    await expect(runCloud(io().io, RUN)).rejects.toMatchObject({
      message: "AWS refused the stack update.\nThe whole log: /logs/app.log",
      exitCode: 1,
      logPath: "/logs/app.log",
    });
  });

  it("says to sign in and run the command again when the sign-in expired (APP-LIFE-251)", async () => {
    world.lockFree = true;
    world.run = failed(
      "CREDENTIALS_EXPIRED",
      "AWS rejected the admin's sign-in as expired or invalid. Sign in again, then retry.",
    );
    await expect(runCloud(io().io, RUN)).rejects.toMatchObject({
      message:
        "AWS rejected the admin's sign-in as expired or invalid. Run `starkeep login --admin`, then run the command again.\nThe whole log: /logs/app.log",
    });
  });
});

// A cost report change carries input that another caller's run lacks, so it
// never follows that run, even one with the same owner (CLOUD-SETUP-209).
describe("runCloud for a run that must not follow another", () => {
  const CHANGE = {
    name: "install-cloud-data-server" as const,
    input: { costReport: "on" },
    owner: "cloud data server install",
    lock: "platform",
    command: "starkeep cloud cost report on",
    refuseRunning: true,
  };
  const BUSY =
    "Another cloud install is running (cloud data server install). Try again once it ends.";

  it("refuses another terminal's run of the same operation instead of following it", async () => {
    world.slot = { state: "running", owner: "cloud data server install" };
    await expect(runCloud(io().io, CHANGE)).rejects.toMatchObject({
      message: BUSY,
      exitCode: 1,
      code: "BUSY",
    });
    expect(world.followed).toBe(0);
    expect(world.started).toBe(0);
  });

  it("refuses a run that admin-web started after the command's own check", async () => {
    world.lockFree = true;
    world.slot = { state: "running", owner: "cloud data server install" };
    await expect(runCloud(io().io, CHANGE)).rejects.toMatchObject({
      message: BUSY,
      exitCode: 1,
      code: "BUSY",
    });
    expect(world.started).toBe(0);
    expect(world.released).toBe(1);
  });

  it("starts the run when no run holds the slot", async () => {
    world.lockFree = true;
    world.slot = { state: "none", owner: null };
    world.run = () => ({
      result: { type: "result", ok: true, data: { costReport: "on" } },
      logPath: "/logs/app.log",
      followed: false,
    });
    await expect(runCloud(io().io, CHANGE)).resolves.toEqual({ costReport: "on" });
    expect(world.started).toBe(1);
    expect(world.released).toBe(1);
  });
});

describe("a backup before an upgrade (STA-309, plan D5)", () => {
  // A run that an earlier update left going: its process died, and the
  // detached backup still runs. Its backup predates this update.
  const leftover = { state: "running", owner: PLATFORM_RUN_OWNERS.backUpBeforeUpgrade };
  const leftoverResult = {
    result: { type: "result", ok: true, data: { backupId: "arn:leftover" } },
    logPath: "/logs/backup-before-upgrade.log",
    followed: true,
  };

  it("never returns the backup of a run that an earlier update left going", async () => {
    world.lockFree = true;
    world.slot = leftover;
    // As runOperationInSlot does: follow the same owner, refuse any other.
    world.run = ({ owner }) => {
      if (owner === leftover.owner) return leftoverResult;
      throw new SlotBusyError("backup-before-upgrade", leftover.owner);
    };
    await expect(backUpBeforeUpgrade(io().io, "0007-prefix-move")).rejects.toMatchObject({
      message: expect.stringContaining("Another cloud operation is running"),
      exitCode: 1,
      code: "BUSY",
    });
  });

  it("never returns the backup of the same upgrade that an earlier update's process left going", async () => {
    // The earlier update, in another process, starts the run; then its process dies.
    world.lockFree = true;
    let earlier = "";
    world.run = ({ owner }) => {
      earlier = owner;
      return leftoverResult;
    };
    const pid = process.pid;
    Object.defineProperty(process, "pid", { value: pid + 1, configurable: true });
    try {
      await backUpBeforeUpgrade(io().io, "0007-prefix-move");
    } finally {
      Object.defineProperty(process, "pid", { value: pid, configurable: true });
    }
    // This update runs the same upgrade while the earlier run still goes.
    world.slot = { state: "running", owner: earlier };
    world.run = ({ owner }) => {
      if (owner === earlier) return leftoverResult;
      throw new SlotBusyError("backup-before-upgrade", earlier);
    };
    await expect(backUpBeforeUpgrade(io().io, "0007-prefix-move")).rejects.toMatchObject({
      message: expect.stringContaining("Another cloud operation is running"),
      exitCode: 1,
      code: "BUSY",
    });
  });

  it("never follows a backup before an upgrade that another process runs under the platform lock", async () => {
    world.slot = leftover;
    await expect(backUpBeforeUpgrade(io().io, "0007-prefix-move")).rejects.toThrow(
      "Another operation holds platform",
    );
    expect(world.followed).toBe(0);
  });
});
