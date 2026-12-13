/**
 * `starkeep update --platform` after the pull: the services it restarts, the
 * bootstrap step, and when it redeploys the cloud data server and Drive.
 * The cloud runs, the bootstrap update and the services are stood in for.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  cloud: null as { platform: unknown; drive: boolean | null; apps: unknown[] } | null,
  /** The upgrades that the cloud keeps a backup from before, and each backup's time. */
  keptBackups: [] as { id: string; takenAt: string }[],
  /** What a member's request got each time the update said that the cloud is back. */
  answersInService: [] as number[],
  /** A cloud run that fails, by its name. */
  failures: {} as Record<string, Error>,
  /** Each read of the cloud's registry and records. */
  cloudReads: 0,
  /** Whether the first of two installs fails after its migrations, before its deploy. */
  failFirstInstall: false,
  /** Whether the first of two installs fails behind its deploy. */
  failFirstInstallLate: false,
  /** What happens elsewhere while a cloud run works, once, by the run's name. */
  meanwhile: {} as Record<string, () => Promise<void> | void>,
  /** Whether the cloud was held upgrading when each cloud run started. */
  heldAtRun: [] as boolean[],
  /** A repository that stands in for the platform checkout, or null for the real one. */
  repoRoot: null as string | null,
  /** The checkout each service runs older code than, by the service's id. */
  staleIn: {} as Record<string, string>,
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
    const meanwhile = state.meanwhile[run.name];
    delete state.meanwhile[run.name];
    await meanwhile?.();
    if (state.failures[run.name]) throw state.failures[run.name];
    if (run.name === "install-cloud-data-server") {
      // The install's migrations stamp a cloud from before the ledger, then
      // its deploy brings code that reads the flag.
      if (db.ledger === null) db.ledger = currentLedger([catalog.baseline]);
      if (run.input.stopBeforeBreaking && state.failFirstInstall) {
        throw new Error("pulumi up failed");
      }
      db.codeReadsFlag = true;
      db.codeCatalog = catalog.list;
      if (run.input.stopBeforeBreaking && state.failFirstInstallLate) {
        throw new Error("the cloud did not answer its check");
      }
      if (!run.input.stopBeforeBreaking) db.ledger = currentLedger(catalog.list);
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
  readCloudPlatform: async () => {
    state.cloudReads += 1;
    return state.cloud!.platform;
  },
  readCloudDrive: async () => {
    state.cloudReads += 1;
    const { fakeCloudDatabase: db } = await import("./fake-cloud-database");
    // The app registry answers under its new name only once the upgrades ran.
    if (catalog.list.some((m) => !db.ledger?.some((row) => row.id === m.id))) {
      throw new Error('relation "platform.app_registry" does not exist');
    }
    return state.cloud!.drive;
  },
}));
vi.mock("../src/commands/backup", async (original) => ({
  ...(await original<typeof import("../src/commands/backup")>()),
  backupBeforeUpgradeExists: async (_io: unknown, id: string, since: string) =>
    state.keptBackups.some((kept) => kept.id === id && kept.takenAt >= since),
}));
vi.mock("@starkeep/operator/service-control", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-control")>()),
  serviceStatus: async (id: string) => ({ running: state.running.has(id) }),
}));
vi.mock("@starkeep/operator/service-freshness", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-freshness")>()),
  staleInCheckout: (id: string, checkout: string) => state.staleIn[id] === checkout,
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
const { fakeCloudDatabase, currentLedger, memberAnswer } = await import("./fake-cloud-database");
const { createIo } = await import("../src/io");
const { CliError } = await import("../src/errors");

const RECORD = { commit: "abc", dirty: false, branch: "main", fingerprint: "f", deployedAt: "" };

function io(answers?: string[]) {
  let out = "";
  let err = "";
  const heard = (text: string) => {
    if (text.includes("The cloud is back in service.")) state.answersInService.push(memberAnswer());
    return text;
  };
  return {
    handle: createIo({
      json: false,
      cwd: dir,
      interactive: answers !== undefined,
      ...(answers ? { answers } : {}),
      stdout: (t) => void (out += heard(t)),
      stderr: (t) => void (err += heard(t)),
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
const deploys = () => state.runs.filter((r) => r.name.startsWith("install-"));

/** Whether the cloud was held at each deploy. */
const heldAtDeploys = () =>
  state.heldAtRun.filter((_, i) => state.runs[i]!.name.startsWith("install-"));

// Whatever a test is about, the update never calls a cloud back in service
// that refuses members' requests.
afterEach(() => {
  expect(state.answersInService.filter((status) => status !== 200)).toEqual([]);
});

beforeEach(() => {
  catalog.list = [catalog.baseline];
  fakeCloudDatabase.ledger = currentLedger(catalog.list);
  fakeCloudDatabase.codeCatalog = [catalog.baseline];
  state.answersInService = [];
  bootstrapStack.version = 2;
  bootstrapStack.reads = 0;
  state.cloudReads = 0;
  state.runs = [];
  state.heldAtRun = [];
  state.failFirstInstall = false;
  state.results = {
    "back-up-before-upgrade": {
      backupId: "arn:backup",
      finishedAt: "2026-12-11T12:00:00.000Z",
      expiresAt: "2027-01-10T12:00:00.000Z",
    },
  };
  state.keptBackups = [];
  state.failures = {};
  state.failFirstInstallLate = false;
  state.meanwhile = {};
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
  state.staleIn = {};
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

  it("passes on that the cloud is a disposable test stack, and otherwise never says so", async () => {
    const inputs = async (ephemeral?: boolean) => {
      state.runs = [];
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
        ...(ephemeral === undefined ? {} : { ephemeral }),
      });
      return deploys().map((run) => run.input);
    };
    expect(await inputs(true)).toEqual([expect.objectContaining({ ephemeral: true })]);
    expect(await inputs()).toEqual([expect.not.objectContaining({ ephemeral: expect.anything() })]);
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

describe("applyPlatform: services on older code (STA-392)", () => {
  const local = { local: true, cloud: false };
  const options = {
    scope: local,
    yes: true,
    force: false,
    pulled: false,
    bootstrap: true,
    held: null,
  };

  it("restarts the data server and Drive when one runs older code than the checkout, though nothing was pulled (LDS-170)", async () => {
    const { repoRoot } = await import("@starkeep/operator/repo-root");
    state.running = new Set(["local-data-server", "drive"]);
    state.staleIn = { "local-data-server": repoRoot() };
    const out = io();
    const outcome = await applyPlatform(out.handle, options);
    expect(out.out()).toContain("data-server runs older code than the checkout.");
    expect(state.stopped).toEqual(["drive", "local-data-server"]);
    expect(state.started).toEqual(["local-data-server", "drive"]);
    expect(outcome.restarted).toEqual(["local-data-server", "drive"]);
  });

  it("restarts nothing when the services run the checkout's code and nothing was pulled (LDS-171)", async () => {
    state.running = new Set(["local-data-server", "drive"]);
    const out = io();
    const outcome = await applyPlatform(out.handle, options);
    expect(out.out()).not.toContain("older code");
    expect(state.stopped).toEqual([]);
    expect(outcome.restarted).toEqual([]);
  });

  it("leaves a service that runs another checkout's older code to the pull and the marker", async () => {
    state.running = new Set(["local-data-server"]);
    state.staleIn = { "local-data-server": "/elsewhere/starkeep-core" };
    await applyPlatform(io().handle, options);
    expect(state.stopped).toEqual([]);
  });

  it("leaves the services alone under --cloud, though one runs older code", async () => {
    const { repoRoot } = await import("@starkeep/operator/repo-root");
    state.running = new Set(["local-data-server"]);
    state.staleIn = { "local-data-server": repoRoot() };
    await applyPlatform(io().handle, { ...options, scope: { local: false, cloud: true } });
    expect(state.stopped).toEqual([]);
  });
});

describe("applyPlatform: an app on an own address its code cannot serve (STA-392)", () => {
  const options = {
    scope: both,
    yes: false,
    force: false,
    pulled: false,
    bootstrap: true,
    held: null,
  };
  const unusable = [{ appId: "photos", version: "0.12.0", offline: false }];

  it("asks whether to move the app to the shared address, and moves it on yes (APP-LIFE-342)", async () => {
    state.results["install-cloud-data-server"] = { ownAddressUnusable: unusable };
    const out = io(["y"]);
    await applyPlatform(out.handle, options);
    expect(out.out() + out.err()).toContain("Move photos to the shared address? [y/N]");
    expect(state.runs.at(-1)).toEqual({
      name: "set-cloud-app-address",
      input: { appId: "photos", address: "shared" },
    });
  });

  it("leaves the app where it is when the operator presses Enter, or no terminal can answer (APP-LIFE-344)", async () => {
    state.results["install-cloud-data-server"] = { ownAddressUnusable: unusable };
    const enter = io([""]);
    await applyPlatform(enter.handle, options);
    expect(enter.out()).toContain("Not moved: photos.");
    await applyPlatform(io().handle, options);
    await applyPlatform(io(["y"]).handle, { ...options, yes: true });
    expect(state.runs.map((r) => r.name)).not.toContain("set-cloud-app-address");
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
    expect(heldAtDeploys().slice(0, 2)).toEqual([false, true]);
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
    expect(heldAtDeploys().slice(0, 2)).toEqual([false, true]);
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
    expect(heldAtDeploys()).toEqual([true]);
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

  describe("a first install that left the cloud on code which needs the upgrade", () => {
    const HELD = "The cloud stays upgrading. Run `starkeep update --platform` again.";
    const FINISHING = `The cloud is still upgrading from an earlier update. Finishing upgrade ${BREAKING.id}.`;
    beforeEach(() => {
      state.cloud = current;
      catalog.list = [...catalog.list, BREAKING];
      fakeCloudDatabase.ledger = null;
      fakeCloudDatabase.codeReadsFlag = false;
    });
    /** An update that stops behind its first install, before the cloud's flag. */
    async function stopBeforeTheFlag() {
      fakeCloudDatabase.setFails = true;
      await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow(
        `Connection terminated\n${HELD}`,
      );
      fakeCloudDatabase.setFails = false;
      expect(fakeCloudDatabase.maintenance).toBeNull();
      expect(memberAnswer()).toBe(503);
      state.runs = [];
      state.heldAtRun = [];
    }

    it("finishes in the next update without asking again (MIGRATE-033)", async () => {
      await stopBeforeTheFlag();
      const t = io();
      // No terminal and no --yes: a question would stop the run.
      await applyPlatform(t.handle, { ...upgrade, yes: false });
      const out = t.out() + t.err();
      expect(out).toContain(FINISHING);
      expect(state.runs.map((r) => r.name).slice(0, 3)).toEqual([
        "ensure-backups",
        "back-up-before-upgrade",
        "install-cloud-data-server",
      ]);
      expect(state.heldAtRun.slice(0, 3)).toEqual([true, true, true]);
      expect(out).toContain("The cloud is back in service.");
      expect(fakeCloudDatabase.maintenance).toBeNull();
    });

    it("says one sentence when an update elsewhere took the cloud first (CLOUD-SETUP-239)", async () => {
      state.meanwhile["install-cloud-data-server"] = () => {
        fakeCloudDatabase.maintenance = {
          upgradingSince: "2026-12-12T00:00:00Z",
          migrationId: BREAKING.id,
          build: "abc",
        };
      };
      await expect(applyPlatform(io().handle, upgrade)).rejects.toMatchObject({
        message:
          "Another update holds the cloud, so the cloud stays upgrading until that update ends.",
        exitCode: 1,
      });
      expect(fakeCloudDatabase.flagWrites).toEqual([]);
    });

    it("stays held when the next update cannot back it up either, and the update says so (MIGRATE-033)", async () => {
      await stopBeforeTheFlag();
      state.results["ensure-backups"] = { state: "not-set-up", line: "Backups: not set up." };
      state.failures["back-up-before-upgrade"] = new CliError("Backups: not set up.");
      await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow(HELD);
      expect(fakeCloudDatabase.maintenance?.migrationId).toBe(BREAKING.id);
    });

    it("says that the cloud stays upgrading when that install itself fails behind its deploy (MIGRATE-034)", async () => {
      state.failFirstInstallLate = true;
      await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow(
        `the cloud did not answer its check\n${HELD}`,
      );
    });

    it("says nothing of an upgrade when that install fails before its deploy, because the old code serves (MIGRATE-034)", async () => {
      state.failFirstInstall = true;
      const run = applyPlatform(io().handle, upgrade);
      await expect(run).rejects.toThrow(/^pulumi up failed$/);
      expect(memberAnswer()).toBe(200);
      state.failFirstInstall = false;
    });

    it("asks before the upgrade of a serving cloud whose health gives no answer", async () => {
      fakeCloudDatabase.ledger = currentLedger([catalog.baseline]);
      const t = io();
      await expect(applyPlatform(t.handle, { ...upgrade, yes: false })).rejects.toMatchObject({
        code: "NEEDS_INPUT",
      });
      expect(t.out() + t.err()).not.toContain(FINISHING);
      expect(fakeCloudDatabase.flagWrites).toEqual([]);
    });
  });

  describe("the connection that drops while the update takes a serving cloud out of service", () => {
    const HELD = "The cloud stays upgrading. Run `starkeep update --platform` again.";
    beforeEach(() => {
      state.cloud = current;
      catalog.list = [...catalog.list, BREAKING];
    });

    it("says that the cloud stays upgrading when the cloud is out of service, and the next update finishes (CLOUD-SETUP-270)", async () => {
      fakeCloudDatabase.setAnswerLost = true;
      await expect(applyPlatform(io().handle, upgrade)).rejects.toMatchObject({
        message: `Connection terminated\n${HELD}`,
        exitCode: 1,
      });
      expect(memberAnswer()).toBe(503);
      fakeCloudDatabase.setAnswerLost = false;
      const t = io();
      await applyPlatform(t.handle, { ...upgrade, yes: false });
      expect(t.out()).toContain("The cloud is back in service.");
      expect(memberAnswer()).toBe(200);
    });

    it("names the error alone when the cloud still serves (CLOUD-SETUP-270)", async () => {
      fakeCloudDatabase.setFails = true;
      await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow(/^Connection terminated$/);
      expect(memberAnswer()).toBe(200);
    });
  });

  describe("updates from two computers at once", () => {
    const OTHER =
      "Another update holds the cloud, so the cloud stays upgrading until that update ends.";
    beforeEach(() => {
      state.cloud = current;
      catalog.list = [...catalog.list, BREAKING];
    });
    /** A second computer's update, which takes the cloud over and stops at its redeploy. */
    async function secondUpdateStops() {
      const failures = state.failures;
      state.failures = { "install-cloud-data-server": new Error("The second computer slept.") };
      await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow("The second computer");
      state.failures = failures;
    }

    it("leaves the cloud held when its backup fails after the other update went on (CLOUD-SETUP-239)", async () => {
      state.meanwhile["back-up-before-upgrade"] = secondUpdateStops;
      state.failures["back-up-before-upgrade"] = new CliError("Backup failed: AccessDenied.");
      const t = io();
      await expect(applyPlatform(t.handle, upgrade)).rejects.toMatchObject({
        message: `Backup failed: AccessDenied. The upgrade did not start.\n${OTHER}`,
        exitCode: 1,
      });
      expect(t.out() + t.err()).not.toContain("The cloud is back in service.");
      expect(fakeCloudDatabase.maintenance?.migrationId).toBe(BREAKING.id);
      expect(fakeCloudDatabase.flagWrites).not.toContain("cleared");
    });

    it("leaves the cloud held at its end while the other update goes on (CLOUD-SETUP-239)", async () => {
      state.meanwhile["install-cloud-data-server"] = secondUpdateStops;
      const t = io();
      await expect(applyPlatform(t.handle, upgrade)).rejects.toMatchObject({
        message: OTHER,
        exitCode: 1,
      });
      expect(t.out() + t.err()).not.toContain("The cloud is back in service.");
      expect(fakeCloudDatabase.maintenance?.migrationId).toBe(BREAKING.id);
    });

    it("ends as usual when the other update finished the upgrade first (CLOUD-SETUP-239)", async () => {
      state.meanwhile["install-cloud-data-server"] = async () => {
        await applyPlatform(io().handle, upgrade);
        expect(fakeCloudDatabase.maintenance).toBeNull();
      };
      const t = io();
      await applyPlatform(t.handle, upgrade);
      expect(t.out() + t.err()).toContain("The cloud is back in service.");
      expect(fakeCloudDatabase.maintenance).toBeNull();
    });

    it("stops before any change when the other update took the cloud out of service first (CLOUD-SETUP-239)", async () => {
      state.meanwhile["ensure-backups"] = secondUpdateStops;
      await expect(applyPlatform(io().handle, upgrade)).rejects.toMatchObject({
        message: OTHER,
        exitCode: 1,
      });
      expect(state.runs.map((r) => r.name)).toEqual([
        "ensure-backups",
        "ensure-backups",
        "back-up-before-upgrade",
        "install-cloud-data-server",
      ]);
      expect(fakeCloudDatabase.maintenance?.migrationId).toBe(BREAKING.id);
    });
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

  describe("the backup before it", () => {
    const line = "Backup taken at";
    beforeEach(() => {
      state.cloud = current;
      catalog.list = [...catalog.list, BREAKING];
    });
    const names = () => state.runs.map((r) => r.name);
    const backup = () => state.runs.find((r) => r.name === "back-up-before-upgrade");

    it("runs while the cloud is held, before the upgrade, and says when it was taken (CLOUD-SETUP-250)", async () => {
      const t = io();
      await applyPlatform(t.handle, upgrade);
      expect(names()).toEqual([
        "ensure-backups",
        "back-up-before-upgrade",
        "install-cloud-data-server",
      ]);
      expect(state.heldAtRun).toEqual([false, true, true]);
      expect(backup()?.input).toEqual({ kind: "before-upgrade", upgradeId: BREAKING.id });
      const out = t.out() + t.err();
      expect(out).toContain(line);
      expect(out.indexOf(line)).toBeGreaterThan(out.indexOf("The cloud is upgrading."));
    });

    it("sets backups up first on a cloud that never had them (CLOUD-SETUP-231)", async () => {
      const setUpLine = "Backups: daily, kept 30 days. Change with `starkeep cloud backup set`.";
      state.results["ensure-backups"] = { created: true, state: "on", setUpLine };
      const t = io();
      expect((await applyPlatform(t.handle, upgrade)).backups).toBe("set up");
      expect(names().slice(0, 2)).toEqual(["ensure-backups", "back-up-before-upgrade"]);
      expect((t.out() + t.err()).split(setUpLine)).toHaveLength(2);
    });

    it("stops before holding the cloud when backups cannot be set up", async () => {
      state.results["ensure-backups"] = { state: "not-set-up", line: "Backups: not set up." };
      await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow(
        "Backups: not set up. The upgrade did not start.",
      );
      expect(fakeCloudDatabase.flagWrites).toEqual([]);
      expect(names()).toEqual(["ensure-backups"]);
    });

    it.each([
      [
        "a failed backup (CLOUD-SETUP-251)",
        // A run's failure names its log on a line of its own.
        new CliError(
          "Backup failed: AccessDenied.\nThe whole log: /runs/output.log",
          1,
          "BACKUP_FAILED",
          "/runs/output.log",
        ),
        "Backup failed: AccessDenied. The upgrade did not start.\nThe whole log: /runs/output.log",
      ],
      [
        "another backup that runs (CLOUD-SETUP-229)",
        new CliError("Another run holds the slot.", 1, "BUSY"),
        "Another backup is running. The upgrade did not start. Run the update again once it ends.",
      ],
    ])("returns the cloud to service after %s, and exits 1", async (_, failure, message) => {
      state.failures["back-up-before-upgrade"] = failure;
      const t = io();
      await expect(applyPlatform(t.handle, upgrade)).rejects.toMatchObject({
        message,
        exitCode: 1,
      });
      expect(t.out() + t.err()).toContain("The cloud is back in service.");
      expect(fakeCloudDatabase.flagWrites).toEqual([BREAKING.id, "cleared"]);
      expect(deploys()).toEqual([]);
    });

    it.each([
      [
        "a cloud from before the ledger",
        () => {
          fakeCloudDatabase.ledger = null;
          fakeCloudDatabase.codeReadsFlag = false;
        },
        1,
      ],
      [
        "a cloud whose code never reads the flag",
        () => {
          fakeCloudDatabase.codeReadsFlag = false;
        },
        1,
      ],
      [
        "a cloud that an earlier update gave this checkout's code and no more",
        () => {
          fakeCloudDatabase.codeCatalog = catalog.list;
        },
        0,
      ],
    ])(
      "keeps %s held when the backup fails, because its new code needs the upgrade (CLOUD-SETUP-233)",
      async (_, start, installs) => {
        start();
        state.failures["back-up-before-upgrade"] = new CliError("Another run.", 1, "BUSY");
        const t = io();
        await expect(applyPlatform(t.handle, upgrade)).rejects.toMatchObject({
          message:
            "Another backup is running. The upgrade did not start. Run the update again once it ends.\n" +
            "The cloud stays upgrading. Run `starkeep update --platform` again.",
          exitCode: 1,
        });
        expect(deploys()).toHaveLength(installs);
        expect(t.out() + t.err()).not.toContain("The cloud is back in service.");
        expect(fakeCloudDatabase.maintenance?.migrationId).toBe(BREAKING.id);
      },
    );

    it.each([
      ["Enter", "", true],
      ["y", "y", true],
      ["n", "n", false],
    ])(
      "asks when scheduled backups are off, and %s decides (CLOUD-SETUP-252)",
      async (_, answer, taken) => {
        state.results["ensure-backups"] = { created: false, state: "off", line: "Backups: off." };
        let out = "";
        const handle = createIo({
          json: false,
          cwd: dir,
          interactive: true,
          answers: ["y", answer],
          stdout: (x) => void (out += x),
          stderr: (x) => void (out += x),
        });
        await applyPlatform(handle, { ...upgrade, yes: false });
        expect(out).toContain("Backups are off. Back up first? [Y/n]");
        expect(backup() !== undefined).toBe(taken);
        expect(deploys()).toHaveLength(1);
      },
    );

    it("takes the backup without asking under --yes when scheduled backups are off (CLOUD-SETUP-252)", async () => {
      state.results["ensure-backups"] = { created: false, state: "off", line: "Backups: off." };
      await applyPlatform(io().handle, upgrade);
      expect(backup()).toBeDefined();
    });

    describe("when an earlier update stopped", () => {
      beforeEach(() => {
        fakeCloudDatabase.maintenance = {
          upgradingSince: "2026-12-09T00:00:00Z",
          migrationId: BREAKING.id,
          build: "abc",
        };
      });

      it("is taken when that update took none", async () => {
        await applyPlatform(io().handle, { ...upgrade, yes: false });
        expect(names()).toContain("back-up-before-upgrade");
      });

      it("is taken again when the kept one is from before the cloud was held", async () => {
        state.keptBackups = [{ id: BREAKING.id, takenAt: "2026-12-08T23:59:59Z" }];
        await applyPlatform(io().handle, { ...upgrade, yes: false });
        expect(names()).toContain("back-up-before-upgrade");
      });

      it("is not taken again", async () => {
        state.keptBackups = [{ id: BREAKING.id, takenAt: "2026-12-09T00:01:00Z" }];
        await applyPlatform(io().handle, { ...upgrade, yes: false });
        expect(names()).not.toContain("back-up-before-upgrade");
      });

      it("is not taken of a database that the upgrade already changed in part", async () => {
        fakeCloudDatabase.ledger = currentLedger(catalog.list).map((row) =>
          row.id === BREAKING.id ? { ...row, finishedAt: null } : row,
        );
        await applyPlatform(io().handle, { ...upgrade, yes: false });
        expect(names()).not.toContain("back-up-before-upgrade");
        expect(deploys()).toHaveLength(1);
      });

      it.each([
        ["on", "on since"],
        ["off", "still off"],
      ])("keeps the cloud held when it fails, with scheduled backups %s", async (setting) => {
        // That update may have pointed the apps at the new layout after a
        // declined backup, whatever the setting says now.
        state.results["ensure-backups"] = { created: false, state: setting, line: "Backups." };
        state.failures["back-up-before-upgrade"] = new CliError("Backup failed: AccessDenied.");
        await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow(
          "Backup failed: AccessDenied. The upgrade did not start.\n" +
            "The cloud stays upgrading. Run `starkeep update --platform` again.",
        );
        expect(fakeCloudDatabase.flagWrites).toEqual([]);
      });
    });

    describe("when it fails and the cloud cannot serve without the upgrade", () => {
      const QUESTION = "Continue without a backup? [y/N]";
      const HELD = "The cloud stays upgrading. Run `starkeep update --platform` again.";
      const OFFER =
        "At a terminal and without --yes, the update offers to continue without a backup.";
      const LOG = "The whole log: /runs/output.log";
      const refused = () =>
        new CliError(`Backup failed: AccessDenied.\n${LOG}`, 1, "BACKUP_FAILED");
      const beforeRelease1 = () => {
        fakeCloudDatabase.ledger = null;
        fakeCloudDatabase.codeReadsFlag = false;
      };
      const stoppedEarlier = () => {
        fakeCloudDatabase.maintenance = {
          upgradingSince: "2026-12-09T00:00:00Z",
          migrationId: BREAKING.id,
          build: "abc",
        };
      };
      /** A person at a terminal, who types `answers` in order. */
      function terminal(...answers: string[]) {
        let out = "";
        const hear = (text: string) => void (out += text);
        const handle = createIo({
          json: false,
          cwd: dir,
          interactive: true,
          answers,
          stdout: hear,
          stderr: hear,
        });
        return { handle, out: () => out };
      }
      beforeEach(() => {
        state.failures["back-up-before-upgrade"] = refused();
      });

      it.each([
        ["a cloud from before the ledger", beforeRelease1, ["y", "y"]],
        ["a cloud that an earlier update left held", stoppedEarlier, ["y"]],
      ])("finishes the upgrade of %s after a yes (CLOUD-SETUP-235)", async (_, start, answers) => {
        start();
        const t = terminal(...answers);
        await applyPlatform(t.handle, { ...upgrade, yes: false });
        expect(t.out()).toContain(`Backup failed: AccessDenied.\n${QUESTION} y\n${LOG}\n`);
        expect(deploys().at(-1)?.input).toMatchObject({ allowBreaking: true });
        expect(heldAtDeploys().at(-1)).toBe(true);
        expect(t.out()).toContain("The cloud is back in service.");
        expect(fakeCloudDatabase.maintenance).toBeNull();
      });

      it("offers the same when the cloud's backups cannot be set up either (CLOUD-SETUP-235)", async () => {
        stoppedEarlier();
        state.failures["ensure-backups"] = new CliError(`Backup vault: Throttled.\n${LOG}`);
        const t = terminal("y");
        // The backups' own step fails again at the end, after the cloud serves.
        await expect(applyPlatform(t.handle, { ...upgrade, yes: false })).rejects.toThrow(
          "Backup vault: Throttled.",
        );
        expect(t.out()).toContain(
          `Backup vault: Throttled.\nBackup failed: AccessDenied.\n${QUESTION}`,
        );
        expect(t.out()).toContain("The cloud is back in service.");
        expect(fakeCloudDatabase.maintenance).toBeNull();
      });

      it("stops before the backup while another operation holds the platform", async () => {
        stoppedEarlier();
        state.failures["ensure-backups"] = new CliError("Another operation runs.", 1, "BUSY");
        const t = terminal("y");
        await expect(applyPlatform(t.handle, { ...upgrade, yes: false })).rejects.toThrow(
          `Another operation runs.\n${HELD}`,
        );
        expect(names()).toEqual(["ensure-backups"]);
      });

      it.each([
        ["Enter", ""],
        ["n", "n"],
      ])("keeps the cloud held after %s (CLOUD-SETUP-233)", async (_, answer) => {
        stoppedEarlier();
        const t = terminal(answer);
        await expect(applyPlatform(t.handle, { ...upgrade, yes: false })).rejects.toMatchObject({
          message: `Backup failed: AccessDenied. The upgrade did not start.\n${HELD}\n${LOG}`,
          exitCode: 1,
        });
        expect(t.out()).toContain(QUESTION);
        expect(deploys()).toEqual([]);
        expect(fakeCloudDatabase.maintenance?.migrationId).toBe(BREAKING.id);
      });

      it("takes the backup in a later update after a no, and finishes (CLOUD-SETUP-237)", async () => {
        beforeRelease1();
        await expect(
          applyPlatform(terminal("y", "n").handle, { ...upgrade, yes: false }),
        ).rejects.toThrow(HELD);
        expect(fakeCloudDatabase.maintenance?.migrationId).toBe(BREAKING.id);

        state.failures = {};
        state.runs = [];
        const t = terminal();
        await applyPlatform(t.handle, { ...upgrade, yes: false });
        expect(names()).toEqual([
          "ensure-backups",
          "back-up-before-upgrade",
          "install-cloud-data-server",
        ]);
        expect(t.out()).toContain(line);
        expect(t.out()).not.toContain(QUESTION);
        expect(t.out()).toContain("The cloud is back in service.");
        expect(fakeCloudDatabase.maintenance).toBeNull();
      });

      it.each([
        ["with --yes at a terminal", true, true],
        ["with --yes and no terminal", false, true],
        ["without a terminal", false, false],
      ])(
        "never continues without it %s, and says what to do (CLOUD-SETUP-236)",
        async (_, atTerminal, yes) => {
          stoppedEarlier();
          const t = atTerminal ? terminal("y", "y") : io();
          await expect(applyPlatform(t.handle, { ...upgrade, yes })).rejects.toMatchObject({
            message: `Backup failed: AccessDenied. The upgrade did not start.\n${HELD}\n${OFFER}\n${LOG}`,
            exitCode: 1,
          });
          expect(t.out()).not.toContain(QUESTION);
          expect(deploys()).toEqual([]);
          expect(fakeCloudDatabase.maintenance?.migrationId).toBe(BREAKING.id);
        },
      );

      it("offers nothing while another backup runs, which a later update can follow (CLOUD-SETUP-233)", async () => {
        stoppedEarlier();
        state.failures["back-up-before-upgrade"] = new CliError("Another run.", 1, "BUSY");
        const t = terminal("y");
        await expect(applyPlatform(t.handle, { ...upgrade, yes: false })).rejects.toThrow(
          `Another backup is running. The upgrade did not start. Run the update again once it ends.\n${HELD}`,
        );
        expect(t.out()).not.toContain(QUESTION);
        expect(deploys()).toEqual([]);
      });

      it("offers nothing when the cloud returns to service (CLOUD-SETUP-251)", async () => {
        const t = terminal("y", "y");
        await expect(applyPlatform(t.handle, { ...upgrade, yes: false })).rejects.toThrow(
          "Backup failed: AccessDenied. The upgrade did not start.",
        );
        expect(t.out()).not.toContain(QUESTION);
        expect(t.out()).toContain("The cloud is back in service.");
        expect(deploys()).toEqual([]);
      });

      it("offers nothing when the return to service gets no answer, because the cloud may serve again (CLOUD-SETUP-235)", async () => {
        fakeCloudDatabase.clearAnswerLost = true;
        const t = terminal("y", "y");
        await expect(applyPlatform(t.handle, { ...upgrade, yes: false })).rejects.toMatchObject({
          message: `Backup failed: AccessDenied. The upgrade did not start.\n${HELD}\n${LOG}`,
          exitCode: 1,
        });
        expect(t.out()).not.toContain(QUESTION);
        expect(deploys()).toEqual([]);
      });
    });
  });

  describe("the move to the common data layout", () => {
    const MOVE = { id: "0002_common_data", kind: "breaking" };
    const KEPT =
      "Kept the originals under shared/. Once members' devices work, run `starkeep update --cleanup`.";
    const steps = () => state.runs.map((r) => r.name).filter((n) => !n.includes("back"));
    beforeEach(() => {
      state.cloud = current;
      catalog.list = [...catalog.list, MOVE];
      state.results["survey-old-layout"] = { files: 1204, bytes: 3_456_000_000, archivedKeys: [] };
    });

    it("says what it copies before its question, and a no changes nothing (CLOUD-SETUP-220)", async () => {
      let out = "";
      const handle = createIo({
        json: false,
        cwd: dir,
        interactive: true,
        answers: ["n"],
        stdout: (x) => void (out += x),
        stderr: (x) => void (out += x),
      });
      await expect(applyPlatform(handle, { ...upgrade, yes: false })).rejects.toThrow("declined");
      const says =
        "The upgrade copies 1,204 files (3.5 GB) from shared/ to common-data/ and keeps the originals. Devices stop syncing until they update.";
      expect(out).toContain(says);
      expect(out.indexOf(says)).toBeLessThan(out.indexOf("Continue? [y/N]"));
      expect(steps()).toEqual(["survey-old-layout"]);
      expect(fakeCloudDatabase.flagWrites).toEqual([]);
    });

    it("refuses archived files with their keys, before its question and any change (CLOUD-SETUP-221)", async () => {
      state.results["survey-old-layout"] = {
        files: 3,
        bytes: 10,
        archivedKeys: ["shared/u1/video/a", "shared/u1/video/b"],
      };
      await expect(applyPlatform(io().handle, upgrade)).rejects.toMatchObject({
        message:
          "2 files under shared/ are archived. Restore them, then run the update again.\n" +
          "  shared/u1/video/a\n  shared/u1/video/b",
        exitCode: 1,
      });
      expect(state.runs.map((r) => r.name)).toEqual(["survey-old-layout"]);
      expect(fakeCloudDatabase.flagWrites).toEqual([]);
    });

    it("copies the files and refreshes the roles in the window, copies once more after the deploy, and keeps the originals (CLOUD-SETUP-222)", async () => {
      const t = io();
      await applyPlatform(t.handle, upgrade);
      expect(steps()).toEqual([
        "survey-old-layout",
        "move-objects",
        "refresh-app-roles",
        "install-cloud-data-server",
        "move-objects",
      ]);
      expect(state.heldAtRun).toEqual([false, false, true, true, true, true, true]);
      expect(deploys()[0]!.input).toMatchObject({
        allowBreaking: true,
        objectsMoved: [MOVE.id],
      });
      expect(state.runs.filter((r) => r.name === "move-objects").map((r) => r.input)).toEqual([
        {},
        { catchUp: true },
      ]);
      const out = t.out() + t.err();
      expect(out.indexOf(KEPT)).toBeGreaterThan(out.indexOf("The cloud is back in service."));
    });

    it("finishes a move that stopped after the migration with the second copy alone", async () => {
      fakeCloudDatabase.ledger = currentLedger(catalog.list);
      fakeCloudDatabase.codeCatalog = catalog.list;
      fakeCloudDatabase.maintenance = {
        upgradingSince: "2026-12-11T00:00:00Z",
        migrationId: MOVE.id,
        build: "abc",
      };
      const t = io();
      await applyPlatform(t.handle, { ...upgrade, yes: false });
      expect(state.runs.filter((r) => r.name === "move-objects").map((r) => r.input)).toEqual([
        { catchUp: true },
      ]);
      expect(fakeCloudDatabase.flagWrites).toEqual(["cleared"]);
      expect(t.out() + t.err()).toContain(KEPT);
    });

    it("runs the install again after one that stopped behind its migration, because an earlier install of the same update may have recorded this code (CLOUD-SETUP-216, CLOUD-SETUP-228)", async () => {
      fakeCloudDatabase.ledger = currentLedger(catalog.list);
      fakeCloudDatabase.codeCatalog = catalog.list;
      fakeCloudDatabase.maintenance = {
        upgradingSince: "2026-12-11T00:00:00Z",
        migrationId: MOVE.id,
        build: "abc",
      };
      const t = io();
      await applyPlatform(t.handle, { ...upgrade, yes: false });
      expect(deploys()[0]?.input).toEqual({ allowBreaking: true, redeployLine: REDEPLOY });
      expect(heldAtDeploys()[0]).toBe(true);
      expect(fakeCloudDatabase.flagWrites).toEqual(["cleared"]);
    });

    it("keeps the cloud held when the copy stops, and the next update goes on (CLOUD-SETUP-216)", async () => {
      state.failures["move-objects"] = new CliError("S3 stopped answering.");
      await expect(applyPlatform(io().handle, upgrade)).rejects.toThrow("S3 stopped answering.");
      expect(fakeCloudDatabase.flagWrites).toEqual([MOVE.id]);
      expect(deploys()).toEqual([]);

      state.failures = {};
      state.keptBackups = [{ id: MOVE.id, takenAt: new Date().toISOString() }];
      state.runs = [];
      await applyPlatform(io().handle, { ...upgrade, yes: false });
      expect(state.runs.map((r) => r.name)).toEqual([
        "move-objects",
        "refresh-app-roles",
        "install-cloud-data-server",
        "move-objects",
        "ensure-backups",
      ]);
      expect(fakeCloudDatabase.flagWrites).toEqual([MOVE.id, "cleared"]);
    });

    it.each([
      ["the copy of the files", "move-objects", true],
      ["the refresh of the apps' roles", "refresh-app-roles", true],
      ["the redeploy", "install-cloud-data-server", true],
      ["the second copy", "move-objects", false],
    ])(
      "says that the cloud stays upgrading when %s stops (CLOUD-SETUP-238)",
      async (_, step, before) => {
        if (!before) {
          fakeCloudDatabase.ledger = currentLedger(catalog.list);
          fakeCloudDatabase.maintenance = {
            upgradingSince: "2026-12-11T00:00:00Z",
            migrationId: MOVE.id,
            build: "abc",
          };
        }
        const log = "The whole log: /runs/output.log";
        state.failures[step] = new CliError(
          `AWS stopped answering.\n${log}`,
          3,
          "NOT_SIGNED_IN",
          "/runs/output.log",
        );
        await expect(applyPlatform(io().handle, upgrade)).rejects.toMatchObject({
          message: `AWS stopped answering.\nThe cloud stays upgrading. Run \`starkeep update --platform\` again.\n${log}`,
          exitCode: 3,
          code: "NOT_SIGNED_IN",
          logPath: "/runs/output.log",
        });
        expect(fakeCloudDatabase.maintenance?.migrationId).toBe(MOVE.id);
      },
    );

    it("names every upgrade that changes stored data", async () => {
      catalog.list = [...catalog.list, { id: "0003_app_data", kind: "breaking" }];
      const t = io();
      await applyPlatform(t.handle, upgrade);
      expect(t.out() + t.err()).toContain(
        "Upgrades 0002_common_data and 0003_app_data change stored data. The cloud answers no requests while they run.",
      );
      expect(backupIds()).toEqual([MOVE.id]);
    });

    it("goes on with the second upgrade alone when the first one finished, without another backup (CLOUD-SETUP-216)", async () => {
      fakeCloudDatabase.ledger = currentLedger(catalog.list);
      fakeCloudDatabase.codeCatalog = catalog.list;
      fakeCloudDatabase.maintenance = {
        upgradingSince: "2026-12-11T00:00:00Z",
        migrationId: MOVE.id,
        build: "abc",
      };
      catalog.list = [...catalog.list, { id: "0003_app_data", kind: "breaking" }];
      const t = io();
      await applyPlatform(t.handle, { ...upgrade, yes: false });
      expect(t.out() + t.err()).toContain("Finishing upgrade 0003_app_data.");
      expect(backupIds()).toEqual([]);
      expect(deploys()[0]?.input).toEqual({ allowBreaking: true, redeployLine: REDEPLOY });
      // The files that arrived during the first upgrade still follow it.
      expect(state.runs.filter((r) => r.name === "move-objects").map((r) => r.input)).toEqual([
        { catchUp: true },
      ]);
      expect(fakeCloudDatabase.flagWrites).toEqual(["cleared"]);
    });

    it("changes nothing when the database cannot take an upgrade (MIGRATE-035)", async () => {
      const reason = "Upgrade 0003_app_data cannot run: two tables. Nothing was changed.";
      catalog.list = [...catalog.list, { id: "0003_app_data", kind: "breaking" }];
      fakeCloudDatabase.cannotRun = reason;
      const t = io();
      await expect(applyPlatform(t.handle, upgrade)).rejects.toMatchObject({
        message: reason,
        exitCode: 1,
      });
      expect(fakeCloudDatabase.checked).toEqual([[MOVE.id, "0003_app_data"]]);
      expect(state.runs).toEqual([]);
      expect(fakeCloudDatabase.flagWrites).toEqual([]);
      expect(t.out() + t.err()).not.toContain("change stored data");
    });
    const backupIds = () =>
      state.runs.filter((r) => r.name === "back-up-before-upgrade").map((r) => r.input.upgradeId);
  });
});
