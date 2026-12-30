/**
 * The order of a `starkeep update` with several parts (STA-629): what the
 * update needs is checked, and a stopped data server started, before the cloud
 * changes. The git repositories are real. The services, the AWS account and the
 * cloud are stood in for, and each records its step in one timeline.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parseManifestText } from "@starkeep/admin-installer/app-discovery";

// The real path, so paths the CLI prints after git resolves them match.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cli-update-checks-")));
const dataDir = join(scratch, "dot-starkeep");
mkdirSync(dataDir);
process.env.STARKEEP_DIR = dataDir;
// A port on which nothing listens, so no step reaches this computer's own server.
process.env.STARKEEP_PORT = "1";
process.env.STARKEEP_LOCAL_DATA_SERVER_URL = "http://127.0.0.1:1";

const NO_CREDENTIALS = "This terminal has no working AWS credentials (Token is expired). Sign in.";

const state = vi.hoisted(() => ({
  /** Every start, stop and change to the cloud, in order. */
  timeline: [] as string[],
  running: new Set<string>(),
  /** Whether the data server can start. */
  startable: true,
  /** The platform checkout. */
  platform: "",
  local: [] as Record<string, unknown>[],
  cloudApps: [] as Record<string, unknown>[] | Error,
  signedIn: true,
  /** Why the terminal's AWS credentials do not work, or null. */
  account: null as Error | null,
  bootstrap: "applied",
  /** The cloud run that fails, by its owner. */
  fail: null as string | null,
  /** The arguments that each continued process got. */
  continued: [] as string[][],
}));

vi.mock("@starkeep/operator/repo-root", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/repo-root")>()),
  repoRoot: () => state.platform,
}));
vi.mock("@starkeep/operator/local-apps", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/local-apps")>()),
  localDataServerUp: async () => state.running.has("local-data-server"),
}));
vi.mock("@starkeep/operator/apps", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/apps")>()),
  readRegistry: async () => (state.running.has("local-data-server") ? state.local : null),
}));
vi.mock("@starkeep/operator/services", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/services")>()),
  recordWanted: () => {},
}));
vi.mock("@starkeep/operator/service-freshness", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-freshness")>()),
  staleInCheckout: () => false,
}));
vi.mock("@starkeep/operator/service-control", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/service-control")>()),
  serviceStatus: async (id: string) => ({ running: state.running.has(id) }),
  startService: async (id: string) => {
    if (!state.startable) return { ok: false, status: 500, error: "exited during startup" };
    state.timeline.push(`start ${id}`);
    state.running.add(id);
    return { ok: true, pid: 1, port: 19820, logPath: "" };
  },
}));
vi.mock("@starkeep/operator/daemons", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/daemons")>()),
  liveDaemon: () => null,
  stopById: async (id: string) => {
    state.timeline.push(`stop ${id}`);
    state.running.delete(id);
    return { stopped: true };
  },
}));
vi.mock("@starkeep/operator/deployment-state", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/deployment-state")>()),
  readCloudBootstrapVersion: async () => 2,
}));
vi.mock("../src/cloud", async (original) => {
  const { CliError } = await import("../src/errors");
  return {
    ...(await original<typeof import("../src/cloud")>()),
    cloudInstalled: () => true,
    adminSessionOpen: () => state.signedIn,
    adminCredentialsOrSignIn: async () => {
      if (!state.signedIn) throw new CliError("Sign in first.", 3, "NOT_SIGNED_IN");
      return { stsCredentials: {}, region: "us-east-2" };
    },
    readCloudApps: async (_io: unknown, options: { signIn: boolean }) => {
      if (!state.signedIn) {
        if (options.signIn) throw new CliError("Sign in first.", 3, "NOT_SIGNED_IN");
        return null;
      }
      if (state.cloudApps instanceof Error && !options.signIn) throw state.cloudApps;
      return state.cloudApps instanceof Error ? [] : state.cloudApps;
    },
    runCloud: async (_io: unknown, run: { name: string; owner: string }) => {
      if (run.name === "ensure-backups") return {};
      if (state.fail === run.owner) throw new CliError("The cloud refused the deploy.");
      state.timeline.push(`cloud ${run.owner}`);
      return {};
    },
  };
});
vi.mock("../src/commands/cloud", async (original) => ({
  ...(await original<typeof import("../src/commands/cloud")>()),
  checkBootstrapAccount: async () => {
    if (state.account) throw state.account;
  },
  runBootstrapUpdate: async (_io: unknown, options: { apply: boolean }) => {
    if (state.account) throw state.account;
    if (!options.apply) return "no-changes";
    state.timeline.push("bootstrap");
    return state.bootstrap;
  },
  readCloudPlatform: async () => ({
    kind: "behind",
    record: { commit: "abc", dirty: false, branch: "main", fingerprint: "f", deployedAt: "" },
    cloudLacks: [{ commit: "def", subject: "s" }],
  }),
  readCloudDrive: async () => true,
}));
vi.mock("../src/commands/platform", async (original) => ({
  ...(await original<typeof import("../src/commands/platform")>()),
  // The second process installs and runs the new code. A test runs it by hand.
  continueAfterPull: (_io: unknown, argv: string[]) => {
    state.timeline.push("continue");
    state.continued.push(argv);
    return 0;
  },
}));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const manifest = (id: string, reads: string[] = ["image/png"]) => ({
  id,
  name: id,
  tier: "community",
  version: "1.0.0",
  protocolMinVersion: "1.1.0",
  targets: ["local", "cloud"],
  infraRequirements: {
    fileAccess: reads.map((type) => ({ types: [type], access: "read", rationale: "Shows it." })),
  },
});

