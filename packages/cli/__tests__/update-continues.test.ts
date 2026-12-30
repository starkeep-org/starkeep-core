/**
 * `starkeep update --platform` when the checkout moved: the process that
 * pulled hands the rest to a new process, which prints its own progress and
 * its own result. The first process then adds nothing, so `--json` output
 * still ends with exactly one result.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { CLOUD_MIGRATION_CATALOG } from "@starkeep/admin-installer/dsql-migrations/catalog";

/** The migration files of a commit that knows every upgrade this checkout knows. */
const KNOWN_FILES = CLOUD_MIGRATION_CATALOG.map(({ id }) => `${id}.ts`);

const dataDir = mkdtempSync(join(tmpdir(), "cli-update-continues-"));
process.env.STARKEEP_DIR = dataDir;

const continued = vi.hoisted(() => ({
  code: 1,
  calls: 0,
  movedFrom: undefined as string | null | undefined,
  head: "a".repeat(40),
  applied: null as null | { held: string[] | null; pulled: boolean; applyCommand?: string },
  /** What the platform's bootstrap step reports. */
  bootstrap: "skipped",
  /** How often the update read the installed apps. */
  registryReads: 0,
  changes: [] as string[],
  /** How many upstream commits the checkout lacks before the pull. */
  behind: 1,
  /** The cloud migration files the named commit holds. */
  /** The migration files of the commit that a `--to` move names. */
  migrationFiles: [] as string[],
}));

vi.mock("../src/git", async (original) => {
  return {
    ...(await original<typeof import("../src/git")>()),
    upstreamOf: () => "origin/main",
    trackedChanges: () => continued.changes,
    fetchUpstream: () => {},
    aheadBehind: () => ({ ahead: 0, behind: continued.behind }),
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
    filesAt: () => continued.migrationFiles,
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
    return {
      restarted: [],
      bootstrap: continued.bootstrap,
      cloudDataServer: "skipped",
      drive: "skipped",
      backups: "skipped",
    };
  },
}));
// The cloud's database is stood in for, so its admin sign-in is too.
vi.mock("../src/cloud", async (original) => ({
  ...(await original<typeof import("../src/cloud")>()),
  adminSessionOpen: () => true,
}));
// An app update on this computer first starts a stopped data server. No data
// server runs here, so the start is stood in for.
vi.mock("../src/app-steps", async (original) => ({
  ...(await original<typeof import("../src/app-steps")>()),
  ensureDataServer: async () => {},
}));
vi.mock("@starkeep/operator/apps", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/apps")>()),
  readRegistry: async () => {
    continued.registryReads++;
    return [];
  },
}));

let main: typeof import("../src/main").main;
let fakeCloudDatabase: typeof import("./fake-cloud-database").fakeCloudDatabase;
beforeAll(async () => {
  ({ main } = await import("../src/main"));
  ({ fakeCloudDatabase } = await import("./fake-cloud-database"));
  continued.migrationFiles = KNOWN_FILES;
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

  describe("a bootstrap stack change left pending (CLOUD-SETUP-170)", () => {
    function setUp() {
      continued.behind = 0;
      continued.calls = 0;
      continued.applied = null;
      continued.registryReads = 0;
      continued.bootstrap = "previewed";
    }
    function tearDown() {
      continued.behind = 1;
      continued.bootstrap = "skipped";
    }

    const pending = (command: string) =>
      "The cloud data server and Drive updates were not applied. " +
      `Update the bootstrap first with \`${command}\`.`;

    it("holds back the apps, names the person's own update with --bootstrap, and exits 1", async () => {
      setUp();
      try {
        const { code, err } = await run(["update", "--all", "--yes"]);
        expect(code).toBe(1);
        expect(err).toContain(
          `${pending("starkeep update --all --bootstrap")}\nThe update leaves the apps alone until then.`,
        );
        expect(continued.registryReads).toBe(0);
      } finally {
        tearDown();
      }
    });

    it("exits 1 with the apps reported held under --json", async () => {
      setUp();
      try {
        const { code, out } = await run(["update", "--all", "--yes", "--json"]);
        expect(code).toBe(1);
        const results = out
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l) as { type: string })
          .filter((e) => e.type === "result");
        expect(results).toEqual([
          {
            type: "result",
            ok: false,
            data: expect.objectContaining({
              apps: "held",
              platform: expect.objectContaining({ bootstrap: "previewed" }),
            }),
            error: expect.objectContaining({
              code: "BOOTSTRAP_PENDING",
              message: expect.stringContaining(pending("starkeep update --all --bootstrap")),
            }),
          },
        ]);
        expect(continued.registryReads).toBe(0);
      } finally {
        tearDown();
      }
    });

    it("exits 1 from an update of the platform alone, and mentions no apps", async () => {
      setUp();
      try {
        const { code, err } = await run(["update", "--platform", "--yes"]);
        expect(code).toBe(1);
        expect(err).toContain(pending("starkeep update --platform --bootstrap"));
        expect(err).not.toContain("apps alone");
      } finally {
        tearDown();
      }
    });

    it("keeps the named apps and the place in the command it names", async () => {
      setUp();
      try {
        const { err } = await run(["update", "--platform", "dice", "--cloud", "--redeploy-apps"]);
        expect(err).toContain(
          pending("starkeep update dice --platform --cloud --redeploy-apps --bootstrap"),
        );
      } finally {
        tearDown();
      }
    });

    it("goes on to the apps when the bootstrap stack has no change", async () => {
      setUp();
      continued.bootstrap = "no-changes";
      try {
        const { code, err } = await run(["update", "--all", "--local"]);
        expect(code, err).toBe(0);
        expect(err).not.toContain("leaves the apps alone");
        expect(continued.registryReads).toBe(1);
      } finally {
        tearDown();
      }
    });
  });
});

