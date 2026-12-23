/**
 * What an uninstall's teardown does with each answer Pulumi gives when it
 * opens a stack (STA-484), over the real Pulumi CLI. Only a stack that does
 * not exist may count as torn down.
 *
 * The state lives in a temporary folder, or behind a stand-in for S3 that
 * refuses every read. The CLI is the version that the installer downloads. The
 * suite keeps it under this package's `node_modules/.cache`, so only the first
 * run downloads it, and never touches `~/.starkeep`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { ComponentResource } from "@pulumi/pulumi";
import type * as Automation from "@pulumi/pulumi/automation/index.js";
import { mockClient } from "aws-sdk-client-mock";
import { S3Client } from "@aws-sdk/client-s3";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const CLI_ROOT = fileURLToPath(new URL("../../node_modules/.cache/pulumi-cli", import.meta.url));

const pulumi = vi.hoisted(() => ({
  real: null as unknown as typeof Automation,
  cli: null as unknown as Automation.PulumiCommand,
  /** Where Pulumi keeps the state, in place of the deployment's bucket. */
  backend: "",
  home: "",
  /** Runs after Pulumi destroyed the stack's resources, such as to fail the run. */
  afterDestroy: () => {},
  /** Whether the teardown waits for AWS's rights, as it does outside a test of a lasting refusal. */
  waits: true,
}));

vi.mock("../../src/retry-on-access-denied", async (original) => {
  const real = await original<typeof import("../../src/retry-on-access-denied")>();
  const retry: typeof real.retryOnPulumiRefusal = (label, fn) =>
    pulumi.waits ? real.retryOnPulumiRefusal(label, fn) : fn();
  return { ...real, retryOnPulumiRefusal: retry };
});

// The real automation library and CLI, pointed at the test's own state.
vi.mock("@pulumi/pulumi/automation/index.js", async (original) => {
  pulumi.real = await original<typeof Automation>();
  return {
    ...pulumi.real,
    PulumiCommand: { get: async () => pulumi.cli },
    LocalWorkspace: {
      selectStack: async (
        args: Automation.InlineProgramArgs,
        opts: Automation.LocalWorkspaceOptions,
      ): Promise<Automation.Stack> => {
        const selected = await pulumi.real.LocalWorkspace.selectStack(args, {
          ...opts,
          envVars: { ...opts.envVars, ...testState() },
        });
        const real = selected.destroy.bind(selected);
        selected.destroy = async (run) => {
          const result = await real(run);
          pulumi.afterDestroy();
          return result;
        };
        return selected;
      },
    },
  };
});

import { pulumiDestroyInline } from "../../src/compute-stack";

const testState = () => ({ PULUMI_BACKEND_URL: pulumi.backend, PULUMI_HOME: pulumi.home });

const s3 = mockClient(S3Client);
const ssm = mockClient(SSMClient);

const stack = { stackName: "sktest-app-dice", projectName: "sktest-apps" };
const destroy = () =>
  pulumiDestroyInline({
    ...stack,
    pulumiStateBucket: "sktest-pulumi-state",
    region: "us-east-1",
    stackPrefix: "sktest",
    awsCreds: {
      accessKeyId: "AK",
      secretAccessKey: "SK",
      sessionToken: "ST",
      expiration: new Date(Date.now() + 3600 * 1000),
    },
  });

/** Deploy a stack with one resource, which needs no provider. */
async function deployStack(): Promise<Automation.Stack> {
  const deployed = await pulumi.real.LocalWorkspace.createOrSelectStack(
    { ...stack, program: async () => void new ComponentResource("test:index:Part", "part") },
    {
      pulumiCommand: pulumi.cli,
      envVars: { ...testState(), PULUMI_CONFIG_PASSPHRASE: "passphrase" },
    },
  );
  await deployed.up();
  return deployed;
}

/** The state address of an S3 that answers 403 and `body` to every request. */
async function refusingS3(body: string): Promise<string> {
  const refusing = http.createServer((_req, res) => {
    res.writeHead(403, { "content-type": "application/xml" });
    res.end(body);
  });
  await new Promise<void>((ready) => refusing.listen(0, "127.0.0.1", ready));
  onTestFinished(() => void refusing.close());
  const { port } = refusing.address() as AddressInfo;
  return `s3://state?endpoint=http://127.0.0.1:${port}&s3ForcePathStyle=true&region=us-east-1`;
}

const folder = mkdtempSync(join(tmpdir(), "starkeep-pulumi-"));

