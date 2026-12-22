import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The app cloud run writes the prefix's run state, so it holds the prefix's
 * run lock as the journey does (STA-326). Every call that would reach AWS is a
 * mock that fails the test, so a missing lock shows as that failure.
 */
const aws = vi.hoisted(() => ({
  ensureBootstrapStack: vi.fn(async () => {
    throw new Error("the unit test reached ensureBootstrapStack");
  }),
  runTeardownScript: vi.fn(async () => {
    throw new Error("the unit test reached runTeardownScript");
  }),
  cognitoSend: vi.fn(async () => {
    throw new Error("the unit test reached Cognito");
  }),
  stackDatabase: vi.fn(async (): Promise<unknown> => {
    throw new Error("the unit test reached the stack's database");
  }),
}));

/** The prefix the mocked environment names, which a test may change. */
const target = vi.hoisted(() => ({
  prefix: "sktestunit",
  enabled: true,
  teardown: undefined as string | undefined,
}));

vi.mock("./env.js", async () => {
  const { parseTeardownSetting } = await import("./teardown-setting.js");
  return {
    get AWS_TESTS_ENABLED() {
      return target.enabled;
    },
    get STACK_PREFIX() {
      return target.prefix;
    },
    REGION: "us-west-2",
    // Read as env.ts reads STARKEEP_AWS_TEARDOWN, so a test may set any value.
    get TEARDOWN() {
      return parseTeardownSetting(target.teardown).mode;
    },
  };
});
vi.mock("./bootstrap-stack.js", () => ({
  ensureBootstrapStack: aws.ensureBootstrapStack,
  // The config a finished install leaves, so a prepare that reaches it succeeds.
  stackConfigFrom: vi.fn(() => ({
    stackPrefix: "sktestunit",
    userPoolId: "us-west-2_unit",
    publicBaseUrl: "https://example.invalid",
    apiGatewayUrl: "https://example.invalid",
  })),
}));
vi.mock("./admin-user.js", () => ({ signInTestAdmin: vi.fn(async () => ({ session: {} })) }));
vi.mock("./delegation-steps.js", () => ({ createDelegationToken: vi.fn(async () => "token") }));
vi.mock("./browser.js", () => ({
  chromium: {
    launch: vi.fn(async () => ({
      newContext: async () => ({ newPage: async () => ({}), storageState: async () => ({}) }),
      close: async () => {},
    })),
  },
  signInWithBrowser: vi.fn(async () => {}),
  watchPageProblems: vi.fn(() => ({})),
}));
vi.mock("./installers.js", () => ({
  runInstallCli: vi.fn(),
  runEmulatorInstall: vi.fn(),
  runTeardownScript: aws.runTeardownScript,
}));
vi.mock("./stack-database.js", () => ({ stackDatabase: aws.stackDatabase }));
vi.mock("@aws-sdk/client-cognito-identity-provider", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CognitoIdentityProviderClient: class {
    send = aws.cognitoSend;
  },
}));

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const { finishAppCloudRun, installAppOnStack, prepareAppCloudRun } =
  await import("./app-cloud-run.js");
const { acquireRunLock, runPaths } = await import("./run-state.js");