describe("a --to move of the platform past the cloud database's upgrades (STA-295)", () => {
  const RENAME = "0900_rename_tables";
  const DEVICES_MISS_ROWS =
    "Devices with an older version get no changes to apps' own data until you update the cloud again. No data is lost.";
  const without0006 = <T>(of: readonly T[], id: (item: T) => string) =>
    of.filter((item) => !id(item).startsWith("0006_"));

  function withCloud(body: () => Promise<void>) {
    return async () => {
      writeFileSync(
        join(dataDir, "config.json"),
        JSON.stringify({ stackPrefix: "sk", auroraEndpoint: "db.example", userPoolId: "p" }),
      );
      fakeCloudDatabase.ledger = [
        ...(fakeCloudDatabase.ledger ?? []),
        {
          id: RENAME,
          kind: "breaking",
          startedAt: "2026-12-09T00:00:00Z",
          finishedAt: "2026-12-09T00:01:00Z",
          build: "abc",
        },
      ];
      continued.code = 0;
      continued.calls = 0;
      continued.head = "a".repeat(40);
      try {
        await body();
      } finally {
        rmSync(join(dataDir, "config.json"), { force: true });
        continued.migrationFiles = KNOWN_FILES;
      }
    };
  }

  it(
    "refuses a commit from before an upgrade that changed stored data, and moves nothing (CLOUD-SETUP-219)",
    withCloud(async () => {
      const { code, err } = await run(["update", "--platform", "--to", "c1c1c1c1"]);
      expect(code).toBe(1);
      expect(err).toContain(
        `The cloud database holds upgrade ${RENAME}, which c1c1c1c1 does not know. Pick a later commit.`,
      );
      expect(continued.head).toBe("a".repeat(40));
      expect(continued.calls).toBe(0);
    }),
  );

  it(
    "moves to a commit that knows every such upgrade",
    withCloud(async () => {
      continued.migrationFiles = [...continued.migrationFiles, `${RENAME}.ts`];
      // The cleanup's row, which names no file, holds nothing back.
      fakeCloudDatabase.ledger = [
        ...fakeCloudDatabase.ledger!,
        { ...fakeCloudDatabase.ledger!.at(-1)!, id: `cleanup/${RENAME}`, kind: "additive" },
      ];
      const { code } = await run(["update", "--platform", "--to", "c1c1c1c1"]);
      expect(code).toBe(0);
      expect(continued.head).toBe("c1c1c1c1".padEnd(40, "0"));
    }),
  );

  it.each([
    {
      name: "warns that older devices miss apps' changes after a move before upgrade 0006, and moves (CLOUD-SETUP-581)",
      cloudHas: true,
      commitHas: false,
      warned: true,
    },
    {
      name: "says nothing about older devices when the cloud lacks upgrade 0006",
      cloudHas: false,
      commitHas: false,
      warned: false,
    },
    {
      name: "says nothing about older devices when the commit knows upgrade 0006",
      cloudHas: true,
      commitHas: true,
      warned: false,
    },
  ])("$name", ({ cloudHas, commitHas, warned }) =>
    withCloud(async () => {
      const ledger = fakeCloudDatabase.ledger!.filter((row) => row.id !== RENAME);
      fakeCloudDatabase.ledger = cloudHas ? ledger : without0006(ledger, (row) => row.id);
      continued.migrationFiles = commitHas ? KNOWN_FILES : without0006(KNOWN_FILES, (f) => f);
      const { code, err } = await run(["update", "--platform", "--to", "c1c1c1c1"]);
      expect(code, err).toBe(0);
      expect(err.split(DEVICES_MISS_ROWS)).toHaveLength(warned ? 2 : 1);
      expect(continued.head).toBe("c1c1c1c1".padEnd(40, "0"));
      expect(continued.calls).toBe(1);
    })(),
  );
});
