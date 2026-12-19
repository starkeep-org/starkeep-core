/**
 * /api/custom-domain — setting the cloud's custom domain, and "Check now".
 *
 * The install acts on whatever the config names, so the route checks the name
 * before it writes: a mistyped domain must stop here, not after the install has
 * attached a temp policy and waited out its propagation. "Check now" reads the
 * certificate as the signed-in operator, whose admin-app role holds the read.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mockClient } from "aws-sdk-client-mock";
import {
  ACMClient,
  DescribeCertificateCommand,
  ListCertificatesCommand,
} from "@aws-sdk/client-acm";
import { MAX_STACK_PREFIX_LENGTH } from "@starkeep/aws-bootstrap";
import { jsonRequest, makeDataDir, writeAdminConfig } from "./helpers";
import { signInFake, signOutFake } from "./fake-admin-session";
vi.mock("@starkeep/operator/admin-session", async (original) =>
  (await import("./fake-admin-session")).fakeAdminSessionModule(await original()),
);

const dnsMock = {
  resolveCname: vi.fn<(name: string) => Promise<string[]>>(),
  resolve4: vi.fn<(name: string) => Promise<string[]>>(),
  reverse: vi.fn<(address: string) => Promise<string[]>>(),
};
vi.mock("node:dns", () => ({ promises: dnsMock }));

/** A DNS error shaped like Node's: the `code` names the answer, as in `queryCname ENODATA`. */
function dnsError(code: "ENODATA" | "ENOTFOUND"): NodeJS.ErrnoException {
  return Object.assign(new Error(`query ${code}`), { code });
}

const findHostedZone = vi.fn();
const setUpBlockers = vi.fn();
vi.mock("@starkeep/admin-installer/custom-domain", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@starkeep/admin-installer/custom-domain")>()),
  findHostedZone,
  setUpBlockers,
}));

const acm = mockClient(ACMClient);

let route: typeof import("../src/routes/custom-domain");
let dataDir: string;

beforeAll(async () => {
  dataDir = makeDataDir();
  process.env.STARKEEP_DIR = dataDir;
  route = await import("../src/routes/custom-domain");
});

beforeEach(() => {
  acm.reset();
  acm.on(ListCertificatesCommand).resolves({ CertificateSummaryList: [] });
  findHostedZone.mockReset();
  setUpBlockers.mockReset();
  setUpBlockers.mockResolvedValue([]);
  dnsMock.resolveCname.mockReset();
  dnsMock.resolve4.mockReset();
  dnsMock.reverse.mockReset();
  writeAdminConfig(dataDir, { stackPrefix: "sk", userPoolId: "us-east-2_x" });
});

const onDisk = () =>
  JSON.parse(readFileSync(join(dataDir, "config.json"), "utf-8")) as Record<string, unknown>;

