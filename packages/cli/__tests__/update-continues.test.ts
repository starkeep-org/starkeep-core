/**
 * `starkeep update --platform` when the checkout moved: the process that
 * pulled hands the rest to a new process, which prints its own progress and
 * its own result. The first process then adds nothing, so `--json` output
 * still ends with exactly one result.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";

process.env.STARKEEP_DIR = mkdtempSync(join(tmpdir(), "cli-update-continues-"));

const continued = vi.hoisted(() => ({
  code: 1,
  calls: 0,
  movedFrom: undefined as string | null | undefined,
  head: "a".repeat(40),
  applied: null as null | { held: string[] | null; pulled: boolean },
  changes: [] as string[],
}));

vi.mock("../src/git", async (original) => {
  return {
    ...(await original<typeof import("../src/git")>()),
    upstreamOf: () => "origin/main",
    trackedChanges: () => continued.changes,
    fetchUpstream: () => {},
    aheadBehind: () => ({ ahead: 0, behind: 1 }),
    headCommit: () => continued.head,
    pullFastForward: () => {
      continued.head = "b".repeat(40);
    },
    upstreamCommit: () => "u".repeat(40),
    resolveCommit: (_root: string, rev: string) => rev.padEnd(40, "0"),
    isAncestor: () => true,
    unpushedBetween: () => [],
    // The named commit's CLI reads the options under this scheme.
    fileAt: () => "export const UPDATE_SCHEME = 2;\n",
    resetKeep: (_root: string, commit: string) => {
      continued.head = commit;
    },
  };
});
vi.mock("../src/commands/platform", async (original) => ({
  ...(await original<typeof import("../src/commands/platform")>()),
  // The new process printed its own failure and result before it exited.
  continueAfterPull: (_io: unknown, _argv: string[], movedFrom: string | null) => {
    continued.calls++;
    continued.movedFrom = movedFrom;
    return continued.code;
  },
  applyPlatform: async (_io: unknown, options: { held: string[] | null; pulled: boolean }) => {
    continued.applied = options;
    return { restarted: [], bootstrap: "skipped", cloudDataServer: "skipped", drive: "skipped" };
  },
}));

let main: typeof import("../src/main").main;
beforeAll(async () => {
  ({ main } = await import("../src/main"));
});

async function run(argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd: process.cwd(),
    interactive: false,
    stdout: (t) => (out += t),
    stderr: (t) => (err += t),
  });
  return { code, out, err };
}

describe("an update that continues in a new process", () => {
  it("exits with the new process's code and prints no second result under --json", async () => {
    continued.code = 1;
    const { code, out } = await run(["update", "--platform", "--json"]);
    expect(continued.calls).toBe(1);
    expect(code).toBe(1);
    const results = out
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { type: string })
      .filter((e) => e.type === "result");
    expect(results).toEqual([]);
  });

  it("adds no message of its own to the new process's failure", async () => {
    continued.code = 3;
    const { code, err } = await run(["update", "--platform"]);
    expect(code).toBe(3);
    expect(err).not.toContain("The update stopped");
  });

  it("hands the commit before a --to move to the new process (CLOUD-SETUP-168)", async () => {
    continued.code = 0;
    continued.head = "a".repeat(40);
    const { code, out } = await run(["update", "--platform", "--to", "c1c1c1c1"]);
    expect(code).toBe(0);
    expect(out).toContain(`Moved `);
    expect(out).toContain(`: aaaaaaaa → c1c1c1c1.`);
    expect(continued.movedFrom).toBe("a".repeat(40));
    expect(continued.head).toBe("c1c1c1c1".padEnd(40, "0"));
  });

  it("counts that commit and the upstream as the checkout's own in the new process", async () => {
    process.env.STARKEEP_UPDATE_MOVED_FROM = "a".repeat(40);
    try {
      const { code } = await run([
        "update",
        "--platform",
        "--to",
        "c1c1c1c1",
        "--after-platform-pull",
      ]);
      expect(code).toBe(0);
      expect(continued.applied).toEqual(
        expect.objectContaining({ pulled: true, held: ["a".repeat(40), "u".repeat(40)] }),
      );
    } finally {
      delete process.env.STARKEEP_UPDATE_MOVED_FROM;
    }
  });

  it("passes no moved-from commit after a plain pull", async () => {
    continued.code = 0;
    continued.head = "a".repeat(40);
    await run(["update", "--platform"]);
    expect(continued.movedFrom).toBeNull();
  });

  it("refuses a checkout with uncommitted changes, and names the update of the apps alone (LDS-128)", async () => {
    continued.changes = [" M packages/cli/src/main.ts"];
    continued.calls = 0;
    continued.head = "a".repeat(40);
    try {
      const { code, err } = await run(["update", "--all"]);
      expect(code).toBe(1);
      expect(err).toContain(
        "has uncommitted changes to tracked files:\n   M packages/cli/src/main.ts",
      );
      expect(err).toContain("Commit or stash them, then run the update again.");
      expect(err).toContain("To update only the apps, run `starkeep update --apps`.");
      expect(continued.calls).toBe(0);
      expect(continued.head).toBe("a".repeat(40));
    } finally {
      continued.changes = [];
    }
  });

  it("keeps the place the person named in the update of the apps alone (LDS-128)", async () => {
    continued.changes = [" M packages/cli/src/main.ts"];
    try {
      const local = await run(["update", "--all", "--local"]);
      expect(local.code).toBe(1);
      expect(local.err).toContain("To update only the apps, run `starkeep update --apps --local`.");
      const cloud = await run(["update", "--platform", "dice", "--cloud"]);
      expect(cloud.code).toBe(1);
      expect(cloud.err).toContain("To update only the apps, run `starkeep update dice --cloud`.");
    } finally {
      continued.changes = [];
    }
  });
});
