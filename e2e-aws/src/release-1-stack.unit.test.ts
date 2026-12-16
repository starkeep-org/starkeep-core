import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** Every call that would reach AWS without a fake fails the test. */
const unfaked = vi.hoisted(() => ({
  runTeardownScript: vi.fn(async () => {
    throw new Error("the unit test reached runTeardownScript");
  }),
  runInstallCli: vi.fn(async () => {
    throw new Error("the unit test reached the real runInstallCli");
  }),
  signInTestAdmin: vi.fn(async () => {
    throw new Error("the unit test reached the real signInTestAdmin");
  }),
}));
vi.mock("./installers.js", () => unfaked);
vi.mock("./admin-user.js", () => ({ signInTestAdmin: unfaked.signInTestAdmin }));

/** CloudFormation's answers, for the one test that reads the bootstrap stack for real. */
const cloudFormation = vi.hoisted(() => ({
  send: vi.fn(async (_command: unknown): Promise<unknown> => {
    throw new Error("the unit test reached CloudFormation");
  }),
}));
vi.mock("@aws-sdk/client-cloudformation", async (original) => ({
  ...(await original<typeof import("@aws-sdk/client-cloudformation")>()),
  CloudFormationClient: class {
    send = cloudFormation.send;
  },
}));

const { prepareRelease1Stack } = await import("./release-1-stack.js");
const bootstrapStack = await import("./bootstrap-stack.js");
const { readConfig, runPaths, writeConfig } = await import("./run-state.js");

const PREFIX = "sktestunit";
const REGION = "us-west-2";