describe("PUT", () => {
  it("writes the domain in the form the install compares against", async () => {
    const res = await route.PUT(
      jsonRequest("/api/custom-domain", { domain: " Photos.Example.com. " }, "PUT"),
    );
    expect(res.status).toBe(200);
    expect(onDisk().customDomain).toBe("photos.example.com");
    expect(onDisk().stackPrefix).toBe("sk");
  });

  it("refuses a name the cloud could not answer on, and writes nothing", async () => {
    const res = await route.PUT(
      jsonRequest("/api/custom-domain", { domain: "*.example.com" }, "PUT"),
    );
    expect(res.status).toBe(400);
    expect(onDisk().customDomain).toBeUndefined();
  });

  it("refuses a domain whose grants would overflow the role's policy quota", async () => {
    // A change of domain names both, and two names this long cannot fit
    // beside the longest stack prefix, which the policies name throughout.
    // 172 characters: one fits, beside the wildcard name's grant (STA-95)
    // and the notice grants (STA-353); two do not.
    const long = (c: string) => `${c.repeat(63)}.${c.repeat(63)}.${c.repeat(40)}.com`;
    writeAdminConfig(dataDir, {
      stackPrefix: "x".repeat(MAX_STACK_PREFIX_LENGTH),
      userPoolId: "us-east-2_x",
      customDomainStatus: {
        name: long("a"),
        mode: "route53",
        status: "active",
        aliasTarget: "d1.cloudfront.net",
      },
    });
    const res = await route.PUT(jsonRequest("/api/custom-domain", { domain: long("b") }, "PUT"));
    expect(res.status).toBe(400);
    const { error } = (await res.json()) as { error: string };
    expect(error).toMatch(/quota/);
    // The new name fits alone; the old one, whose records the install must
    // still delete, pushes the grants over.
    expect(error).toContain(`does not fit beside ${long("a")}`);
    expect(onDisk().customDomain).toBeUndefined();
  });

  describe("after a failed attempt at another domain", () => {
    beforeEach(() => {
      writeAdminConfig(dataDir, {
        stackPrefix: "sk",
        userPoolId: "us-east-2_x",
        customDomain: "failed.example.com",
        customDomainAttempted: "failed.example.com",
      });
    });

    it("refuses a new domain until the attempt is cleaned up", async () => {
      const res = await route.PUT(
        jsonRequest("/api/custom-domain", { domain: "new.example.com" }, "PUT"),
      );
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(
        "An install for failed.example.com failed",
      );
      expect(onDisk().customDomain).toBe("failed.example.com");
    });

    it("allows a retry of the same domain, and clearing it", async () => {
      expect(
        (
          await route.PUT(
            jsonRequest("/api/custom-domain", { domain: "failed.example.com" }, "PUT"),
          )
        ).status,
      ).toBe(200);
      expect(
        (await route.PUT(jsonRequest("/api/custom-domain", { domain: null }, "PUT"))).status,
      ).toBe(200);
      expect("customDomain" in onDisk()).toBe(false);
    });

    it("allows a new domain when the last install's status covers the attempt", async () => {
      writeAdminConfig(dataDir, {
        stackPrefix: "sk",
        userPoolId: "us-east-2_x",
        customDomainAttempted: "old.example.com",
        customDomainStatus: {
          name: "old.example.com",
          mode: "route53",
          status: "active",
          aliasTarget: "d1.cloudfront.net",
        },
      });
      const res = await route.PUT(
        jsonRequest("/api/custom-domain", { domain: "new.example.com" }, "PUT"),
      );
      expect(res.status).toBe(200);
    });
  });

  it("clears the domain", async () => {
    writeAdminConfig(dataDir, { stackPrefix: "sk", customDomain: "photos.example.com" });
    const res = await route.PUT(jsonRequest("/api/custom-domain", { domain: null }, "PUT"));
    expect(res.status).toBe(200);
    expect("customDomain" in onDisk()).toBe(false);
  });

  it("refuses another site's page", async () => {
    const res = await route.PUT(
      jsonRequest("/api/custom-domain", { domain: "x.example.com" }, "PUT", "https://evil.example"),
    );
    expect(res.status).toBe(403);
    expect(onDisk().customDomain).toBeUndefined();
  });
});