/** The manifest as the registries hold it: validated, with its defaults. */
function validated(source: object): unknown {
  const parsed = parseManifestText(JSON.stringify(source));
  if (parsed.kind !== "valid") throw new Error(`the test's manifest is ${parsed.kind}`);
  return parsed.manifest;
}

interface Repo {
  clone: string;
  work: string;
  /** Commit a file upstream. */
  publish(name: string, text: string): void;
  head(): string;
}

/** A clone that tracks an upstream, which holds `files`. */
function repo(files: Record<string, string>): Repo {
  const dir = mkdtempSync(join(scratch, "repo-"));
  const upstream = join(dir, "upstream.git");
  const work = join(dir, "work");
  const clone = join(dir, "clone");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", upstream]);
  execFileSync("git", ["clone", "-q", upstream, work], { stdio: "ignore" });
  git(work, "checkout", "-q", "-B", "main");
  const commit = (changed: Record<string, string>) => {
    for (const [name, text] of Object.entries(changed)) writeFileSync(join(work, name), text);
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "next");
    git(work, "push", "-q", "origin", "main");
  };
  commit(files);
  execFileSync("git", ["clone", "-q", upstream, clone]);
  return {
    clone,
    work,
    publish: (name, text) => commit({ [name]: text }),
    head: () => git(clone, "rev-parse", "HEAD"),
  };
}