describe("the preparation of a stack on release 1", () => {
  let dir: string;
  let release1: string;
  let stateDir: string;
  /** What the fake cloud answers to the checks of release 1's layout. */
  let cloud: { version: number; ledger: string[] };
  /** The bootstrap stack the fake account holds: none, or one with its reported version. */
  let bootstrap: { version: string | undefined } | undefined;
  let calls: string[];
  let lockHeldDuringBootstrap: boolean | undefined;
  let printed: () => string;

  const paths = () => runPaths(PREFIX);
  const lockFile = () => join(stateDir, PREFIX, "run.lock");

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "release-1-stack-"));
    release1 = join(dir, "release-1");
    mkdirSync(join(release1, "apps", "local-data-server"), { recursive: true });
    writeFileSync(join(release1, "apps", "local-data-server", "server.ts"), "");
    stateDir = join(dir, "state");
    vi.stubEnv("STARKEEP_E2E_STATE_DIR", stateDir);
    vi.stubEnv("HOME", join(dir, "home"));
    vi.stubEnv("STARKEEP_DIR", undefined);
    cloud = { version: 1, ledger: ["0001_baseline"] };
    bootstrap = undefined;
    calls = [];
    lockHeldDuringBootstrap = undefined;
    vi.clearAllMocks();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    printed = () => log.mock.calls.map((call) => String(call[0])).join("\n");
  });

  afterEach(() => {
    // No outcome tears anything down.
    expect(unfaked.runTeardownScript).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  const deps = {
    readBootstrapVersion: async () => {
      calls.push("read the bootstrap stack");
      return bootstrap?.version;
    },
    loadRelease1Bootstrap: async (checkout: string) => {
      calls.push(`load ${checkout}`);
      return async (options: { stackPrefix: string; region: string }) => {
        calls.push(`bootstrap ${options.stackPrefix} ${options.region}`);
        lockHeldDuringBootstrap = existsSync(lockFile());
        return { outputs: { userPoolId: `${REGION}_unit` } as never, created: true };
      };
    },
    signInTestAdmin: (async () => {
      calls.push("sign the test admin in");
      return { session: { region: REGION } };
    }) as never,
    runInstallCli: (async (
      script: string,
      args: string[],
      runPathsOfCall: ReturnType<typeof runPaths>,
      _session: unknown,
      options: { checkout?: string; allowBackward?: boolean },
    ) => {
      calls.push(
        `${script} ${args.join(" ")} from ${options.checkout} allowBackward=${options.allowBackward}`.replace(
          "  ",
          " ",
        ),
      );
      // The cloud data server's install saves the gateway address, as the real one does.
      if (script === "cli-install-cloud-data-server") {
        writeConfig(runPathsOfCall, {
          ...readConfig(runPathsOfCall)!,
          apiGatewayUrl: "https://gateway.invalid",
        });
      }
      return "";
    }) as never,
    layoutReads: (p: ReturnType<typeof runPaths>, _region: string, prefix: string) => {
      calls.push("check release 1's layout");
      return {
        stackPrefix: prefix,
        hasBootstrapStack: async () => true,
        gatewayUrl: () => readConfig(p)?.apiGatewayUrl,
        syncProtocolVersion: async () => cloud.version,
        objectsUnderNewLayout: async () => 0,
        migrationLedger: async () => cloud.ledger,
      };
    },
  };

  const prepare = (prefix = PREFIX, release1Dir: string | undefined = release1) =>
    prepareRelease1Stack({ enabled: true, prefix, region: REGION, release1Dir, deps });

  /** A cloud that an earlier run left, as its saved configuration names it. */
  function savedCloud(): void {
    writeConfig(paths(), {
      stackPrefix: PREFIX,
      userPoolId: `${REGION}_unit`,
      apiGatewayUrl: "https://gateway.invalid",
    } as never);
  }

  const installs = () => [
    `load ${release1}`,
    `bootstrap ${PREFIX} ${REGION}`,
    "sign the test admin in",
    `cli-install-cloud-data-server --ephemeral from ${release1} allowBackward=false`,
    `cli-install-drive from ${release1} allowBackward=false`,
    "check release 1's layout",
  ];

  it("puts a disposable stack on release 1 with release 1's own code and says it is ready (CLOUD-SETUP-373)", async () => {
    expect(await prepare()).toBe(0);

    expect(calls).toEqual(["read the bootstrap stack", ...installs()]);
    expect(lockHeldDuringBootstrap).toBe(true);
    expect(readConfig(paths())?.appParentDirs).toEqual([join(release1, "test-apps")]);
    expect(printed()).toContain(
      `${PREFIX} is on release 1's layout and ready for the upgrade suite.`,
    );
    expect(existsSync(lockFile())).toBe(false);
  });

  it("installs nothing over a later cloud and names the failed condition (CLOUD-SETUP-374)", async () => {
    savedCloud();
    cloud = { version: 2, ledger: ["0001_baseline", "0002_common_data"] };

    expect(await prepare()).toBe(1);

    expect(calls).toEqual(["read the bootstrap stack", "check release 1's layout"]);
    expect(printed()).toContain("The cloud answers sync protocol version 2, not 1.");
    expect(printed()).toContain(
      "The migration ledger holds 0001_baseline, 0002_common_data, not 0001_baseline alone.",
    );
    expect(printed()).toContain(
      `STARKEEP_DIR=${join(stateDir, PREFIX)} scripts/teardown-bootstrap.sh --dry-run --prefix ${PREFIX} --region ${REGION}`,
    );
    expect(existsSync(lockFile())).toBe(false);
  });

  it("names the condition that still fails after the installs, and leaves the stack up (CLOUD-SETUP-374)", async () => {
    cloud = { version: 1, ledger: ["0001_baseline", "0002_common_data"] };

    expect(await prepare()).toBe(1);

    expect(calls).toEqual(["read the bootstrap stack", ...installs()]);
    expect(printed()).toContain("the stack stays up");
    expect(printed()).toContain("not 0001_baseline alone.");
    expect(printed()).not.toContain("ready for the upgrade suite");
  });

  it("succeeds again on a stack already on release 1's layout, and installs again", async () => {
    savedCloud();
    bootstrap = { version: undefined };

    expect(await prepare()).toBe(0);

    expect(calls).toEqual(["read the bootstrap stack", "check release 1's layout", ...installs()]);
  });

  it("installs nothing over a later bootstrap stack whose saved configuration was lost (CLOUD-SETUP-374)", async () => {
    // A later release's template reports its version; release 1's reports none.
    bootstrap = { version: "2" };

    expect(await prepare()).toBe(1);

    expect(calls).toEqual(["read the bootstrap stack"]);
    expect(printed()).toContain(
      `${PREFIX}'s bootstrap stack reports version 2, and release 1's template reports none.`,
    );
    expect(printed()).toContain(
      `STARKEEP_DIR=${join(stateDir, PREFIX)} scripts/teardown-bootstrap.sh --dry-run --prefix ${PREFIX} --region ${REGION}`,
    );
    expect(existsSync(lockFile())).toBe(false);
  });

  it("goes on over release 1's own bootstrap stack when the saved configuration names no cloud", async () => {
    // A preparation that stopped before the cloud data server saved its gateway.
    bootstrap = { version: undefined };

    expect(await prepare()).toBe(0);

    expect(calls).toEqual(["read the bootstrap stack", ...installs()]);
  });

  it("hands a bootstrap stack whose create failed half way to release 1's bootstrap, which names its state and the teardown (CLOUD-SETUP-374)", async () => {
    // A failed create leaves the stack without outputs, the version included.
    cloudFormation.send.mockResolvedValueOnce({
      Stacks: [{ StackName: `${PREFIX}-bootstrap`, StackStatus: "ROLLBACK_COMPLETE" }],
    });
    const release1Refusal =
      `bootstrap stack ${PREFIX}-bootstrap exists but is in state ROLLBACK_COMPLETE; ` +
      `preview its teardown (scripts/teardown-bootstrap.sh --dry-run --prefix ${PREFIX} --region ${REGION}), ` +
      "run the teardown without --dry-run, and re-run";
    const withRealRead = {
      ...deps,
      readBootstrapVersion: bootstrapStack.readBootstrapVersion,
      loadRelease1Bootstrap: async (checkout: string) => {
        calls.push(`load ${checkout}`);
        // Release 1's ensureBootstrapStack refuses a stack in a failed state.
        return async () => {
          calls.push(`bootstrap ${PREFIX} ${REGION}`);
          throw new Error(release1Refusal);
        };
      },
    };

    await expect(
      prepareRelease1Stack({
        enabled: true,
        prefix: PREFIX,
        region: REGION,
        release1Dir: release1,
        deps: withRealRead,
      }),
    ).rejects.toThrow(release1Refusal);

    // The one real read asks for the prefix's bootstrap stack.
    expect(cloudFormation.send).toHaveBeenCalledTimes(1);
    expect((cloudFormation.send.mock.calls[0]![0] as { input: unknown }).input).toEqual({
      StackName: `${PREFIX}-bootstrap`,
    });
    expect(calls).toEqual([`load ${release1}`, `bootstrap ${PREFIX} ${REGION}`]);
    expect(existsSync(lockFile())).toBe(false);
  });

  it("refuses a stack that is not disposable before the lock and before any call", async () => {
    await expect(prepare("starkeep")).rejects.toThrow(
      `This suite changes a disposable test stack alone. starkeep is no test stack: its prefix does not start with "sktest".`,
    );
    expect(calls).toEqual([]);
    expect(existsSync(join(stateDir, "starkeep"))).toBe(false);
  });

  it("refuses while another run holds the prefix", async () => {
    mkdirSync(join(stateDir, PREFIX), { recursive: true });
    const held = JSON.stringify({
      pid: process.ppid,
      checkout: "/worktrees/other",
      startedAt: "2026-12-15T00:00:00Z",
    });
    writeFileSync(lockFile(), held);

    await expect(prepare()).rejects.toThrow(/Another run holds this prefix's run state/);
    expect(calls).toEqual([]);
    expect(readFileSync(lockFile(), "utf-8")).toBe(held);
  });

  it("refuses a folder that holds no release 1 checkout", async () => {
    await expect(prepare(PREFIX, join(dir, "nothing"))).rejects.toThrow(
      "holds no Starkeep checkout",
    );
    expect(calls).toEqual([]);
  });

  it("without STARKEEP_AWS_TESTS=1 makes no call, says the cloud run is skipped and fails", async () => {
    const code = await prepareRelease1Stack({
      enabled: false,
      prefix: PREFIX,
      region: REGION,
      release1Dir: release1,
      deps,
    });

    expect(code).toBe(1);
    expect(printed()).toContain("STARKEEP_AWS_TESTS is not 1; the cloud run is skipped.");
    expect(calls).toEqual([]);
  });
});
