/**
 * `starkeep update --platform` after the pull: the services it restarts, the
 * bootstrap step, and when it redeploys the cloud data server and Drive.
 * The cloud runs, the bootstrap update and the services are stood in for.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "cli-update-platform-"));
process.env.STARKEEP_DIR = dir;

const state = vi.hoisted(() => ({
  runs: [] as { name: string; input: Record<string, unknown> }[],
  /** Each cloud run's lock scope, by the run's name. */
  locks: {} as Record<string, string>,
  /** Each cloud operation's result data, by its name. */
  results: {} as Record<string, unknown>,
  /** The progress lines each cloud operation prints, by its name. */
  progress: {} as Record<string, string[]>,
  running: new Set<string>(),
  stopped: [] as string[],
  started: [] as string[],
  bootstrap: "no-changes" as string | Error,
  bootstrapApply: null as boolean | null,
  bootstrapRerunHint: undefined as boolean | undefined,
  bootstrapRecordOutputs: undefined as boolean | undefined,
  cloud: null as unknown,
  /** Each read of the cloud's registry and records. */
  cloudReads: 0,
  /** Whether the first of two installs fails after its migrations, before its deploy. */
  failFirstInstall: false,
  /** Whether the cloud was held upgrading when each cloud run started. */
  heldAtRun: [] as boolean[],
  /** A repository that stands in for the platform checkout, or null for the real one. */
  repoRoot: null as string | null,
}));

/** The checkout's cloud migrations, whatever this checkout holds; a test adds a breaking one. */
const catalog = vi.hoisted(() => {
  const baseline = { id: "0001_baseline", kind: "additive" };
  return { baseline, list: [baseline] as { id: string; kind: string }[] };
});
vi.mock("@starkeep/admin-installer/dsql-migrations/catalog", async (original) => ({
  ...(await original<typeof import("@starkeep/admin-installer/dsql-migrations/catalog")>()),
  get CLOUD_MIGRATION_CATALOG() {
    return catalog.list;
  },
}));

/** The version the bootstrap stack reports through Manager, and each read of it. */
const bootstrapStack = vi.hoisted(() => ({ version: 2, reads: 0 }));
vi.mock("@starkeep/operator/deployment-state", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/deployment-state")>()),
  readCloudBootstrapVersion: async () => {
    bootstrapStack.reads += 1;
    return bootstrapStack.version;
  },
}));

vi.mock("@starkeep/operator/repo-root", async (original) => {
  const real = await original<typeof import("@starkeep/operator/repo-root")>();
  return { ...real, repoRoot: () => state.repoRoot ?? real.repoRoot() };
});

vi.mock("../src/cloud", async (original) => ({
  ...(await original<typeof import("../src/cloud")>()),
  cloudInstalled: () => true,
  adminCredentialsOrSignIn: async () => ({ stsCredentials: {}, region: "us-east-2" }) as never,
  runCloud: async (
    io: { event(e: unknown): void },
    run: { name: string; input: Record<string, unknown>; lock: string },
  ) => {
    state.runs.push({ name: run.name, input: run.input });
    const { fakeCloudDatabase: db, currentLedger } = await import("./fake-cloud-database");
    state.heldAtRun.push(db.maintenance !== null);
    if (run.name === "install-cloud-data-server") {
      // The install's migrations stamp a cloud from before the ledger, then
      // its deploy brings code that reads the flag.
      if (db.ledger === null) db.ledger = currentLedger([catalog.baseline]);
      if (run.input.stopBeforeBreaking && state.failFirstInstall) {
        throw new Error("pulumi up failed");
      }
      db.codeReadsFlag = true;
    }
    state.locks[run.name] = run.lock;
    for (const message of state.progress[run.name] ?? []) io.event({ type: "progress", message });
    return state.results[run.name] ?? {};
  },
}));
vi.mock("../src/commands/cloud", async (original) => ({
  ...(await original<typeof import("../src/commands/cloud")>()),
  runBootstrapUpdate: async (
    _io: unknown,
    options: { apply: boolean; rerunHint?: boolean; recordOutputs?: boolean },
  ) => {
    state.bootstrapApply = options.apply;
    state.bootstrapRerunHint = options.rerunHint;
    state.bootstrapRecordOutputs = options.recordOutputs;
    if (state.bootstrap instanceof Error) throw state.bootstrap;
    return state.bootstrap;
  },
  readCloudState: async () => {
    state.cloudReads += 1;
    return state.cloud;
  },
}));
vi.mock("@starkeep/operator/service-control", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-control")>()),
  serviceStatus: async (id: string) => ({ running: state.running.has(id) }),
}));
vi.mock("@starkeep/operator/daemons", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/daemons")>()),
  stopById: async (id: string) => {
    state.stopped.push(id);
    return { stopped: true };
  },
}));
vi.mock("../src/commands/services", async (original) => ({
  ...(await original<typeof import("../src/commands/services")>()),
  startOne: async (_io: unknown, id: string) => {
    state.started.push(id);
    return true;
  },
}));