describe("POST /check", () => {
  const status = {
    name: "photos.example.com",
    mode: "external",
    status: "pending-validation",
    certificateArn: "arn:aws:acm:us-east-1:1:certificate/c",
    aliasTarget: "d1.cloudfront.net",
  };

  it("reads the certificate's status in us-east-1 with the operator's credentials", async () => {
    writeAdminConfig(dataDir, { stackPrefix: "sk", customDomainStatus: status });
    acm.on(DescribeCertificateCommand).resolves({ Certificate: { Status: "ISSUED" } });
    dnsMock.resolveCname.mockRejectedValue(dnsError("ENODATA"));
    dnsMock.resolve4.mockRejectedValue(dnsError("ENOTFOUND"));

    const res = await route.CHECK(jsonRequest("/api/custom-domain/check", {}));

    expect(await res.json()).toEqual({
      certificateStatus: "ISSUED",
      pointsAtDistribution: false,
      wildcardPointsAtDistribution: false,
    });
    const call = acm.commandCalls(DescribeCertificateCommand)[0]!;
    expect(call.args[0].input).toEqual({ CertificateArn: status.certificateArn });
    expect(await call.thisValue.config.region()).toBe("us-east-1");
  });

  it("finds a CNAME to the distribution", async () => {
    writeAdminConfig(dataDir, {
      stackPrefix: "sk",
      customDomainStatus: { ...status, status: "active" },
    });
    acm.on(DescribeCertificateCommand).resolves({ Certificate: { Status: "ISSUED" } });
    dnsMock.resolveCname.mockResolvedValue(["D1.cloudfront.net."]);

    const res = await route.CHECK(jsonRequest("/api/custom-domain/check", {}));
    expect(((await res.json()) as { pointsAtDistribution: boolean }).pointsAtDistribution).toBe(
      true,
    );
  });

  it("checks the wildcard name through a name under the domain that no app owns", async () => {
    writeAdminConfig(dataDir, {
      stackPrefix: "sk",
      customDomainStatus: { ...status, status: "active" },
    });
    acm.on(DescribeCertificateCommand).resolves({ Certificate: { Status: "ISSUED" } });
    dnsMock.resolveCname.mockImplementation(async (name: string) =>
      name === "starkeep-wildcard-check.photos.example.com" ? ["d1.cloudfront.net."] : [],
    );

    const res = await route.CHECK(jsonRequest("/api/custom-domain/check", {}));
    expect(await res.json()).toMatchObject({
      pointsAtDistribution: false,
      wildcardPointsAtDistribution: true,
    });
  });

  it("accepts a flattened record whose addresses are CloudFront edges", async () => {
    writeAdminConfig(dataDir, {
      stackPrefix: "sk",
      customDomainStatus: { ...status, status: "active" },
    });
    acm.on(DescribeCertificateCommand).resolves({ Certificate: { Status: "ISSUED" } });
    dnsMock.resolveCname.mockRejectedValue(dnsError("ENODATA"));
    dnsMock.resolve4.mockResolvedValue(["13.32.164.46"]);
    dnsMock.reverse.mockResolvedValue(["server-13-32-164-46.ord58.r.cloudfront.net."]);

    const res = await route.CHECK(jsonRequest("/api/custom-domain/check", {}));
    expect(((await res.json()) as { pointsAtDistribution: boolean }).pointsAtDistribution).toBe(
      true,
    );
  });

  it("reads the state of the certificate that adds the wildcard name to a domain from before own addresses (CLOUD-SETUP-178)", async () => {
    writeAdminConfig(dataDir, {
      stackPrefix: "sk",
      customDomainStatus: { ...status, status: "active", wildcard: false },
    });
    acm.on(DescribeCertificateCommand).resolves({ Certificate: { Status: "ISSUED" } });
    acm.on(ListCertificatesCommand).resolves({
      CertificateSummaryList: [
        { CertificateArn: "old", DomainName: "photos.example.com", Status: "ISSUED" },
        {
          CertificateArn: "new",
          DomainName: "photos.example.com",
          Status: "PENDING_VALIDATION",
          SubjectAlternativeNameSummaries: ["photos.example.com", "*.photos.example.com"],
        },
        {
          CertificateArn: "other",
          DomainName: "pics.example.com",
          Status: "ISSUED",
          SubjectAlternativeNameSummaries: ["pics.example.com", "*.pics.example.com"],
        },
      ],
    });
    dnsMock.resolveCname.mockResolvedValue(["d1.cloudfront.net."]);

    const res = await route.CHECK(jsonRequest("/api/custom-domain/check", {}));
    expect(await res.json()).toMatchObject({
      certificateStatus: "ISSUED",
      wildcardCertificateStatus: "PENDING_VALIDATION",
    });
  });

  it("refuses another site's page", async () => {
    const crossSite = await route.CHECK(
      jsonRequest("/api/custom-domain/check", {}, "POST", "https://evil.example"),
    );
    expect(crossSite.status).toBe(403);
  });

  it("says so when no install has acted on a domain", async () => {
    const res = await route.CHECK(jsonRequest("/api/custom-domain/check", {}));
    expect(res.status).toBe(400);
  });
});