describe("the app cloud run's hold on the prefix", () => {
  let dir: string;
  let appDir: string;
  let stateDir: string;
  const lockFile = () => join(stateDir, "sktestunit", "run.lock");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "app-cloud-run-"));
    stateDir = join(dir, "state");
    vi.stubEnv("STARKEEP_E2E_STATE_DIR", stateDir);
    appDir = join(dir, "app");
    mkdirSync(appDir);
    writeFileSync(join(appDir, "starkeep.manifest.json"), JSON.stringify({ id: "unitapp" }));
    // No configuration on this computer names a deployment, unless a test writes one.
    vi.stubEnv("HOME", join(dir, "home"));
    vi.stubEnv("STARKEEP_DIR", undefined);
    target.prefix = "sktestunit";
    target.enabled = true;
    target.teardown = undefined;
    // Back to each mock's own implementation, which fails on any AWS call.
    vi.resetAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  /** A lock held by a live run from another checkout: this test runner's parent. */
  function holdByAnotherRun(): void {
    mkdirSync(join(stateDir, "sktestunit"), { recursive: true });
    writeFileSync(
      lockFile(),
      JSON.stringify({
        pid: process.ppid,
        checkout: "/worktrees/other",
        startedAt: "2026-12-08T00:00:00Z",
      }),
    );
  }

  function passedRunFile(extra: { holderPid?: number } = {}): string {
    const out = join(dir, "run.json");
    writeFileSync(
      out,
      JSON.stringify({
        ...extra,
        enabled: true,
        appId: "unitapp",
        appUrl: "https://example.invalid/apps/unitapp/",
        gatewayUrl: "https://example.invalid",
        storageState: join(dir, "storage-state.json"),
        user: { email: "tier3@starkeep.test", password: "x" },
        delegationTokens: { read: "r", readwrite: "rw" },
        userPoolId: "us-west-2_unit",
      }),
    );
    return out;
  }

  /** A live process that stands in for the Playwright runner, which holds the prefix. */
  let holder: ChildProcess | undefined;
  afterEach(() => {
    holder?.kill();
    holder = undefined;
  });
  function startHolder(): number {
    holder = spawn("sleep", ["60"], { stdio: "ignore" });
    return holder.pid!;
  }

  /** The pid of a process that has exited, as a crashed runner leaves it. */
  function deadPid(): number {
    return Number(spawnSync("sh", ["-c", "echo $$"], { encoding: "utf-8" }).stdout.trim());
  }

  function holdFor(pid: number): void {
    mkdirSync(join(stateDir, "sktestunit"), { recursive: true });
    writeFileSync(
      lockFile(),
      JSON.stringify({ pid, checkout: appDir, startedAt: "2026-12-08T00:00:00Z" }),
    );
  }

  const lockPid = () => (JSON.parse(readFileSync(lockFile(), "utf-8")) as { pid: number }).pid;

  /** Let every AWS call of one prepare succeed. */
  function letPrepareSucceed(): void {
    aws.ensureBootstrapStack.mockResolvedValueOnce({ outputs: {}, created: false } as never);
    aws.cognitoSend.mockResolvedValue({} as never);
  }

  it("prepare keeps the prefix for its holder after it succeeds", async () => {
    const pid = startHolder();
    letPrepareSucceed();
    const out = join(dir, "run.json");

    await prepareAppCloudRun({ appDir, out, signedInControl: "Sign out", holderPid: pid });

    expect(lockPid()).toBe(pid);
    expect((JSON.parse(readFileSync(out, "utf-8")) as { holderPid?: number }).holderPid).toBe(pid);
  });

  it("prepare for a holder gives the prefix back when its work fails", async () => {
    const pid = startHolder();

    await expect(
      prepareAppCloudRun({
        appDir,
        out: join(dir, "run.json"),
        signedInControl: "Sign out",
        holderPid: pid,
      }),
    ).rejects.toThrow("the unit test reached ensureBootstrapStack");
    expect(existsSync(lockFile())).toBe(false);
  });

  it("prepare takes over the prefix that a crashed holder left", async () => {
    holdFor(deadPid());
    const pid = startHolder();
    letPrepareSucceed();

    await prepareAppCloudRun({
      appDir,
      out: join(dir, "run.json"),
      signedInControl: "Sign out",
      holderPid: pid,
    });

    expect(lockPid()).toBe(pid);
  });

  it("finish after a pass works under its holder's lock, then gives the prefix back", async () => {
    const pid = startHolder();
    const out = passedRunFile({ holderPid: pid });
    holdFor(pid);
    aws.cognitoSend.mockResolvedValue({} as never);
    aws.runTeardownScript.mockResolvedValueOnce(undefined as never);

    await finishAppCloudRun({ out, passed: true, holderPid: pid });

    expect(aws.runTeardownScript).toHaveBeenCalledTimes(1);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("finish after a pass with a teardown value that names no setting deletes the user and tears nothing down", async () => {
    target.teardown = "al";
    const out = passedRunFile();
    aws.cognitoSend.mockResolvedValue({} as never);
    vi.spyOn(console, "log").mockImplementation(() => {});

    await finishAppCloudRun({ out, passed: true });

    expect(aws.cognitoSend).toHaveBeenCalledTimes(1);
    expect(aws.runTeardownScript).not.toHaveBeenCalled();
    expect(existsSync(lockFile())).toBe(false);
  });

  it("finish after a failure gives back its holder's lock", async () => {
    const pid = startHolder();
    const out = passedRunFile({ holderPid: pid });
    holdFor(pid);

    await finishAppCloudRun({ out, passed: false, holderPid: pid });

    expect(existsSync(lockFile())).toBe(false);
    expect(aws.runTeardownScript).not.toHaveBeenCalled();
  });

  it("a finish by hand after its suite ended keeps the prefix until its teardown ends", async () => {
    // The run file of a suite whose runner has exited, as a refused finish leaves it.
    const out = passedRunFile({ holderPid: deadPid() });
    aws.cognitoSend.mockResolvedValue({} as never);
    let journey: unknown;
    aws.runTeardownScript.mockImplementationOnce(async () => {
      try {
        acquireRunLock(runPaths("sktestunit"), "/worktrees/journey", { pid: process.ppid });
      } catch (err) {
        journey = err;
      }
      return undefined as never;
    });

    await finishAppCloudRun({ out, passed: true });

    expect(journey).toBeInstanceOf(Error);
    expect((journey as Error).message).toMatch(/Another run holds this prefix's run state/);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("finish after a failure leaves the lock of the run whose run file it read", async () => {
    // A second suite in the same folder reads the first suite's run file.
    const first = startHolder();
    const out = passedRunFile({ holderPid: first });
    holdFor(first);

    await finishAppCloudRun({ out, passed: false, holderPid: process.ppid });

    expect(lockPid()).toBe(first);
  });

  it("finish after a failure leaves a lock that another run holds", async () => {
    const out = passedRunFile({ holderPid: startHolder() });
    holdByAnotherRun();

    await finishAppCloudRun({ out, passed: false });

    expect(lockPid()).toBe(process.ppid);
  });

  it("prepare refuses, before any AWS call, while another run holds the prefix", async () => {
    holdByAnotherRun();

    await expect(
      prepareAppCloudRun({ appDir, out: join(dir, "run.json"), signedInControl: "Sign out" }),
    ).rejects.toThrow(/Another run holds this prefix's run state: pid \d+ from \/worktrees\/other/);
    expect(aws.ensureBootstrapStack).not.toHaveBeenCalled();
  });

  it("a refused prepare leaves the run file of the suite that holds the prefix", async () => {
    // A second suite in the same folder, while the first suite runs.
    const first = startHolder();
    const out = passedRunFile({ holderPid: first });
    const before = readFileSync(out, "utf-8");
    holdFor(first);

    await expect(
      prepareAppCloudRun({ appDir, out, signedInControl: "Sign out", holderPid: process.ppid }),
    ).rejects.toThrow(/Another run holds this prefix's run state/);
    expect(readFileSync(out, "utf-8")).toBe(before);
  });

  it("a refused prepare creates no folder for its run file", async () => {
    holdByAnotherRun();

    await expect(
      prepareAppCloudRun({
        appDir,
        out: join(dir, "suite", "run.json"),
        signedInControl: "Sign out",
      }),
    ).rejects.toThrow(/Another run holds this prefix's run state/);
    expect(existsSync(join(dir, "suite"))).toBe(false);
  });

  it("a prepare that fails once it holds the prefix leaves no earlier run's file", async () => {
    // An earlier suite's run file, which its finish never removed.
    const out = passedRunFile({ holderPid: deadPid() });

    await expect(
      prepareAppCloudRun({ appDir, out, signedInControl: "Sign out", holderPid: startHolder() }),
    ).rejects.toThrow("the unit test reached ensureBootstrapStack");
    expect(existsSync(out)).toBe(false);
  });

  it("a refused suite's finish says the run file it read is another run's", async () => {
    const first = startHolder();
    const out = passedRunFile({ holderPid: first });
    holdFor(first);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});

    await finishAppCloudRun({ out, passed: false, holderPid: process.ppid });

    const said = log.mock.calls.map((call) => String(call[0])).join("\n");
    log.mockRestore();
    expect(said).toContain(`${out} is another run's (holder pid ${first})`);
    expect(said).not.toContain("up for debugging");
  });

  it("prepare gives the prefix back when its work fails", async () => {
    await expect(
      prepareAppCloudRun({ appDir, out: join(dir, "run.json"), signedInControl: "Sign out" }),
    ).rejects.toThrow("the unit test reached ensureBootstrapStack");

    expect(aws.ensureBootstrapStack).toHaveBeenCalledTimes(1);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("finish after a pass refuses, before any AWS call, while another run holds the prefix", async () => {
    const out = passedRunFile();
    holdByAnotherRun();

    await expect(finishAppCloudRun({ out, passed: true })).rejects.toThrow(
      /Another run holds this prefix's run state/,
    );
    expect(aws.cognitoSend).not.toHaveBeenCalled();
    expect(aws.runTeardownScript).not.toHaveBeenCalled();
  });

  it("finish's refusal names the run's user it left, and how to finish later", async () => {
    const out = passedRunFile();
    holdByAnotherRun();

    const refusal = finishAppCloudRun({ out, passed: true });
    await expect(refusal).rejects.toThrow(/tier3@starkeep\.test and the stack stay up/);
    await expect(refusal).rejects.toThrow(`app-cloud-run.ts finish --out ${out} --passed`);
  });

  it("finish after a pass gives the prefix back when its work fails", async () => {
    const out = passedRunFile();

    await expect(finishAppCloudRun({ out, passed: true })).rejects.toThrow(
      "the unit test reached Cognito",
    );
    expect(existsSync(lockFile())).toBe(false);
  });
});

describe("the app cloud run's refusal of a stack that is not disposable", () => {
  const REFUSAL = "This suite changes a disposable test stack alone.";
  const NO_TEST_STACK = `starkeep is no test stack: its prefix does not start with "sktest".`;
  let dir: string;
  let appDir: string;
  let home: string;
  let stateDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "app-cloud-run-refusal-"));
    home = join(dir, "home");
    stateDir = join(dir, "state");
    appDir = join(dir, "app");
    mkdirSync(join(home, ".starkeep"), { recursive: true });
    mkdirSync(appDir);
    writeFileSync(join(appDir, "starkeep.manifest.json"), JSON.stringify({ id: "unitapp" }));
    vi.stubEnv("HOME", home);
    vi.stubEnv("STARKEEP_DIR", undefined);
    vi.stubEnv("STARKEEP_E2E_STATE_DIR", stateDir);
    vi.resetAllMocks();
  });

  afterEach(() => {
    target.prefix = "sktestunit";
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  /** `~/.starkeep/config.json` naming `prefix` as the operator's deployment. */
  function liveConfig(prefix: string): string {
    const path = join(home, ".starkeep", "config.json");
    writeFileSync(path, JSON.stringify({ stackPrefix: prefix, userPoolId: "eu-west-1_live" }));
    return path;
  }

  /** The run file of a suite that prepared a disposable stack. */
  function runFile(extra: { holderPid?: number } = {}): string {
    const out = join(dir, "run.json");
    writeFileSync(
      out,
      JSON.stringify({
        ...extra,
        enabled: true,
        appId: "unitapp",
        appUrl: "https://example.invalid/apps/unitapp/",
        gatewayUrl: "https://example.invalid",
        storageState: join(dir, "storage-state.json"),
        user: { email: "tier3@starkeep.test", password: "x" },
        delegationTokens: { read: "r", readwrite: "rw" },
        userPoolId: "us-west-2_unit",
      }),
    );
    return out;
  }

  async function expectNothingChanged(prefix: string): Promise<void> {
    const { signInTestAdmin } = await import("./admin-user.js");
    const { chromium } = await import("./browser.js");
    const { runInstallCli } = await import("./installers.js");
    expect(aws.ensureBootstrapStack).not.toHaveBeenCalled();
    expect(aws.cognitoSend).not.toHaveBeenCalled();
    expect(aws.runTeardownScript).not.toHaveBeenCalled();
    expect(vi.mocked(runInstallCli)).not.toHaveBeenCalled();
    expect(vi.mocked(signInTestAdmin)).not.toHaveBeenCalled();
    expect(vi.mocked(chromium.launch)).not.toHaveBeenCalled();
    expect(existsSync(join(stateDir, prefix)), "the prefix's run-state folder").toBe(false);
  }

  it("the app cloud run's refusal of a stack that is not disposable (APP-DEV-371)", async () => {
    const rows: Array<{
      command: string;
      prefix: string;
      reason: () => string;
      run: () => Promise<unknown>;
    }> = [
      {
        command: "prepare",
        prefix: "starkeep",
        reason: () => NO_TEST_STACK,
        run: () =>
          prepareAppCloudRun({
            appDir,
            out: join(dir, "suite", "run.json"),
            signedInControl: "Sign out",
          }),
      },
      {
        command: "prepare",
        prefix: "sktestlive",
        reason: () => `sktestlive is the deployment that ${liveConfig("sktestlive")} names.`,
        run: () =>
          prepareAppCloudRun({
            appDir,
            out: join(dir, "suite", "run.json"),
            signedInControl: "Sign out",
          }),
      },
      {
        command: "install",
        prefix: "starkeep",
        reason: () => NO_TEST_STACK,
        run: () => installAppOnStack({ appDir }),
      },
      {
        command: "finish --passed",
        prefix: "starkeep",
        reason: () => NO_TEST_STACK,
        run: () => finishAppCloudRun({ out: runFile(), passed: true }),
      },
    ];
    for (const row of rows) {
      vi.resetAllMocks();
      rmSync(join(home, ".starkeep", "config.json"), { force: true });
      target.prefix = row.prefix;
      const reason = row.reason();

      await expect(row.run(), `${row.command} on ${row.prefix}`).rejects.toThrow(
        `${REFUSAL} ${reason}`,
      );
      await expectNothingChanged(row.prefix);
      expect(existsSync(join(dir, "suite")), "the run file's folder").toBe(false);
    }
  });

  it("finish --failed on a stack that is not disposable refuses and gives back no lock (APP-DEV-371)", async () => {
    target.prefix = "starkeep";
    const holder = spawn("sleep", ["60"], { stdio: "ignore" });
    try {
      const out = runFile({ holderPid: holder.pid! });
      const lock = join(stateDir, "starkeep", "run.lock");
      mkdirSync(dirname(lock), { recursive: true });
      const held = JSON.stringify({ pid: holder.pid, checkout: appDir, startedAt: "2026-12-15" });
      writeFileSync(lock, held);

      await expect(
        finishAppCloudRun({ out, passed: false, holderPid: holder.pid! }),
      ).rejects.toThrow(`${REFUSAL} ${NO_TEST_STACK}`);
      expect(readFileSync(lock, "utf-8")).toBe(held);
    } finally {
      holder.kill();
    }
  });

  it("app-cloud-run.ts exits with a failure status when it refuses a stack (APP-DEV-371)", async () => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !/^(STARKEEP_|AWS_|VITEST)/.test(key)) env[key] = value;
    }
    const envDir = join(dir, "env");
    mkdirSync(envDir);
    Object.assign(env, {
      HOME: home,
      STARKEEP_ENV_DIR: envDir,
      STARKEEP_E2E_STATE_DIR: stateDir,
      STARKEEP_AWS_TESTS: "1",
      STARKEEP_AWS_E2E_REGION: "us-west-2",
      STARKEEP_AWS_STACK_PREFIX: "starkeep",
      AWS_ACCESS_KEY_ID: "AKIAUNITTEST",
      AWS_SECRET_ACCESS_KEY: "unit-test-secret",
      // A closed port on this machine, so a call that slips through fails at once.
      AWS_ENDPOINT_URL: "http://127.0.0.1:9",
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
    });
    const out = join(dir, "suite", "run.json");
    const child = spawnSync(
      join(PACKAGE_DIR, "..", "node_modules", ".bin", "tsx"),
      [
        "src/app-cloud-run.ts",
        "prepare",
        "--app-dir",
        appDir,
        "--out",
        out,
        "--signed-in-control",
        "Sign out",
      ],
      { cwd: PACKAGE_DIR, env, encoding: "utf-8", timeout: 60_000 },
    );

    expect(child.status, child.stderr).toBe(1);
    expect(child.stderr).toContain(`${REFUSAL} ${NO_TEST_STACK}`);
    expect(existsSync(join(stateDir, "starkeep"))).toBe(false);
    expect(existsSync(join(dir, "suite"))).toBe(false);
  });

  it("the preparation for emulators refuses a stack that is not disposable before it changes anything (APP-DEV-462)", async () => {
    const { runEmulatorInstall } = await import("./installers.js");
    const rows: Array<{ prefix: string; reason: () => string; database?: unknown }> = [
      { prefix: "starkeep", reason: () => NO_TEST_STACK },
      {
        prefix: "sktestlive",
        reason: () => `sktestlive is the deployment that ${liveConfig("sktestlive")} names.`,
      },
      {
        // A live cloud with an sktest prefix that no configuration here names.
        prefix: "sktestother",
        reason: () => "sktestother's database has deletion protection, so it may hold real data.",
        database: {
          identifier: "live",
          deletionProtectionEnabled: true,
          tags: { "starkeep:stackPrefix": "sktestother", "starkeep:appId": "cloud-data-server" },
        },
      },
    ];
    for (const row of rows) {
      vi.resetAllMocks();
      rmSync(join(home, ".starkeep", "config.json"), { force: true });
      target.prefix = row.prefix;
      if (row.database) aws.stackDatabase.mockResolvedValueOnce(row.database);
      const reason = row.reason();

      await expect(installAppOnStack({ appDir, emulators: true }), row.prefix).rejects.toThrow(
        `${REFUSAL} ${reason}`,
      );
      await expectNothingChanged(row.prefix);
      expect(vi.mocked(runEmulatorInstall)).not.toHaveBeenCalled();
    }
  });

  it("app-cloud-run.ts install --emulators exits with a failure status when it refuses a stack (APP-DEV-462)", async () => {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !/^(STARKEEP_|AWS_|VITEST)/.test(key)) env[key] = value;
    }
    const envDir = join(dir, "env");
    mkdirSync(envDir);
    Object.assign(env, {
      HOME: home,
      STARKEEP_ENV_DIR: envDir,
      STARKEEP_E2E_STATE_DIR: stateDir,
      STARKEEP_AWS_TESTS: "1",
      STARKEEP_AWS_E2E_REGION: "us-west-2",
      STARKEEP_AWS_STACK_PREFIX: "starkeep",
      AWS_ACCESS_KEY_ID: "AKIAUNITTEST",
      AWS_SECRET_ACCESS_KEY: "unit-test-secret",
      AWS_ENDPOINT_URL: "http://127.0.0.1:9",
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
    });
    const child = spawnSync(
      join(PACKAGE_DIR, "..", "node_modules", ".bin", "tsx"),
      ["src/app-cloud-run.ts", "install", "--app-dir", appDir, "--emulators"],
      { cwd: PACKAGE_DIR, env, encoding: "utf-8", timeout: 60_000 },
    );

    expect(child.status, child.stderr).toBe(1);
    expect(child.stderr).toContain(`${REFUSAL} ${NO_TEST_STACK}`);
    expect(existsSync(join(stateDir, "starkeep"))).toBe(false);
  });
});