const { applyPlatform } = await import("../src/commands/platform");
const { fakeCloudDatabase, currentLedger } = await import("./fake-cloud-database");
const { createIo } = await import("../src/io");

const RECORD = { commit: "abc", dirty: false, branch: "main", fingerprint: "f", deployedAt: "" };

function io() {
  let out = "";
  let err = "";
  return {
    handle: createIo({
      json: false,
      cwd: dir,
      interactive: false,
      stdout: (t) => void (out += t),
      stderr: (t) => void (err += t),
    }),
    out: () => out,
    err: () => err,
  };
}

const both = { local: true, cloud: true };

/** The redeploy's line, which the install prints after the cloud database's line. */
const REDEPLOY = "Redeploying the cloud data server. This takes 10 to 20 minutes.";

/** The cloud serves again before Drive's redeploy and the rest of the update. */
function servesBeforeDrive(out: string): void {
  const serves = out.indexOf("The cloud is back in service.");
  expect(serves).toBeGreaterThan(-1);
  expect(serves).toBeLessThan(out.indexOf("Drive redeployed."));
}

/** The cloud runs that deploy something; every cloud update also ensures backups (STA-309). */
const deploys = () => state.runs.filter((r) => r.name !== "ensure-backups");

beforeEach(() => {
  catalog.list = [catalog.baseline];
  fakeCloudDatabase.ledger = currentLedger(catalog.list);
  bootstrapStack.version = 2;
  bootstrapStack.reads = 0;
  state.cloudReads = 0;
  state.runs = [];
  state.heldAtRun = [];
  state.failFirstInstall = false;
  state.results = {};
  state.locks = {};
  state.progress = {};
  state.running = new Set();
  state.stopped = [];
  state.started = [];
  state.bootstrap = "no-changes";
  state.bootstrapApply = null;
  state.bootstrapRerunHint = undefined;
  state.bootstrapRecordOutputs = undefined;
  state.repoRoot = null;
  state.cloud = {
    platform: { kind: "behind", record: RECORD, cloudLacks: [{ commit: "def", subject: "s" }] },
    drive: true,
    apps: [],
  };
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ stackPrefix: "sk", userPoolId: "us-east-2_abc", deploymentName: "Home" }),
  );
});

