/**
 * Another build of the cloud data server, such as the one for Android
 * emulators, never deploys to a stack whose own state holds a protected
 * database. Every live cloud has one, so the refusal holds on the stack that
 * the deploy is about to change, whatever its caller checked before.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { StateResource } from "../src/compute-stack";

const cloud = vi.hoisted(() => ({ state: [] as unknown[], reachedDeploy: 0 }));

// No request leaves the process: the roles, the sign-in clients and the
// diagnostics are stand-ins, and the deploy stops after its preflight.
vi.mock("../src/session", () => ({
  roleChain: vi.fn(async () => ({ accessKeyId: "k", secretAccessKey: "s", sessionToken: "t" })),
  renewing: (open: () => Promise<unknown>) => open,
}));
vi.mock("../src/iam", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createAppRole: vi.fn(),
  attachTempInstallCloudDataServerPolicy: vi.fn(async () => false),
}));
vi.mock("../src/iam-diagnostics", () => ({
  logAppRoleSnapshot: vi.fn(),
  logCallerIdentity: vi.fn(),
}));
vi.mock("../src/app-sign-in-clients", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findOrCreateAppSignInClients: vi.fn(async () => ({
    cloudAppsClientId: "cloud-apps",
    mobileAppsClientId: "mobile-apps",
    connectorsClientId: "connectors",
  })),
}));
vi.mock("../src/compute-stack", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pulumiUpInline: vi.fn(async (opts: { preflight(resources: unknown[]): Promise<void> }) => {
    await opts.preflight(cloud.state);
    cloud.reachedDeploy += 1;
    throw new Error("the deploy starts here");
  }),
}));

import { installCloudDataServer, type CloudDataServerInstallConfig } from "../src/builtin-installs";

function database(outputs: Record<string, unknown>): StateResource {
  return {
    urn: "urn:pulumi:sktestother::builtins::aws:dsql/cluster:Cluster::sktestother-db",
    type: "aws:dsql/cluster:Cluster",
    outputs,
  };
}

describe("another build of the cloud data server and the stack's database", () => {
  let dir: string;
  let bundlePath: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "another-build-"));
    bundlePath = join(dir, "emulators.zip");
    writeFileSync(bundlePath, "zip");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    cloud.state = [];
    cloud.reachedDeploy = 0;
  });

  const install = (over: Partial<CloudDataServerInstallConfig>) =>
    installCloudDataServer({
      stackPrefix: "sktestother",
      region: "us-west-2",
      accountId: "123456789012",
      managerRoleArn: "arn:aws:iam::123456789012:role/manager",
      ephemeral: true,
      ...over,
    } as CloudDataServerInstallConfig);

  it("stops before the deploy when the stack's state holds a protected database (APP-DEV-462)", async () => {
    for (const outputs of [{ deletionProtectionEnabled: true }, {}]) {
      cloud.state = [database(outputs)];
      await expect(install({ bundlePath }), JSON.stringify(outputs)).rejects.toThrow(
        "sktestother's database has deletion protection, so it may hold real data. " +
          "Another build of the cloud data server deploys only to a disposable test cloud.",
      );
    }
    expect(cloud.reachedDeploy).toBe(0);
  });

  it("goes on for a test cloud's unprotected database, and for a stack without one", async () => {
    for (const state of [[database({ deletionProtectionEnabled: false })], []]) {
      cloud.state = state;
      await expect(install({ bundlePath })).rejects.toThrow("the deploy starts here");
    }
    expect(cloud.reachedDeploy).toBe(2);
  });

  it("lets the ordinary build reach a live cloud's protected database, as every update does", async () => {
    cloud.state = [database({ deletionProtectionEnabled: true })];
    await expect(install({ ephemeral: false })).rejects.toThrow("the deploy starts here");
    expect(cloud.reachedDeploy).toBe(1);
  });
});
