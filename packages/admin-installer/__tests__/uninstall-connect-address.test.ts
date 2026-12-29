/**
 * The uninstall removes the consent pages' and the sign-in page's own addresses
 * with the cloud data server's role, so it does so before it deletes the role,
 * and keeps the role while something is left (STA-300, CLOUD-SETUP-852,
 * CLOUD-SETUP-871).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);

vi.mock("../src/session", () => ({
  roleChain: vi.fn(async () => ({ accessKeyId: "k", secretAccessKey: "s", sessionToken: "t" })),
  renewing: (open: () => Promise<unknown>) => open,
}));
vi.mock("../src/iam", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  appRoleExists: vi.fn(async () => true),
  attachTempInstallCloudDataServerPolicy: vi.fn(async () => {
    calls.push("attach install policy");
    return false;
  }),
  deleteAppRoleWithPolicies: vi.fn(async () => void calls.push("delete role")),
}));
vi.mock("../src/compute-stack", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pulumiDestroyInline: vi.fn(async () => void calls.push("destroy")),
}));
vi.mock("../src/custom-domain", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  // Without a list of domains, AWS's every certificate of the cloud.
  listDeploymentCertificates: vi.fn(async (opts: { domains?: string[] }) =>
    opts.domains ? [] : ["earlier.example.com", "photos.example.com"],
  ),
  deleteUnusedCertificates: vi.fn(
    async (opts: { release?: { waitMs: number }; keepArns: []; certificates: string[] }) =>
      void calls.push(
        `delete the certificates of ${opts.certificates.join(" and ")} except ` +
          `${opts.keepArns.length}, waiting ${opts.release?.waitMs} ms at most`,
      ),
  ),
}));
vi.mock("../src/app-creds", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  deleteSigningParameters: vi.fn(async () => {}),
}));

import {
  uninstallCloudDataServer,
  type CloudDataServerInstallConfig,
} from "../src/builtin-installs";

const SWEEP =
  "delete the certificates of earlier.example.com and photos.example.com except 0, " +
  "waiting 600000 ms at most";
const uninstall = (left: (string | null)[]) =>
  uninstallCloudDataServer({
    stackPrefix: "sktest",
    region: "us-east-2",
    accountId: "123456789012",
    managerRoleArn: "arn:aws:iam::123456789012:role/manager",
    removeConnectAddress: async () => {
      calls.push("remove address");
      return left.shift()!;
    },
  } as CloudDataServerInstallConfig);

beforeEach(() => {
  calls.length = 0;
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("uninstallCloudDataServer and the consent pages' address", () => {
  it("removes the address first, under a policy that the install's then replaces", async () => {
    await uninstall([null]);
    expect(calls).toEqual([
      "remove address",
      "attach install policy",
      "destroy",
      SWEEP,
      "delete role",
    ]);
  });

  it("tries again after the destroy, before the certificates that an address may hold", async () => {
    await uninstall(["AWS still holds its certificate.", null]);
    expect(calls).toEqual([
      "remove address",
      "attach install policy",
      "destroy",
      "remove address",
      SWEEP,
      "delete role",
    ]);
  });

  it("keeps the role while something is left, and says what", async () => {
    await expect(uninstall(["Still there.", "Still there."])).rejects.toThrow(
      "Still there. If this message returns, delete the rest with " +
        "`scripts/teardown-cloud-data-server.sh --prefix sktest --region us-east-2`.",
    );
    expect(calls).not.toContain("delete role");
    // An address that stays holds its certificate, so a wait for it ends in vain.
    expect(calls).not.toContain(SWEEP);
  });
});