beforeAll(async () => {
  pulumi.cli = await pulumi.real.PulumiCommand.install({ root: CLI_ROOT });
}, 300_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

beforeEach(() => {
  const logged = vi.spyOn(console, "log").mockImplementation(() => {});
  onTestFinished(() => logged.mockRestore());
  s3.reset();
  ssm.reset();
  s3.onAnyCommand().resolves({});
  ssm.on(GetParameterCommand).resolves({ Parameter: { Value: "passphrase" } });
  pulumi.waits = true;
  pulumi.afterDestroy = () => {};
  pulumi.home = join(folder, "home");
  pulumi.backend = `file://${mkdtempSync(join(folder, "state-"))}`;
});

describe("the teardown of an app's Pulumi stack (STA-484)", () => {
  it("removes the stack and its resources, and a repeat finds nothing left to remove", async () => {
    const deployed = await deployStack();
    expect(await deployed.workspace.listStacks()).toHaveLength(1);
    await destroy();
    expect(await deployed.workspace.listStacks()).toEqual([]);
    await expect(destroy()).resolves.toBeUndefined();
  });

  it("counts a stack that was never made as torn down", async () => {
    await expect(destroy()).resolves.toBeUndefined();
  });

  it("goes on by itself once S3 allows the state", async () => {
    const deployed = await deployStack();
    const readable = pulumi.backend;
    // Without a body, as S3 refuses a HEAD request: Pulumi's error then names only the status.
    pulumi.backend = await refusingS3("");
    vi.mocked(console.log).mockImplementation((line: unknown) => {
      if (String(line).includes("pulumi destroy")) pulumi.backend = readable;
    });
    await destroy();
    expect(vi.mocked(console.log).mock.calls.flat()).toContainEqual(
      expect.stringMatching(/pulumi destroy sktest-app-dice: attempt 1 AccessDenied/),
    );
    expect(await deployed.workspace.listStacks()).toEqual([]);
  });

  /** Refuse the next teardown at its end, and leave a lock of each computer in `owners`. */
  function refuseMidway(owners: string[], timestamp?: Date): void {
    pulumi.afterDestroy = () => {
      pulumi.afterDestroy = () => {};
      const locks = join(
        pulumi.backend.replace("file://", ""),
        ".pulumi/locks/organization",
        stack.projectName,
        stack.stackName,
      );
      mkdirSync(locks, { recursive: true });
      owners.forEach((owner, n) =>
        writeFileSync(
          join(locks, `left-${n}.json`),
          JSON.stringify({
            pid: 1,
            username: "op",
            hostname: owner,
            timestamp: timestamp ?? new Date(),
          }),
        ),
      );
      throw new Error("error: deleting the lock: AccessDenied: Access Denied, status code: 403");
    };
  }

  async function goesOnAfter(refuse: () => void): Promise<void> {
    const deployed = await deployStack();
    refuse();
    await destroy();
    expect(await deployed.workspace.listStacks()).toEqual([]);
    await expect(deployStack()).resolves.toBeDefined();
  }

  // Pulumi locks the state while it works, and deletes the lock at its end.
  it("goes on after a refusal in the middle that left Pulumi's lock behind", () =>
    goesOnAfter(() => refuseMidway([hostname()])));

  it("goes on after a refusal in the middle that left no lock", () =>
    goesOnAfter(() => refuseMidway([])));

  async function stopsAt(lock: RegExp): Promise<void> {
    const deployed = await deployStack();
    await expect(destroy()).rejects.toThrow(lock);
    expect(await deployed.workspace.listStacks()).toHaveLength(1);
  }

  it("leaves the lock of another computer that works on the same app (APP-LIFE-514)", () => {
    refuseMidway(["another-computer"]);
    return stopsAt(/currently locked[^]*op@another-computer/);
  });

  it("leaves a lock with this computer's name that is older than the uninstall (APP-LIFE-514)", () => {
    refuseMidway([hostname()], new Date(Date.now() - 60_000));
    return stopsAt(/currently locked[^]*created by op@/);
  });

  it("leaves a lock whose owner it cannot read, beside its own (APP-LIFE-514)", () => {
    refuseMidway([hostname(), "Another Mac"]);
    return stopsAt(/currently locked by 2 lock[^]*op@Another Mac/);
  });

  it("fails while S3 refuses the state, and a repeat then removes the stack", async () => {
    const deployed = await deployStack();
    const readable = pulumi.backend;

    pulumi.waits = false;
    pulumi.backend = await refusingS3(
      "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>",
    );

    const refused = await destroy().then(
      () => "reported as torn down",
      (err: Error) => err.message,
    );
    expect(refused).toMatch(/^Pulumi could not open the stack sktest-app-dice\b/);
    expect(refused).toContain("Run the uninstall again");
    expect(refused).toContain("AccessDenied");

    pulumi.backend = readable;
    expect(await deployed.workspace.listStacks()).toHaveLength(1);
    await destroy();
    expect(await deployed.workspace.listStacks()).toEqual([]);
  });
});