let main: typeof import("../src/main").main;
beforeAll(async () => {
  ({ main } = await import("../src/main"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function run(argv: string[], options: { answers?: string[] } = {}) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd: scratch,
    interactive: options.answers !== undefined,
    ...(options.answers ? { answers: options.answers } : {}),
    stdout: (t) => (out += t),
    stderr: (t) => (err += t),
  });
  return { code, out, err };
}

const MANIFEST = "starkeep.manifest.json";
/** The cloud run that redeploys the cloud data server. */
const PLATFORM_RUN = "cloud data server install";
/** The steps that change the cloud. */
const cloudSteps = () => state.timeline.filter((s) => s === "bootstrap" || s.startsWith("cloud "));

describe("an update of the platform and the apps", () => {
  let platform: Repo;
  let dice: Repo;
  let notes: Repo;
  const install = (id: string, r: Repo) => ({
    appId: id,
    status: "active",
    manifest: validated(manifest(id)),
    sourceDir: r.clone,
  });

  /** An app whose cloud install runs older code than its folder. */
  const cloudRow = (id: string, r: Repo) => ({
    appId: id,
    manifest: validated(manifest(id)),
    webApp: true,
    mobileApp: false,
    behind: true,
    codeBehind: true,
    folder: r.clone,
  });

  beforeEach(() => {
    platform = repo({ "platform.txt": "one" });
    dice = repo({ [MANIFEST]: JSON.stringify(manifest("dice")) });
    notes = repo({ [MANIFEST]: JSON.stringify(manifest("notes")) });
    Object.assign(state, {
      timeline: [],
      running: new Set(["local-data-server"]),
      startable: true,
      platform: platform.clone,
      local: [install("dice", dice), install("notes", notes)],
      cloudApps: [],
      signedIn: true,
      account: null,
      bootstrap: "applied",
      fail: null,
      continued: [],
    });
    rmSync(join(dataDir, "platform-restart-pending"), { force: true });
    writeFileSync(
      join(dataDir, "config.json"),
      JSON.stringify({ stackPrefix: "sk", userPoolId: "us-east-2_abc", deploymentName: "Home" }),
    );
  });

  describe("with a stopped data server", () => {
    beforeEach(() => state.running.clear());

    it("starts it before any change to the cloud, and leaves it running (LDS-1040)", async () => {
      const { code, out, err } = await run(["update", "--all", "--bootstrap", "--yes"]);
      expect(code, err).toBe(0);
      expect(state.timeline.slice(0, 2)).toEqual(["start local-data-server", "bootstrap"]);
      expect(state.timeline.filter((s) => s.startsWith("start"))).toHaveLength(1);
      expect(out).toContain("Started data-server on http://localhost:19820.");
      expect(out).toContain(
        "The data server keeps running after this update. To stop it, run `starkeep stop data-server`.",
      );
      expect(out).toContain("dice is up to date.");
      expect(state.running.has("local-data-server")).toBe(true);
    });

    it("starts it for an update of apps alone", async () => {
      const { code, err } = await run(["update", "dice", "--local"]);
      expect(code, err).toBe(0);
      expect(state.timeline).toEqual(["start local-data-server"]);
    });

    it("starts it before the bootstrap stack changes, without the platform", async () => {
      const { code, err } = await run(["update", "dice", "--bootstrap", "--yes"]);
      expect(code, err).toBe(0);
      expect(state.timeline).toEqual(["start local-data-server", "bootstrap"]);
    });

    it("stops before the cloud when it does not start, and names the log (LDS-1041)", async () => {
      state.startable = false;
      const { code, err } = await run(["update", "--all", "--bootstrap", "--yes"]);
      expect(code).toBe(1);
      expect(err).toContain("Could not start data-server: exited during startup");
      expect(err).toContain("The data server did not start, so the update stopped.");
      expect(err).toContain(join(dataDir, "pids", "local-data-server.log"));
      expect(cloudSteps()).toEqual([]);
    });

    it("starts it once after a pull, in the process that runs the new code (LDS-1042)", async () => {
      platform.publish("platform.txt", "two");
      expect((await run(["update", "--all", "--bootstrap", "--yes"])).code).toBe(0);
      expect(state.timeline).toEqual(["continue"]);
      const { code, err } = await run([...state.continued[0]!, "--after-platform-pull"]);
      expect(code, err).toBe(0);
      expect(state.timeline.slice(0, 3)).toEqual([
        "continue",
        "start local-data-server",
        "bootstrap",
      ]);
      expect(state.timeline.filter((s) => s.startsWith("start"))).toHaveLength(1);
    });

    it("leaves a folder that only the server knows to the process after the pull (LDS-1042)", async () => {
      platform.publish("platform.txt", "two");
      state.cloudApps = [{ ...cloudRow("dice", dice), folder: null }];
      const { code, err } = await run(["update", "--platform", "dice", "--yes"]);
      expect(code, err).toBe(0);
      expect(state.timeline).toEqual(["continue"]);
    });

    it("leaves it stopped when nothing needs it (LDS-1043)", async () => {
      for (const argv of [["--all", "--cloud"], ["--platform"], ["--platform", "--local"]]) {
        const { code, err } = await run(["update", ...argv, "--yes"]);
        expect(code, err).toBe(0);
      }
      expect(state.timeline.filter((s) => s.startsWith("start"))).toEqual([]);
      expect(state.running.size).toBe(0);
    });
  });

  it("restarts a running data server once after a pull, and starts no second one", async () => {
    const { code, err } = await run(["update", "--all", "--yes", "--after-platform-pull"]);
    expect(code, err).toBe(0);
    expect(state.timeline.slice(0, 2)).toEqual([
      "stop local-data-server",
      "start local-data-server",
    ]);
    expect(state.timeline.filter((s) => s.startsWith("start"))).toHaveLength(1);
  });

  describe("with an app that cannot update", () => {
    const uncommitted = () => writeFileSync(join(notes.clone, MANIFEST), "{}");
    const PLATFORM_ALONE = "To update only the platform, run `starkeep update --platform";

    it("stops before the cloud changes, and names the update of the platform alone (APP-LIFE-1044)", async () => {
      uncommitted();
      const dirty = await run(["update", "--all", "--bootstrap", "--yes"]);
      expect(dirty.code).toBe(1);
      expect(dirty.err).toContain(`${notes.clone} has uncommitted changes to tracked files:`);
      expect(dirty.err).toContain(`${PLATFORM_ALONE} --bootstrap\`.`);
      git(notes.clone, "checkout", "-q", ".");

      git(notes.clone, "commit", "-q", "--allow-empty", "-m", "mine");
      notes.publish("more.txt", "more");
      const diverged = await run(["update", "--platform", "notes", "--yes"]);
      expect(diverged.code).toBe(1);
      expect(diverged.err).toContain(`${notes.clone} has diverged from origin/main`);
      expect(diverged.err).toContain(`${PLATFORM_ALONE}\`.`);

      const unknown = await run(["update", "--platform", "ghost", "--yes"]);
      expect(unknown.code).toBe(1);
      expect(unknown.err).toContain("ghost is not installed here or in the cloud.");
      expect(unknown.err).toContain(`${PLATFORM_ALONE}\`.`);
      expect(state.timeline).toEqual([]);
    });

    it("stops before the platform's pull when the data server answers (APP-LIFE-1044)", async () => {
      platform.publish("platform.txt", "two");
      const before = platform.head();
      uncommitted();
      const { code, err } = await run(["update", "--all", "--yes"]);
      expect(code).toBe(1);
      expect(err).toContain(`${notes.clone} has uncommitted changes to tracked files:`);
      expect(platform.head()).toBe(before);
      expect(state.timeline).toEqual([]);
    });

    describe("and a move with --to beside --bootstrap", () => {
      let argv: string[];
      beforeEach(() => {
        argv = ["update", "dice", "--bootstrap", "--yes", "--to", dice.head().slice(0, 8)];
        git(dice.clone, "commit", "-q", "--allow-empty", "-m", "mine");
        dice.publish("more.txt", "more");
      });

      it("moves an app whose branch has diverged, which refuses only a pull", async () => {
        const { code, err } = await run([...argv, "--drop-unpushed"]);
        expect(code, err).toBe(0);
        expect(dice.head().slice(0, 8)).toBe(argv.at(-1));
        expect(state.timeline).toEqual(["bootstrap"]);
      });

      it("stops before the bootstrap stack changes when the move would drop commits", async () => {
        const { code, err } = await run(argv);
        expect(code).toBe(1);
        expect(err).toContain("Push them first, or pass --drop-unpushed to move anyway.");
        expect(err).toContain(
          "To update only the bootstrap stack, run `starkeep update --bootstrap`.",
        );
        expect(state.timeline).toEqual([]);
      });

      it("warns about a repository that it cannot fetch, and tries again after the bootstrap stack", async () => {
        git(dice.clone, "remote", "set-url", "origin", join(scratch, "gone.git"));
        const { code, err } = await run([...argv, "--drop-unpushed"]);
        expect(err).toContain(`git fetch failed in ${dice.clone}`);
        expect(err).toContain("The update tries again when it reaches the apps.");
        expect(state.timeline).toEqual(["bootstrap"]);
        expect(code).toBe(1);
      });
    });

    it("warns about a repository that it cannot fetch, and goes on (APP-LIFE-1049)", async () => {
      git(notes.clone, "remote", "set-url", "origin", join(scratch, "gone.git"));
      const { code, err } = await run(["update", "--all", "--yes"]);
      expect(err).toContain(`git fetch failed in ${notes.clone}`);
      expect(err).toContain("The update tries again when it reaches the apps.");
      expect(cloudSteps()).toEqual([`cloud ${PLATFORM_RUN}`]);
      expect(code).toBe(1);
    });

    it("goes on when the cloud's apps cannot be read yet", async () => {
      state.cloudApps = new Error('relation "platform.app_registry" does not exist');
      const { code, err } = await run(["update", "--all", "--yes"]);
      expect(code, err).toBe(0);
      expect(cloudSteps()).toEqual([`cloud ${PLATFORM_RUN}`]);
    });
  });

  describe("from a script without a terminal", () => {
    const asksMore = () =>
      dice.publish(MANIFEST, JSON.stringify(manifest("dice", ["image/png", "video/mp4"])));

    it("stops with status 3 before the cloud changes when an app asks for different access (CLI-1045)", async () => {
      asksMore();
      const { code, err } = await run(["update", "--all"]);
      expect(code).toBe(3);
      expect(err).toContain("dice asks for different access.");
      expect(err).toContain("Pass --yes to approve.");
      expect(state.timeline).toEqual([]);
    });

    it("stops with status 3 before the cloud changes when a move to the shared address asks", async () => {
      const base = manifest("notes");
      const offline = {
        ...base,
        protocolMinVersion: "1.2.0",
        infraRequirements: {
          ...base.infraRequirements,
          appSpecificSyncable: {
            tables: [{ name: "pages", columns: [{ name: "id", type: "text", primaryKey: true }] }],
          },
          offline: { replica: true },
        },
      };
      notes = repo({ [MANIFEST]: JSON.stringify(offline) });
      const installed = validated(offline);
      state.local = [{ ...install("notes", notes), manifest: installed }];
      state.cloudApps = [{ ...cloudRow("notes", notes), manifest: installed, ownAddress: true }];
      const { code, err } = await run(["update", "--platform", "notes", "--shared-address"]);
      expect(code).toBe(3);
      expect(err).toContain("Move notes to the shared address? No terminal is attached to answer.");
      expect(state.timeline).toEqual([]);
    });

    it("leaves the access question to the new code when a pull comes first", async () => {
      asksMore();
      platform.publish("platform.txt", "two");
      expect((await run(["update", "--all"])).code).toBe(0);
      expect(state.timeline).toEqual(["continue"]);
      const { code } = await run([...state.continued[0]!, "--after-platform-pull"]);
      expect(code).toBe(3);
      expect(cloudSteps()).toEqual([]);
    });

    it("asks a person at a terminal only after the platform's update", async () => {
      asksMore();
      const { code, err } = await run(["update", "--all"], { answers: ["n"] });
      expect(code, err).toBe(0);
      expect(err).toContain("Approve dice's new access and update?");
      expect(cloudSteps()).toEqual([`cloud ${PLATFORM_RUN}`]);
    });

    it("stops with status 3 before the pull without an admin sign-in (CLOUD-SETUP-1047)", async () => {
      state.signedIn = false;
      platform.publish("platform.txt", "two");
      const before = platform.head();
      const { code, err } = await run(["update", "--all", "--bootstrap", "--yes"]);
      expect(code).toBe(3);
      expect(err).toContain("starkeep login --admin");
      expect(err).toContain("--local");
      expect(platform.head()).toBe(before);
      expect(state.timeline).toEqual([]);
    });
  });

  describe("with --bootstrap", () => {
    it("stops before the pull without AWS credentials or a cloud deployment (CLOUD-SETUP-1046)", async () => {
      platform.publish("platform.txt", "two");
      const before = platform.head();
      state.account = new Error(NO_CREDENTIALS);
      const signedOut = await run(["update", "--all", "--bootstrap", "--yes"]);
      expect(signedOut.code).toBe(1);
      expect(signedOut.err).toContain("The bootstrap stack needs the account's AWS credentials:");
      state.account = null;
      writeFileSync(join(dataDir, "config.json"), "{}");
      const noCloud = await run(["update", "--platform", "--bootstrap", "--yes"]);
      expect(noCloud.code).toBe(1);
      expect(noCloud.err).toContain("This computer has no cloud deployment");
      expect(platform.head()).toBe(before);
      expect(state.timeline).toEqual([]);
    });
  });

  describe("that fails after a part finished", () => {
    it("names the finished parts and the command for the rest (CLI-1048)", async () => {
      state.cloudApps = [cloudRow("dice", dice), cloudRow("notes", notes)];

      state.fail = PLATFORM_RUN;
      const inPlatform = await run(["update", "--all", "--bootstrap", "--yes"]);
      expect(inPlatform.code).toBe(1);
      expect(inPlatform.err).toContain(
        "Finished before that: the bootstrap stack.\nTo update the rest, run `starkeep update --all`.",
      );

      state.fail = "dice (web)";
      const inFirst = await run(["update", "--all", "--bootstrap", "--yes"]);
      expect(inFirst.err).toContain(
        "Finished before that: the bootstrap stack, the platform.\n" +
          "To update the rest, run `starkeep update dice notes --redeploy-apps`.",
      );

      state.fail = "notes (web)";
      const inSecond = await run(["update", "--all", "--bootstrap", "--yes"]);
      expect(inSecond.err).toContain("The cloud refused the deploy.");
      expect(inSecond.err).toContain(
        "Finished before that: the bootstrap stack, the platform, dice.\n" +
          "To update the rest, run `starkeep update notes --redeploy-apps`.",
      );
    });

    it("names every app whose move to another address is still due (CLI-1048)", async () => {
      state.cloudApps = [cloudRow("dice", dice), cloudRow("notes", notes)];
      state.fail = "notes (web)";
      const inUpdate = await run(["update", "dice", "notes", "--own-address", "--yes"]);
      expect(inUpdate.err).toContain(
        "Finished before that: dice.\n" +
          "To update the rest, run `starkeep update dice notes --own-address --redeploy-apps`.",
      );

      state.fail = "notes (address)";
      const inMove = await run(["update", "dice", "notes", "--own-address", "--yes"]);
      expect(inMove.err).toContain(
        "Finished before that: dice, notes.\n" +
          "To update the rest, run `starkeep update dice notes --own-address`.",
      );
    });

    it("names the commit that a relative --to moved to, not a second step back (CLI-1048)", async () => {
      dice.publish("code.txt", "two");
      dice.publish("code.txt", "three");
      git(dice.clone, "pull", "-q");
      const target = git(dice.clone, "rev-parse", "HEAD~1").slice(0, 8);
      state.cloudApps = [cloudRow("dice", dice)];
      state.fail = "dice (web)";
      const app = await run(["update", "dice", "--bootstrap", "--to", "HEAD~1", "--yes"]);
      expect(dice.head().slice(0, 8)).toBe(target);
      expect(app.err).toContain(
        `To update the rest, run \`starkeep update dice --to ${target} --redeploy-apps\`.`,
      );

      // The process after the move: the checkout holds the commit already.
      state.fail = PLATFORM_RUN;
      const argv = ["update", "--platform", "--bootstrap", "--to", "HEAD~1", "--yes"];
      const moved = await run([...argv, "--after-platform-pull"]);
      expect(moved.err).toContain(
        `To update the rest, run \`starkeep update --platform --to ${platform.head().slice(0, 8)}\`.`,
      );
    });

    it("applies the repositories already pulled when a later pull fails (CLI-1048)", async () => {
      dice.publish("code.txt", "two");
      notes.publish("code.txt", "two");
      // git refuses a pull that would overwrite an untracked file.
      writeFileSync(join(notes.clone, "code.txt"), "mine");
      const { code, err } = await run(["update", "--all", "--yes"]);
      expect(code).toBe(1);
      expect(err).toContain("To return the repositories pulled before it, run:");
      expect(err).toContain(
        "Finished before that: the platform.\n" +
          "To update the rest, run `starkeep update dice notes --redeploy-apps`.",
      );
    });

    it("adds nothing when no part finished", async () => {
      state.fail = PLATFORM_RUN;
      const { code, err } = await run(["update", "--all", "--yes"]);
      expect(code).toBe(1);
      expect(err).not.toContain("Finished before that");
    });
  });
});
