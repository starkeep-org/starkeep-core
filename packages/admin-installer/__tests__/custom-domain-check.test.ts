/**
 * What Admin's Custom Domain section and `starkeep cloud domain` both ask
 * before and between installs (STA-141): whether a domain may be set, whether
 * a record in the zone stops its setup, and the live check.
 */
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  ACMClient,
  DescribeCertificateCommand,
  ListCertificatesCommand,
} from "@aws-sdk/client-acm";
import { ListResourceRecordSetsCommand, Route53Client } from "@aws-sdk/client-route-53";
import { MAX_STACK_PREFIX_LENGTH } from "@starkeep/aws-bootstrap";

const dns = {
  resolveCname: vi.fn<(name: string) => Promise<string[]>>(),
  resolve4: vi.fn<(name: string) => Promise<string[]>>(),
  reverse: vi.fn<(address: string) => Promise<string[]>>(),
};
vi.mock("node:dns", () => ({ promises: dns }));

/** What each host answers for its public keys. A host without an entry refuses the connection. */
let keysOn: Record<string, string>;
/** Where each host sends a sign-in, for a host that shows a sign-in page. */
let signInOn: Record<string, string>;
let asked: string[];
vi.mock("node:https", () => ({
  request: (options: { host: string; path: string }, onAnswer: (res: EventEmitter) => void) => {
    const req = Object.assign(new EventEmitter(), {
      end: () => {
        asked.push(`https://${options.host}${options.path}`);
        const location = options.path.startsWith("/oauth2/") ? signInOn[options.host] : undefined;
        const body = location ? "" : keysOn[options.host];
        if (body === undefined) return req.emit("error", new Error("ECONNREFUSED"));
        const res = Object.assign(new EventEmitter(), {
          statusCode: location ? 302 : 200,
          headers: location ? { location } : {},
          setEncoding() {},
        });
        onAnswer(res);
        res.emit("data", body);
        res.emit("end");
      },
    });
    return req;
  },
}));

const { checkCustomDomain, customDomainSetRefusal, setUpBlockers, setUpBlockersRefusal } =
  await import("../src/custom-domain");

const acm = mockClient(ACMClient);
const route53 = mockClient(Route53Client);
const CREDS = {
  accessKeyId: "a",
  secretAccessKey: "s",
  sessionToken: "t",
  expiration: new Date(0),
};
const OWN = "d1.cloudfront.net";

beforeEach(() => {
  acm.reset();
  route53.reset();
  dns.resolveCname.mockReset().mockRejectedValue(new Error("ENODATA"));
  dns.resolve4.mockReset().mockRejectedValue(new Error("ENOTFOUND"));
  dns.reverse.mockReset();
  keysOn = {};
  signInOn = {};
  asked = [];
});

describe("customDomainSetRefusal (CLOUD-SETUP-182)", () => {
  // 172 characters: one fits the role's quota on its own, two do not.
  const long = (c: string) => `${c.repeat(63)}.${c.repeat(63)}.${c.repeat(40)}.com`;

  it("allows a domain that fits, with nothing in its way", () => {
    expect(customDomainSetRefusal({ stackPrefix: "sk" }, "photos.example.com", "us-east-2")).toBe(
      null,
    );
  });

  it("refuses a new domain while a failed attempt at another waits", () => {
    expect(
      customDomainSetRefusal(
        { stackPrefix: "sk", customDomainAttempted: "photos.example.com" },
        "pics.example.com",
        "us-east-2",
      ),
    ).toBe(
      "An install for photos.example.com failed and may have left records behind. " +
        "Remove photos.example.com and update the cloud, then set another domain.",
    );
  });

  it("refuses a domain too long for the role's policy quota on its own", () => {
    const domain = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(55)}.com`;
    const prefix = "x".repeat(MAX_STACK_PREFIX_LENGTH);
    expect(customDomainSetRefusal({ stackPrefix: prefix }, domain, "ap-southeast-2")).toBe(
      `${domain} is too long: the install's permissions for it would not fit IAM's ` +
        "inline-policy quota. Choose a shorter domain.",
    );
  });

  it("names the domains the next install must still clean up when they push the grants over", () => {
    const refusal = customDomainSetRefusal(
      {
        stackPrefix: "x".repeat(MAX_STACK_PREFIX_LENGTH),
        customDomainStatus: {
          name: long("a"),
          mode: "route53",
          status: "active",
          aliasTarget: OWN,
        },
      },
      long("b"),
      "us-east-2",
    );
    expect(refusal).toContain(`does not fit beside ${long("a")}`);
  });

  it("skips the quota without a stack prefix or a region", () => {
    const domain = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(55)}.com`;
    expect(customDomainSetRefusal({}, domain, "us-east-2")).toBe(null);
    expect(
      customDomainSetRefusal(
        { stackPrefix: "x".repeat(MAX_STACK_PREFIX_LENGTH) },
        domain,
        undefined,
      ),
    ).toBe(null);
  });
});