describe("the app cloud run's install for checks by hand", () => {
  let dir: string;
  let appDir: string;
  let stateDir: string;
  const lockFile = () => join(stateDir, "sktestunit", "run.lock");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "app-cloud-run-install-"));
    stateDir = join(dir, "state");
    appDir = join(dir, "app");
    mkdirSync(appDir);
    writeFileSync(join(appDir, "starkeep.manifest.json"), JSON.stringify({ id: "unitapp" }));
    vi.stubEnv("HOME", join(dir, "home"));
    vi.stubEnv("STARKEEP_DIR", undefined);
    vi.stubEnv("STARKEEP_E2E_STATE_DIR", stateDir);
    vi.resetAllMocks();
  });

  afterEach(() => {
    target.enabled = true;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Every line the command printed. */
  function printed(): () => string {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    return () => log.mock.calls.map((call) => String(call[0])).join("\n");
  }

  it("install brings the stack up to date and installs the app, without a user, a browser or a teardown (APP-DEV-375)", async () => {
    const { runInstallCli } = await import("./installers.js");
    const { chromium, signInWithBrowser } = await import("./browser.js");
    aws.ensureBootstrapStack.mockResolvedValueOnce({ outputs: {}, created: false } as never);
    const output = printed();

    const installed = await installAppOnStack({ appDir });

    expect(aws.ensureBootstrapStack).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runInstallCli).mock.calls.map(([cli, args]) => [cli, args])).toEqual([
      ["cli-install-cloud-data-server", ["--ephemeral"]],
      ["cli-install-drive", []],
      ["cli-install-app", ["unitapp"]],
    ]);
    const adminPath = join(stateDir, "sktestunit", "admin.json");
    expect(installed).toEqual({
      appId: "unitapp",
      appUrl: "https://example.invalid/apps/unitapp/",
      adminPath,
    });
    expect(output()).toContain("https://example.invalid/apps/unitapp/");
    expect(output()).toContain(adminPath);
    expect(aws.cognitoSend).not.toHaveBeenCalled();
    expect(vi.mocked(chromium.launch)).not.toHaveBeenCalled();
    expect(vi.mocked(signInWithBrowser)).not.toHaveBeenCalled();
    expect(aws.runTeardownScript).not.toHaveBeenCalled();
    // A journey or another cloud run can take the prefix at once.
    expect(existsSync(lockFile())).toBe(false);
  });

  it("install --emulators deploys the build for emulators in place of the ordinary one and names the cloud's address (APP-DEV-460)", async () => {
    const { runEmulatorInstall, runInstallCli } = await import("./installers.js");
    aws.ensureBootstrapStack.mockResolvedValueOnce({ outputs: {}, created: false } as never);
    aws.stackDatabase.mockResolvedValueOnce(undefined);
    vi.mocked(runEmulatorInstall).mockImplementationOnce(async (paths) => {
      writeFileSync(
        join(paths.dataDir, "emulators.json"),
        JSON.stringify({
          stackPrefix: "sktestunit",
          bundleSha256: "sha",
          publicBaseUrl: "https://example.invalid",
          preparedAt: "2026-12-21T00:00:00Z",
        }),
      );
      return "";
    });
    const output = printed();

    const installed = await installAppOnStack({ appDir, emulators: true });

    expect(vi.mocked(runEmulatorInstall)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runInstallCli).mock.calls.map(([cli, args]) => [cli, args])).toEqual([
      ["cli-install-drive", []],
      ["cli-install-app", ["unitapp"]],
    ]);
    expect(installed?.emulatorCloudUrl).toBe("https://example.invalid");
    expect(output()).toContain("accepts Android emulators at https://example.invalid");
    expect(output()).toContain("ends the acceptance");
    expect(aws.cognitoSend).not.toHaveBeenCalled();
    expect(aws.runTeardownScript).not.toHaveBeenCalled();
    expect(existsSync(lockFile())).toBe(false);
  });

  it("install refuses while another run holds the prefix (APP-DEV-375)", async () => {
    mkdirSync(join(stateDir, "sktestunit"), { recursive: true });
    const held = JSON.stringify({
      pid: process.ppid,
      checkout: "/worktrees/other",
      startedAt: "2026-12-15T00:00:00Z",
    });
    writeFileSync(lockFile(), held);

    await expect(installAppOnStack({ appDir })).rejects.toThrow(
      /Another run holds this prefix's run state: pid \d+ from \/worktrees\/other/,
    );
    expect(aws.ensureBootstrapStack).not.toHaveBeenCalled();
    expect(readFileSync(lockFile(), "utf-8")).toBe(held);
  });

  it("install without STARKEEP_AWS_TESTS=1 makes no AWS call and says the cloud run is skipped (APP-DEV-375)", async () => {
    target.enabled = false;
    const output = printed();

    expect(await installAppOnStack({ appDir })).toBeUndefined();
    expect(output()).toContain(
      "[app-cloud-run] STARKEEP_AWS_TESTS is not 1; the cloud run is skipped.",
    );
    expect(aws.ensureBootstrapStack).not.toHaveBeenCalled();
    expect(existsSync(join(stateDir, "sktestunit"))).toBe(false);

    // The command by hand fails, because the install it was asked for did not happen.
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && !/^(STARKEEP_|AWS_|VITEST)/.test(key)) env[key] = value;
    }
    const envDir = join(dir, "env");
    mkdirSync(envDir);
    Object.assign(env, { HOME: join(dir, "home"), STARKEEP_ENV_DIR: envDir });
    const child = spawnSync(
      join(PACKAGE_DIR, "..", "node_modules", ".bin", "tsx"),
      ["src/app-cloud-run.ts", "install", "--app-dir", appDir],
      { cwd: PACKAGE_DIR, env, encoding: "utf-8", timeout: 60_000 },
    );
    expect(child.status, child.stderr).toBe(1);
    expect(child.stdout).toContain("STARKEEP_AWS_TESTS is not 1; the cloud run is skipped.");
  });

  it("prepare still creates the run's user and signs it in after the shared install", async () => {
    const { chromium, signInWithBrowser } = await import("./browser.js");
    aws.ensureBootstrapStack.mockResolvedValueOnce({ outputs: {}, created: false } as never);
    aws.cognitoSend.mockResolvedValue({} as never);
    printed();

    const run = await prepareAppCloudRun({
      appDir,
      out: join(dir, "run.json"),
      signedInControl: "Sign out",
    });

    expect(aws.cognitoSend).toHaveBeenCalled();
    expect(vi.mocked(chromium.launch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(signInWithBrowser)).toHaveBeenCalledTimes(1);
    expect(run).toMatchObject({ enabled: true, appUrl: "https://example.invalid/apps/unitapp/" });
  });
});