describe("applyPlatform", () => {
  it("restarts the data server and Drive that were running, once the checkout moved", async () => {
    state.running = new Set(["local-data-server", "drive"]);
    const outcome = await applyPlatform(io().handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: true,
      bootstrap: true,
      held: null,
    });
    expect(state.stopped).toEqual(["drive", "local-data-server"]);
    expect(state.started).toEqual(["local-data-server", "drive"]);
    expect(outcome.restarted).toEqual(["local-data-server", "drive"]);
  });

  it("restarts nothing when the checkout did not move", async () => {
    state.running = new Set(["local-data-server"]);
    await applyPlatform(io().handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    expect(state.stopped).toEqual([]);
  });

  it("redeploys a cloud data server behind the checkout, and leaves a current Drive alone", async () => {
    const outcome = await applyPlatform(io().handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    expect(deploys()).toEqual([
      { name: "install-cloud-data-server", input: { redeployLine: REDEPLOY } },
    ]);
    expect(outcome).toMatchObject({ cloudDataServer: "redeployed", drive: "up to date" });
  });

  it("redeploys neither when both run this checkout's code", async () => {
    state.cloud = { platform: { kind: "current", record: RECORD }, drive: true, apps: [] };
    const t = io();
    const outcome = await applyPlatform(t.handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    expect(deploys()).toEqual([]);
    expect(outcome).toMatchObject({ cloudDataServer: "up to date", drive: "up to date" });
    expect(t.out() + t.err()).toContain("Cloud data server: current, abc (main).");
  });

  it("redeploys Drive alone when only its manifest changed", async () => {
    state.cloud = { platform: { kind: "current", record: RECORD }, drive: false, apps: [] };
    const t = io();
    await applyPlatform(t.handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    expect(deploys().map((r) => r.name)).toEqual(["install-drive"]);
    expect(t.out() + t.err()).toContain("Redeploying Drive…");
    expect(t.out() + t.err()).not.toContain("Redeploying the cloud data server");
  });

  it("passes --force on as allowBackward", async () => {
    state.cloud = {
      platform: { kind: "ahead", record: RECORD, checkoutLacks: [{ commit: "x", subject: "s" }] },
      drive: true,
      apps: [],
    };
    await applyPlatform(io().handle, {
      scope: both,
      yes: true,
      force: true,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    expect(deploys()).toEqual([
      { name: "install-cloud-data-server", input: { allowBackward: true, redeployLine: REDEPLOY } },
    ]);
  });

  it("goes on without the bootstrap step when the terminal has no AWS credentials, and says how to run it", async () => {
    state.bootstrap = new Error(
      "This terminal has no working AWS credentials (no profile). Sign in to the AWS account with `aws sso login`.",
    );
    const t = io();
    await applyPlatform(t.handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: false,
      held: null,
    });
    expect(t.err()).toContain(
      "Skipped the bootstrap stack: This terminal has no working AWS credentials (no profile).\n" +
        "Sign in to the deployment's AWS account in this terminal, then run `starkeep update --platform --bootstrap`.",
    );
    expect(t.err()).not.toContain("bootstrap-update");
    expect(deploys().map((r) => r.name)).toEqual(["install-cloud-data-server"]);
  });

  it("stops before the cloud data server when --bootstrap meets a terminal without AWS credentials (CLOUD-SETUP-171)", async () => {
    state.bootstrap = new Error(
      "This terminal has no working AWS credentials (no profile). Sign in to the AWS account with `aws sso login`.",
    );
    await expect(
      applyPlatform(io().handle, {
        scope: both,
        yes: true,
        force: false,
        pulled: false,
        bootstrap: true,
        held: null,
      }),
    ).rejects.toMatchObject({
      message:
        "The bootstrap stack needs the account's AWS credentials: This terminal has no working AWS credentials (no profile).\n" +
        "Sign in to the deployment's AWS account in this terminal, then run the update again.",
      exitCode: 1,
    });
    expect(deploys()).toEqual([]);
  });

  it("stops before the cloud data server when the bootstrap update is declined", async () => {
    state.bootstrap = "declined";
    await expect(
      applyPlatform(io().handle, {
        scope: both,
        yes: false,
        force: false,
        pulled: false,
        bootstrap: true,
        held: null,
      }),
    ).rejects.toMatchObject({
      message:
        "The bootstrap update was declined, so the update stopped before the cloud data server.",
      exitCode: 1,
    });
    expect(deploys()).toEqual([]);
  });

  it("names a command that exists when the bootstrap update would replace a resource", async () => {
    const { ReplacementRefused } = await import("../src/commands/cloud");
    state.bootstrap = new ReplacementRefused(2);
    const failure = applyPlatform(io().handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    await expect(failure).rejects.toThrow(
      "Error: the change set removes or replaces 2 resource(s). Nothing was applied.\n" +
        "Review it with `starkeep cloud bootstrap-update`. If the change is intended, apply it with\n" +
        "`starkeep cloud bootstrap-update --apply --allow-replacement`, then run the update again.",
    );
    expect(deploys()).toEqual([]);
  });

  it("leaves the cloud alone under --local", async () => {
    await applyPlatform(io().handle, {
      scope: { local: true, cloud: false },
      yes: true,
      force: false,
      pulled: false,
      bootstrap: false,
      held: null,
    });
    expect(deploys()).toEqual([]);
    expect(state.bootstrapApply).toBeNull();
  });

  it("applies the bootstrap stack under --local --bootstrap, and leaves the rest of the cloud alone", async () => {
    await applyPlatform(io().handle, {
      scope: { local: true, cloud: false },
      yes: true,
      force: false,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    expect(state.bootstrapApply).toBe(true);
    expect(deploys()).toEqual([]);
  });

  it("says nothing of a preview when --bootstrap applies the change", async () => {
    const t = io();
    await applyPlatform(t.handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    expect(state.bootstrapApply).toBe(true);
    expect(t.out() + t.err()).not.toContain("preview only");
    // The sign-in after the apply needs a new output such as CognitoDomain
    // (CLOUD-SETUP-037).
    expect(state.bootstrapRecordOutputs).toBe(true);
  });

  it("refuses a cloud data server that runs commits this checkout lacks before announcing the redeploy", async () => {
    state.cloud = {
      platform: {
        kind: "ahead",
        record: RECORD,
        checkoutLacks: [{ commit: "1234567890ab", subject: "Feature work" }],
      },
      drive: true,
      apps: [],
    };
    const t = io();
    await expect(
      applyPlatform(t.handle, {
        scope: both,
        yes: true,
        force: false,
        pulled: false,
        bootstrap: true,
        held: null,
      }),
    ).rejects.toThrow(
      "The cloud data server runs 1 commit(s) that this checkout lacks:\n  12345678 Feature work\n" +
        "Deploying this checkout would remove them.",
    );
    expect(t.out() + t.err()).not.toContain("10 to 20 minutes");
    expect(deploys()).toEqual([]);
  });

  it("only previews the bootstrap change in an update of everything, and leaves the cloud redeploys for the owner (CLOUD-SETUP-170)", async () => {
    state.bootstrap = "previewed";
    const t = io();
    const outcome = await applyPlatform(t.handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: false,
      held: null,
    });
    expect(state.bootstrapApply).toBe(false);
    expect(outcome).toMatchObject({ bootstrap: "previewed", cloudDataServer: "skipped" });
    const output = t.out() + t.err();
    expect(output).toContain("Checking the bootstrap stack for changes (preview only)…");
    // The update names one command, and the preview names no --apply of its own.
    expect(state.bootstrapRerunHint).toBe(false);
    // The update reports what it left undone, once, as its failure.
    expect(output).not.toContain("were not applied");
    expect(output).not.toContain("bootstrap-update");
    expect(output).not.toContain("wait for it");
    expect(deploys()).toEqual([]);
  });

  it("goes on to the cloud in an update of everything when the bootstrap stack has no change", async () => {
    await applyPlatform(io().handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: false,
      held: null,
    });
    expect(state.bootstrapApply).toBe(false);
    expect(deploys().map((r) => r.name)).toEqual(["install-cloud-data-server"]);
  });

  it("after --to, leaves the bootstrap stack on its template, says so, and redeploys with the held commits (CLOUD-SETUP-168)", async () => {
    const t = io();
    const outcome = await applyPlatform(t.handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: true,
      bootstrap: false,
      held: ["n".repeat(40), "u".repeat(40)],
    });
    expect(state.bootstrapApply).toBeNull();
    expect(t.out() + t.err()).toContain(
      "The bootstrap stack keeps the template it runs. Add --bootstrap to return it to this commit's template too.",
    );
    expect(deploys()).toEqual([
      {
        name: "install-cloud-data-server",
        input: { heldCommits: ["n".repeat(40), "u".repeat(40)], redeployLine: REDEPLOY },
      },
    ]);
    expect(outcome.cloudDataServer).toBe("redeployed");
  });

  it("after --to, applies the bootstrap stack's update too under --bootstrap", async () => {
    await applyPlatform(io().handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: true,
      bootstrap: true,
      held: ["n".repeat(40)],
    });
    expect(state.bootstrapApply).toBe(true);
  });

  it("after --to, redeploys without --force over commits the branch held, and still refuses others (CLOUD-SETUP-168, CLOUD-SETUP-164)", async () => {
    // A repository of its own stands in for the checkout, so the test needs
    // no history from the checkout it runs in. HEAD is the commit before the
    // move, and the cloud runs it.
    const { execFileSync } = await import("node:child_process");
    const repo = mkdtempSync(join(tmpdir(), "cli-update-platform-repo-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    for (const n of [1, 2, 3, 4]) {
      writeFileSync(join(repo, "platform.txt"), `${n}\n`);
      git("add", "platform.txt");
      git("commit", "-q", "-m", `commit ${n}`);
    }
    state.repoRoot = repo;
    const head = git("rev-parse", "HEAD");
    const older = git("rev-parse", "HEAD~3");
    state.cloud = {
      platform: {
        kind: "ahead",
        record: { ...RECORD, commit: head },
        checkoutLacks: [{ commit: head, subject: git("log", "-1", "--format=%s", head) }],
      },
      drive: true,
      apps: [],
    };
    await applyPlatform(io().handle, {
      scope: both,
      yes: true,
      force: false,
      pulled: true,
      bootstrap: false,
      held: [head],
    });
    expect(deploys().map((r) => r.name)).toEqual(["install-cloud-data-server"]);

    state.runs = [];
    await expect(
      applyPlatform(io().handle, {
        scope: both,
        yes: true,
        force: false,
        pulled: true,
        bootstrap: false,
        held: [older],
      }),
    ).rejects.toThrow("The cloud data server runs 1 commit(s) that this checkout lacks:");
    expect(deploys()).toEqual([]);
  });

  it("restarts the services after a pull whose continued process stopped before the restart", async () => {
    const { markRestartPending } = await import("../src/commands/platform");
    markRestartPending();
    state.running = new Set(["local-data-server"]);
    const local = { local: true, cloud: false };
    await applyPlatform(io().handle, {
      scope: local,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    expect(state.started).toEqual(["local-data-server"]);
    state.started = [];
    await applyPlatform(io().handle, {
      scope: local,
      yes: true,
      force: false,
      pulled: false,
      bootstrap: true,
      held: null,
    });
    expect(state.started).toEqual([]);
  });
});

describe("update --bootstrap", () => {
  it("updates the bootstrap stack alone, and leaves the checkout and the cloud data server (CLOUD-SETUP-172)", async () => {
    const { main } = await import("../src/main");
    const { execFileSync } = await import("node:child_process");
    const { repoRoot } = await import("@starkeep/operator/repo-root");
    const head = () =>
      execFileSync("git", ["-C", repoRoot(), "rev-parse", "HEAD"], { encoding: "utf8" });
    const before = head();
    state.bootstrap = "applied";
    let out = "";
    const code = await main(["update", "--bootstrap", "--yes", "--json"], {
      cwd: dir,
      interactive: false,
      stdout: (t) => void (out += t),
      stderr: () => {},
    });
    expect(code).toBe(0);
    expect(state.bootstrapApply).toBe(true);
    expect(deploys()).toEqual([]);
    expect(state.stopped).toEqual([]);
    expect(out).not.toContain("Fetching");
    expect(head()).toBe(before);
  });
});

describe("applyPlatform: the database's backups (STA-309)", () => {
  const options = {
    scope: both,
    yes: true,
    force: false,
    pulled: false,
    bootstrap: true,
    held: null,
  };

  it("sets backups up after the cloud data server and Drive, and says so once (CLOUD-SETUP-241)", async () => {
    state.cloud = { platform: { kind: "current", record: RECORD }, drive: false, apps: [] };
    state.results["ensure-backups"] = {
      created: true,
      state: "on",
      line: "Backups: daily, kept 30 days.",
      setUpLine: "Backups: daily, kept 30 days. Change with `starkeep cloud backup set`.",
    };
    const first = io();
    const outcome = await applyPlatform(first.handle, options);
    expect(state.runs.map((r) => r.name)).toEqual(["install-drive", "ensure-backups"]);
    expect(outcome.backups).toBe("set up");
    expect(first.out() + first.err()).toContain(
      "Backups: daily, kept 30 days. Change with `starkeep cloud backup set`.",
    );

    state.results["ensure-backups"] = {
      created: false,
      state: "on",
      line: "Backups: daily, kept 30 days.",
    };
    const again = io();
    expect((await applyPlatform(again.handle, options)).backups).toBe("unchanged");
    expect(again.out() + again.err()).not.toContain("Backups");
  });

  it("says so once when the redeploy's install set backups up", async () => {
    state.results["install-cloud-data-server"] = {
      backups: {
        created: true,
        state: "on",
        line: "Backups: daily, kept 30 days.",
        setUpLine: "Backups: daily, kept 30 days. Change with `starkeep cloud backup set`.",
      },
    };
    state.results["ensure-backups"] = {
      created: false,
      state: "on",
      line: "Backups: daily, kept 30 days.",
    };
    const t = io();
    expect((await applyPlatform(t.handle, options)).backups).toBe("set up");
    expect(state.runs.map((r) => r.name)).toEqual(["install-cloud-data-server", "ensure-backups"]);
    expect(t.out() + t.err()).toContain("Change with `starkeep cloud backup set`.");
  });

  it("succeeds without the bootstrap's backup grants, and names the update that sets backups up (BACKUP-004)", async () => {
    state.cloud = { platform: { kind: "current", record: RECORD }, drive: true, apps: [] };
    state.results["ensure-backups"] = {
      created: false,
      state: "not-set-up",
      line: "Backups: not set up. Run `starkeep update --platform --bootstrap` to set them up.",
    };
    const t = io();
    expect((await applyPlatform(t.handle, { ...options, bootstrap: false })).backups).toBe(
      "not set up",
    );
    expect(t.out() + t.err()).toContain(
      "Backups: not set up. Run `starkeep update --platform --bootstrap` to set them up.",
    );
  });

  it("says once that backups are not set up when the redeploy's install already said so", async () => {
    const notSetUp =
      "Backups: not set up. Run `starkeep update --platform --bootstrap` to set them up.";
    const ensured = { created: false, state: "not-set-up", line: notSetUp };
    state.progress["install-cloud-data-server"] = [`Install complete.\n${notSetUp}`];
    state.results["install-cloud-data-server"] = { backups: ensured };
    state.results["ensure-backups"] = ensured;
    const t = io();
    expect((await applyPlatform(t.handle, { ...options, bootstrap: false })).backups).toBe(
      "not set up",
    );
    expect((t.out() + t.err()).split(notSetUp)).toHaveLength(2);
  });

  it("sets backups up under the platform lock, so a backup on demand in another terminal does not fail the update", async () => {
    await applyPlatform(io().handle, options);
    expect(state.locks["ensure-backups"]).toBe("platform");
    expect(state.locks["install-cloud-data-server"]).toBe("platform");
  });

  it("leaves backups alone on a local update", async () => {
    await applyPlatform(io().handle, { ...options, scope: { local: true, cloud: false } });
    expect(state.runs).toEqual([]);
  });
});

describe("the cloud database's upgrade (STA-295)", () => {
  const current = {
    platform: { kind: "current", record: RECORD },
    drive: true,
    apps: [],
  };
  const upgrade = {
    scope: both,
    yes: true,
    force: false,
    pulled: false,
    bootstrap: false,
    held: null,
    upgradeWaitMs: 0,
  };
  const BREAKING = { id: "0002_rename_shared_tables", kind: "breaking" };

  it("says the cloud database is current when it holds every upgrade, and redeploys nothing (CLOUD-SETUP-212)", async () => {
    state.cloud = current;
    const t = io();
    await applyPlatform(t.handle, upgrade);
    expect(t.out() + t.err()).toContain("Cloud database: current, 0001_baseline.");
    expect(deploys()).toEqual([]);
  });

  it("redeploys a cloud whose database lacks an upgrade, though its code matches the checkout (CLOUD-SETUP-228)", async () => {
    state.cloud = current;
    fakeCloudDatabase.ledger = null;
    await applyPlatform(io().handle, upgrade);
    expect(deploys()).toEqual([
      { name: "install-cloud-data-server", input: { redeployLine: REDEPLOY } },
    ]);
    expect(fakeCloudDatabase.flagWrites).toEqual([]);
  });

  it("runs an additive upgrade without a question and without holding the cloud (CLOUD-SETUP-211)", async () => {
    state.cloud = current;
    catalog.list = [...catalog.list, { id: "0002_add_table", kind: "additive" }];
    const t = io();
    // No terminal and no --yes: a question would stop the run.
    await applyPlatform(t.handle, { ...upgrade, yes: false });
    expect(deploys().map((r) => r.input.allowBreaking)).toEqual([undefined]);
    expect(fakeCloudDatabase.flagWrites).toEqual([]);
    expect(t.out() + t.err()).not.toContain("The cloud is upgrading.");
  });

  it("asks before an upgrade that changes stored data, holds the cloud through it, and serves again before Drive (CLOUD-SETUP-213, CLOUD-SETUP-214)", async () => {
    state.cloud = current;
    catalog.list = [...catalog.list, BREAKING];
    state.progress["install-drive"] = ["Drive redeployed."];
    state.cloud = { ...current, drive: false };
    const t = io();
    await applyPlatform(t.handle, upgrade);
    const out = t.out() + t.err();
    expect(out).toContain(
      `Upgrade ${BREAKING.id} changes stored data. The cloud answers no requests while it runs.`,
    );
    expect(out).toContain("The cloud is upgrading.");
    expect(deploys()[0]).toEqual({
      name: "install-cloud-data-server",
      input: { allowBreaking: true, redeployLine: REDEPLOY },
    });
    expect(fakeCloudDatabase.flagWrites).toEqual([BREAKING.id, "cleared"]);
    expect(out.indexOf("The cloud is back in service.")).toBeGreaterThan(-1);
    expect(out.indexOf("The cloud is back in service.")).toBeLessThan(
      out.indexOf("Drive redeployed."),
    );
  });

  it("asks at a terminal, and a no changes nothing and exits 1 (CLOUD-SETUP-215)", async () => {
    state.cloud = current;
    catalog.list = [...catalog.list, BREAKING];
    let err = "";
    const handle = createIo({
      json: false,
      cwd: dir,
      interactive: true,
      answers: ["n"],
      stdout: (x) => void (err += x),
      stderr: (x) => void (err += x),
    });
    const run = applyPlatform(handle, { ...upgrade, yes: false });
    await expect(run).rejects.toMatchObject({
      message: "The upgrade was declined. Nothing was changed.",
      exitCode: 1,
    });
    expect(err).toContain("Continue? [y/N]");
    expect(deploys()).toEqual([]);
    expect(fakeCloudDatabase.flagWrites).toEqual([]);
  });

  it("finishes an upgrade an earlier update left, without asking (CLOUD-SETUP-216)", async () => {
    state.cloud = { ...current, drive: false };
    state.progress["install-drive"] = ["Drive redeployed."];
    catalog.list = [...catalog.list, BREAKING];
    fakeCloudDatabase.maintenance = {
      upgradingSince: "2026-12-09T00:00:00Z",
      migrationId: BREAKING.id,
      build: "abc",
    };
    const t = io();
    await applyPlatform(t.handle, { ...upgrade, yes: false });
    const out = t.out() + t.err();
    expect(out).toContain(
      `The cloud is still upgrading from an earlier update. Finishing upgrade ${BREAKING.id}.`,
    );
    expect(deploys()[0]!.input.allowBreaking).toBe(true);
    expect(fakeCloudDatabase.flagWrites).toEqual(["cleared"]);
    servesBeforeDrive(out);
  });

  it("deploys a cloud from before the ledger first, then holds it through the upgrade that changes stored data (CLOUD-SETUP-228)", async () => {
    state.cloud = { ...current, drive: false };
    state.progress["install-drive"] = ["Drive redeployed."];
    catalog.list = [...catalog.list, BREAKING];
    fakeCloudDatabase.ledger = null;
    fakeCloudDatabase.codeReadsFlag = false;
    const t = io();
    await applyPlatform(t.handle, upgrade);
    expect(deploys().slice(0, 2)).toEqual([
      {
        name: "install-cloud-data-server",
        input: { stopBeforeBreaking: true, redeployLine: REDEPLOY },
      },
      {
        name: "install-cloud-data-server",
        // The redeploy line prints once, at the first install.
        input: { allowBreaking: true },
      },
    ]);
    // Held only for the second install, which runs the breaking upgrade.
    expect(state.heldAtRun.slice(0, 2)).toEqual([false, true]);
    expect(fakeCloudDatabase.flagWrites).toEqual([BREAKING.id, "cleared"]);
    servesBeforeDrive(t.out() + t.err());
  });

  it("deploys first again when an earlier first install stopped before its deploy, so the cloud is held (CLOUD-SETUP-230)", async () => {
    state.cloud = { ...current, drive: false };
    state.progress["install-drive"] = ["Drive redeployed."];
    catalog.list = [...catalog.list, BREAKING];
    fakeCloudDatabase.ledger = null;
    fakeCloudDatabase.codeReadsFlag = false;
    state.failFirstInstall = true;
    await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow("pulumi up failed");
    // The database holds a ledger now, and the cloud still runs the old code.
    expect(fakeCloudDatabase.ledger).not.toBeNull();
    expect(fakeCloudDatabase.flagWrites).toEqual([]);

    state.failFirstInstall = false;
    state.runs = [];
    state.heldAtRun = [];
    const t = io();
    await applyPlatform(t.handle, upgrade);
    expect(
      deploys()
        .slice(0, 2)
        .map((r) => r.input),
    ).toEqual([{ stopBeforeBreaking: true, redeployLine: REDEPLOY }, { allowBreaking: true }]);
    expect(state.heldAtRun.slice(0, 2)).toEqual([false, true]);
    expect(fakeCloudDatabase.flagWrites).toEqual([BREAKING.id, "cleared"]);
    servesBeforeDrive(t.out() + t.err());
  });

  it("runs a breaking upgrade in one install when the cloud's code already reads the flag (CLOUD-SETUP-213)", async () => {
    state.cloud = current;
    catalog.list = [...catalog.list, BREAKING];
    await applyPlatform(io().handle, upgrade);
    expect(deploys().map((r) => r.input)).toEqual([
      { allowBreaking: true, redeployLine: REDEPLOY },
    ]);
    expect(state.heldAtRun[0]).toBe(true);
  });

  it("keeps the cloud upgrading when it does not answer after the upgrade", async () => {
    state.cloud = current;
    catalog.list = [...catalog.list, BREAKING];
    fakeCloudDatabase.serves = false;
    await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow(
      "The cloud did not answer after the upgrade, so it stays upgrading. Run `starkeep update --platform` again.",
    );
    expect(fakeCloudDatabase.flagWrites).toEqual([BREAKING.id]);
  });

  it("stops before the cloud when the bootstrap stack is older than the checkout needs (CLOUD-SETUP-217)", async () => {
    state.cloud = current;
    fakeCloudDatabase.ledger = null;
    bootstrapStack.version = 0;
    await expect(applyPlatform(io().handle, upgrade)).rejects.toMatchObject({
      message:
        "The bootstrap stack is at version 0, and this checkout needs version 1. Run `starkeep update --platform --bootstrap`.",
      exitCode: 1,
    });
    expect(deploys()).toEqual([]);
    expect(fakeCloudDatabase.flagWrites).toEqual([]);
    expect(state.cloudReads).toBe(0);
  });

  it("goes on when another admin updated the stack, whatever this computer recorded (CLOUD-SETUP-232)", async () => {
    state.cloud = current;
    fakeCloudDatabase.ledger = [];
    bootstrapStack.version = 1;
    // config.json holds no version: this computer ran no bootstrap update.
    const t = io();
    await applyPlatform(t.handle, upgrade);
    expect(bootstrapStack.reads).toBe(1);
    expect(t.out() + t.err()).not.toContain("--bootstrap");
    expect(deploys()).toHaveLength(1);
  });
});
