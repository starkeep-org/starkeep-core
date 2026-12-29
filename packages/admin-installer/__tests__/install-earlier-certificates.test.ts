/**
 * Each install deletes the certificates of the domains that an earlier one
 * left behind, because the sign-in page's own address still held them
 * (STA-300, CLOUD-SETUP-849, CLOUD-SETUP-850).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACMClient,
  DeleteCertificateCommand,
  DescribeCertificateCommand,
  ListCertificatesCommand,
  ListTagsForCertificateCommand,
} from "@aws-sdk/client-acm";
import { mockClient } from "aws-sdk-client-mock";

// No request leaves the process. Only the certificates are under test.
vi.mock("../src/session", () => ({
  roleChain: vi.fn(async () => ({ accessKeyId: "k", secretAccessKey: "s", sessionToken: "t" })),
  renewing: (open: () => Promise<unknown>) => open,
}));
vi.mock("../src/iam", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  createAppRole: vi.fn(),
  attachTempInstallCloudDataServerPolicy: vi.fn(async () => false),
  detachTempInstallCloudDataServerPolicy: vi.fn(),
}));
vi.mock("../src/iam-diagnostics", () => ({
  logAppRoleSnapshot: vi.fn(),
  logCallerIdentity: vi.fn(),
}));
vi.mock("../src/app-sign-in-clients", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  findOrCreateAppSignInClients: vi.fn(async () => ({})),
  configureAppSignInClients: vi.fn(),
}));
vi.mock("../src/app-creds", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  putCloudFrontSigningParameter: vi.fn(),
  putDelegationSigningParameter: vi.fn(),
}));
vi.mock("../src/dsql-schema-init", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  initializeCloudSchema: vi.fn(),
}));
vi.mock("../src/compute-stack", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pulumiUpInline: vi.fn(async () => ({ distributionId: "EOWN" })),
}));

import { installCloudDataServer, type CloudDataServerInstallConfig } from "../src/builtin-installs";
import { attachTempInstallCloudDataServerPolicy } from "../src/iam";

const EARLIER = "photos.example.com";
const arnOf = (domain: string) => `arn:aws:acm:us-east-1:123456789012:certificate/${domain}`;
const acm = mockClient(ACMClient);

const install = (earlierDomains?: string[]) =>
  installCloudDataServer({
    stackPrefix: "sktest",
    region: "us-west-2",
    accountId: "123456789012",
    managerRoleArn: "arn:aws:iam::123456789012:role/manager",
    ...(earlierDomains ? { earlierDomains } : {}),
  } as CloudDataServerInstallConfig);

const deleted = () =>
  acm.commandCalls(DeleteCertificateCommand).map((c) => c.args[0].input.CertificateArn);

beforeEach(() => {
  vi.mocked(attachTempInstallCloudDataServerPolicy).mockClear();
  acm.reset();
  acm.on(ListCertificatesCommand).resolves({
    CertificateSummaryList: [EARLIER, "other.example.com"].map((domain) => ({
      CertificateArn: arnOf(domain),
      DomainName: domain,
      Status: "ISSUED",
    })),
  });
  acm.on(ListTagsForCertificateCommand).resolves({
    Tags: [
      { Key: "starkeep:managed", Value: "true" },
      { Key: "starkeep:stackPrefix", Value: "sktest" },
      { Key: "starkeep:appId", Value: "cloud-data-server" },
    ],
  });
  acm.on(DeleteCertificateCommand).resolves({});
});

describe("the certificates of earlier domains in an install", () => {
  it("go with the first install after AWS released them, on a cloud without a domain too", async () => {
    const { certificatesLeft } = await install([EARLIER]);
    expect(deleted()).toEqual([arnOf(EARLIER)]);
    expect(certificatesLeft).toEqual([]);
    // The role needs the right to delete one.
    expect(vi.mocked(attachTempInstallCloudDataServerPolicy).mock.calls[0]!.at(-1)).toEqual({
      sweepCertificates: true,
    });
  });

  it("stay for the next install while the sign-in page's address holds them", async () => {
    acm
      .on(DeleteCertificateCommand)
      .rejects(Object.assign(new Error("in use"), { name: "ResourceInUseException" }));
    acm.on(DescribeCertificateCommand).resolves({
      Certificate: { InUseBy: ["arn:aws:cloudfront::999999999999:distribution/EAWS"] },
    });
    expect((await install([EARLIER])).certificatesLeft).toEqual([EARLIER]);
  });

  it("are not looked for on a cloud that never had a domain", async () => {
    expect((await install()).certificatesLeft).toEqual([]);
    expect(acm.calls()).toEqual([]);
  });
});
