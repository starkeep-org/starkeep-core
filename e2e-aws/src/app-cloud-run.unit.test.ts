import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  stackConfigFrom: vi.fn(),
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
    vi.clearAllMocks();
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

  function passedRunFile(): string {
    const out = join(dir, "run.json");
    writeFileSync(
      out,
      JSON.stringify({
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

  it("prepare refuses, before any AWS call, while another run holds the prefix", async () => {
    holdByAnotherRun();

    await expect(
      prepareAppCloudRun({ appDir, out: join(dir, "run.json"), signedInControl: "Sign out" }),
    ).rejects.toThrow(/Another run holds this prefix's run state: pid \d+ from \/worktrees\/other/);
    expect(aws.ensureBootstrapStack).not.toHaveBeenCalled();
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
