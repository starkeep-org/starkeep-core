import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
}));

vi.mock("./env.js", () => ({
  AWS_TESTS_ENABLED: true,
  STACK_PREFIX: "sktestunit",
  REGION: "us-west-2",
  TEARDOWN: "all",
}));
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
  runTeardownScript: aws.runTeardownScript,
}));
vi.mock("@aws-sdk/client-cognito-identity-provider", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  CognitoIdentityProviderClient: class {
    send = aws.cognitoSend;
  },
}));

const { finishAppCloudRun, prepareAppCloudRun } = await import("./app-cloud-run.js");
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