describe("POST /zone", () => {
  const zone = (domain: unknown) => route.ZONE(jsonRequest("/api/custom-domain/zone", { domain }));

  it("names the account's zone for the domain, found with the operator's credentials", async () => {
    findHostedZone.mockResolvedValue({ id: "Z1", name: "example.com" });
    const res = await zone(" Photos.Example.com ");
    expect(await res.json()).toEqual({ domain: "photos.example.com", zone: "example.com" });
    expect(findHostedZone).toHaveBeenCalledWith(
      "photos.example.com",
      expect.objectContaining({ accessKeyId: "AKIAFAKEADMIN", sessionToken: "fake-session-token" }),
    );
  });

  it("refuses a record in the zone that the cloud did not create, before anything is saved (CLOUD-SETUP-186)", async () => {
    writeAdminConfig(dataDir, {
      stackPrefix: "sk",
      userPoolId: "us-east-2_x",
      cloudfrontDomain: "d1.cloudfront.net",
    });
    findHostedZone.mockResolvedValue({ id: "Z1", name: "example.com" });
    setUpBlockers.mockResolvedValue(["CNAME *.photos.example.com (other.example.net)"]);
    const res = await zone("photos.example.com");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Route53 already has CNAME *.photos.example.com (other.example.net), which the cloud " +
        "did not create. Remove it, then set up photos.example.com.",
    );
    expect(setUpBlockers).toHaveBeenCalledWith(
      expect.objectContaining({
        domain: "photos.example.com",
        hostedZoneId: "Z1",
        cloudfrontDomain: "d1.cloudfront.net",
      }),
    );
    expect(onDisk().customDomain).toBeUndefined();
  });

  it("names the zone when the admin's role cannot read its records yet", async () => {
    findHostedZone.mockResolvedValue({ id: "Z1", name: "example.com" });
    setUpBlockers.mockResolvedValue(null);
    expect(await (await zone("photos.example.com")).json()).toEqual({
      domain: "photos.example.com",
      zone: "example.com",
    });
  });

  it("reports no zone for a domain hosted elsewhere", async () => {
    findHostedZone.mockResolvedValue(null);
    expect(await (await zone("photos.example.com")).json()).toEqual({
      domain: "photos.example.com",
      zone: null,
    });
  });

  it("refuses an invalid name before it reads Route53", async () => {
    const res = await zone("*.example.com");
    expect(res.status).toBe(400);
    expect(findHostedZone).not.toHaveBeenCalled();
  });

  it("refuses a new domain while a failed attempt waits, before it reads Route53", async () => {
    writeAdminConfig(dataDir, {
      stackPrefix: "sk",
      userPoolId: "us-east-2_x",
      customDomainAttempted: "failed.example.com",
    });
    const res = await zone("photos.example.com");
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("failed.example.com");
    expect(findHostedZone).not.toHaveBeenCalled();
  });

  it("refuses a malformed body and another site's page", async () => {
    const malformed = await route.ZONE(jsonRequest("/api/custom-domain/zone", "not json"));
    expect(malformed.status).toBe(400);
    const crossSite = await route.ZONE(
      jsonRequest(
        "/api/custom-domain/zone",
        { domain: "photos.example.com" },
        "POST",
        "https://evil.example",
      ),
    );
    expect(crossSite.status).toBe(403);
    expect(findHostedZone).not.toHaveBeenCalled();
  });

  it("reports a failed Route53 read", async () => {
    findHostedZone.mockRejectedValue(new Error("AccessDenied"));
    const res = await zone("photos.example.com");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toMatch(/AccessDenied/);
  });
});

describe("without an admin session", () => {
  it("answers 401 NOT_SIGNED_IN to a check and a zone lookup", async () => {
    signOutFake();
    try {
      const check = await route.CHECK(jsonRequest("/api/custom-domain/check", {}));
      expect(check.status).toBe(401);
      expect(await check.json()).toMatchObject({ code: "NOT_SIGNED_IN" });
      const zone = await route.ZONE(
        jsonRequest("/api/custom-domain/zone", { domain: "photos.example.com" }),
      );
      expect(zone.status).toBe(401);
    } finally {
      signInFake();
    }
  });
});