describe("setUpBlockers (CLOUD-SETUP-186)", () => {
  const blockers = () =>
    setUpBlockers({
      domain: "photos.example.com",
      hostedZoneId: "Z1",
      cloudfrontDomain: OWN,
      creds: CREDS,
    });

  it("names a record at the domain or its wildcard name that the cloud did not create", async () => {
    route53.on(ListResourceRecordSetsCommand).callsFake((input: { StartRecordName: string }) => ({
      ResourceRecordSets:
        input.StartRecordName === "\\052.photos.example.com."
          ? [
              {
                Name: "\\052.photos.example.com.",
                Type: "CNAME",
                TTL: 60,
                ResourceRecords: [{ Value: "other.example.net" }],
              },
            ]
          : [
              {
                Name: "photos.example.com.",
                Type: "A",
                AliasTarget: {
                  DNSName: `${OWN}.`,
                  HostedZoneId: "Z2",
                  EvaluateTargetHealth: false,
                },
              },
            ],
      IsTruncated: false,
    }));
    const found = await blockers();
    // The alias to this deployment's own distribution belongs to the stack.
    expect(found).toEqual(["CNAME *.photos.example.com (other.example.net)"]);
    expect(setUpBlockersRefusal("photos.example.com", found!)).toBe(
      "Route53 already has CNAME *.photos.example.com (other.example.net), which the cloud did " +
        "not create. Remove it, then set up photos.example.com.",
    );
  });

  it("finds nothing in an empty zone", async () => {
    route53
      .on(ListResourceRecordSetsCommand)
      .resolves({ ResourceRecordSets: [], IsTruncated: false });
    expect(await blockers()).toEqual([]);
  });

  it("answers null when the admin's role cannot read the zone's records yet", async () => {
    route53
      .on(ListResourceRecordSetsCommand)
      .rejects(Object.assign(new Error("not authorized"), { name: "AccessDenied" }));
    expect(await blockers()).toBe(null);
  });

  it("throws any other failure", async () => {
    route53.on(ListResourceRecordSetsCommand).rejects(new Error("throttled"));
    await expect(blockers()).rejects.toThrow("throttled");
  });
});

describe("checkCustomDomain", () => {
  const external = {
    name: "photos.example.org",
    mode: "external" as const,
    status: "pending-validation" as const,
    certificateArn: "arn:aws:acm:us-east-1:1:certificate/c",
    aliasTarget: OWN,
  };

  it("reads the certificate in us-east-1, and the domain and its wildcard name through DNS", async () => {
    acm.on(DescribeCertificateCommand).resolves({ Certificate: { Status: "PENDING_VALIDATION" } });
    dns.resolveCname.mockImplementation(async (name) => {
      if (name === "photos.example.org") return [`${OWN}.`];
      throw new Error("ENODATA");
    });
    expect(await checkCustomDomain(external, CREDS)).toEqual({
      certificateStatus: "PENDING_VALIDATION",
      pointsAtDistribution: true,
      wildcardPointsAtDistribution: false,
    });
    const call = acm.commandCalls(DescribeCertificateCommand)[0]!;
    expect(await call.thisValue.config.region()).toBe("us-east-1");
    expect(dns.resolveCname).toHaveBeenCalledWith("starkeep-wildcard-check.photos.example.org");
  });

  it("reports the best state among certificates that add the wildcard name to a domain from before own addresses (CLOUD-SETUP-178)", async () => {
    acm.on(DescribeCertificateCommand).resolves({ Certificate: { Status: "ISSUED" } });
    acm.on(ListCertificatesCommand).resolves({
      CertificateSummaryList: [
        { DomainName: "photos.example.org", Status: "ISSUED" },
        {
          DomainName: "photos.example.org",
          Status: "VALIDATION_TIMED_OUT",
          SubjectAlternativeNameSummaries: ["photos.example.org", "*.photos.example.org"],
        },
        {
          DomainName: "photos.example.org",
          Status: "ISSUED",
          SubjectAlternativeNameSummaries: ["photos.example.org", "*.photos.example.org"],
        },
      ],
    });
    const check = await checkCustomDomain(
      { ...external, status: "active", wildcard: false },
      CREDS,
    );
    expect(check.wildcardCertificateStatus).toBe("ISSUED");
  });

  it("reports no wildcard certificate when none was requested yet", async () => {
    acm.on(DescribeCertificateCommand).resolves({ Certificate: { Status: "ISSUED" } });
    acm.on(ListCertificatesCommand).resolves({ CertificateSummaryList: [] });
    const check = await checkCustomDomain(
      { ...external, status: "active", wildcard: false },
      CREDS,
    );
    expect(check.wildcardCertificateStatus).toBeUndefined();
  });

  it("looks for no wildcard certificate once the attached one covers the wildcard name", async () => {
    acm.on(DescribeCertificateCommand).resolves({ Certificate: { Status: "ISSUED" } });
    await checkCustomDomain({ ...external, status: "active", wildcard: true }, CREDS);
    expect(acm.commandCalls(ListCertificatesCommand)).toHaveLength(0);
  });

  describe("the sign-in page's own address (CLOUD-SETUP-851)", () => {
    const host = "auth.photos.example.org";
    const check = async (config: { deviceUserPoolClientId?: string } = {}) =>
      (
        await checkCustomDomain({ ...external, certificateArn: undefined }, CREDS, {
          deviceUserPoolClientId: "device-client",
          connectAddress: {
            state: "off",
            domains: [external.name],
            signIn: { state: "ready", host },
          },
          ...config,
        })
      ).signInAnswers;

    it("answers when the page accepts this cloud's client", async () => {
      signInOn = { [host]: `https://${host}/login?client_id=device-client` };
      expect(await check()).toBe(true);
      expect(new URL(asked[0]!).searchParams.get("client_id")).toBe("device-client");
    });

    it("does not answer when the name is gone, or shows another page", async () => {
      expect(await check()).toBe(false);
      signInOn = { [host]: `https://${host}/error?error=invalid_client` };
      expect(await check()).toBe(false);
      signInOn = { [host]: "https://photos.example.org/login" };
      expect(await check()).toBe(false);
    });

    it("is not asked on a cloud whose update never worked on it", async () => {
      const found = await checkCustomDomain({ ...external, certificateArn: undefined }, CREDS, {
        deviceUserPoolClientId: "device-client",
      });
      expect(found).not.toHaveProperty("signInAnswers");
      expect(asked).toEqual([]);
    });
  });

  describe("the consent pages' own address (CLOUD-SETUP-870)", () => {
    const host = "connect.photos.example.org";
    const gateway = "gw.execute-api.us-east-2.amazonaws.com";
    const keys = (kid: string) => JSON.stringify({ keys: [{ kid }] });
    const answers = async (state: "ready" | "waiting" = "ready") =>
      (
        await checkCustomDomain({ ...external, certificateArn: undefined }, CREDS, {
          apiGatewayUrl: `https://${gateway}`,
          connectAddress: { state, host, domains: [external.name] },
        })
      ).connectAnswers;

    it("answers when both names serve the same keys", async () => {
      keysOn = { [host]: keys("mine"), [gateway]: keys("mine") };
      expect(await answers()).toBe(true);
      expect(await answers("waiting")).toBe(true);
    });

    it("does not answer when the name is gone or leads to another cloud", async () => {
      keysOn = { [gateway]: keys("mine") };
      expect(await answers()).toBe(false);
      keysOn = { [host]: keys("other"), [gateway]: keys("mine") };
      expect(await answers()).toBe(false);
      keysOn = {};
      expect(await answers()).toBe(false);
    });
  });

  describe("a Route53 domain whose wildcard name someone else's record held (CLOUD-SETUP-177)", () => {
    const route53Status = {
      name: "photos.example.com",
      mode: "route53" as const,
      status: "active" as const,
      hostedZoneId: "Z1",
      aliasTarget: OWN,
      wildcard: false,
      wildcardRecord: "CNAME *.photos.example.com (other.example.net)",
    };

    it("names the record while it is still there", async () => {
      route53.on(ListResourceRecordSetsCommand).resolves({
        ResourceRecordSets: [
          {
            Name: "\\052.photos.example.com.",
            Type: "CNAME",
            TTL: 60,
            ResourceRecords: [{ Value: "other.example.net" }],
          },
        ],
        IsTruncated: false,
      });
      expect((await checkCustomDomain(route53Status, CREDS)).wildcardRecordNow).toBe(
        "CNAME *.photos.example.com (other.example.net)",
      );
    });

    it("answers null once the record is gone", async () => {
      route53
        .on(ListResourceRecordSetsCommand)
        .resolves({ ResourceRecordSets: [], IsTruncated: false });
      expect((await checkCustomDomain(route53Status, CREDS)).wildcardRecordNow).toBe(null);
    });

    it("leaves it unknown when the admin's role cannot read the zone's records yet", async () => {
      route53
        .on(ListResourceRecordSetsCommand)
        .rejects(Object.assign(new Error("no"), { name: "AccessDenied" }));
      expect("wildcardRecordNow" in (await checkCustomDomain(route53Status, CREDS))).toBe(false);
    });
  });
});
