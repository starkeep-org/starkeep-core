/**
 * The sign-in page's own address, `auth.<domain>` (STA-300), against an AWS
 * account held in memory. The bootstrap of these runs admits no address of the
 * consent pages, so each run works on this part alone. The runs of both parts
 * together have their own tests in `connect-address.test.ts`.
 *
 * Every change of the account is one step. The account checks after each that
 * the parameter never names an address that does not show the page, and neither
 * does a copy of the broker that still holds an earlier value. The account judges
 * each call by the policy that the installer attached.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  ACMClient,
  ListCertificatesCommand,
  ListTagsForCertificateCommand,
} from "@aws-sdk/client-acm";
import {
  CognitoIdentityProviderClient,
  CreateUserPoolDomainCommand,
  DeleteUserPoolDomainCommand,
  DescribeUserPoolDomainCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { DeleteRolePolicyCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import {
  GetHostedZoneCommand,
  ListHostedZonesCommand,
  ListResourceRecordSetsCommand,
  Route53Client,
} from "@aws-sdk/client-route-53";
import {
  DeleteParameterCommand,
  GetParameterCommand,
  ParameterNotFound,
  PutParameterCommand,
  SSMClient,
} from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { parseSignInAddress, SIGN_IN_ADDRESS_SWITCH_WAIT_MS } from "@starkeep/protocol-primitives";
import { named, StrictAws, tagsOf } from "./helpers/strict-aws";

vi.mock("node:dns", () => ({ promises: { resolveNs: async () => ["ns1.example.net"] } }));

const { reconcileConnectAddress } = await import("../src/connect-address");
type Input = Parameters<typeof reconcileConnectAddress>[0];

const acm = mockClient(ACMClient);
const cognito = mockClient(CognitoIdentityProviderClient);
const iam = mockClient(IAMClient);
const route53 = mockClient(Route53Client);
const ssm = mockClient(SSMClient);
const sts = mockClient(STSClient);

const AWS_HOST = "starkeep-123456789012.auth.us-east-2.amazoncognito.com";
const CLOUDFRONT = "d111.cloudfront.net";
const POOL = "us-east-2_pool";
const FIRST = "photos.example.com";
const SECOND = "pics.example.com";
/** Its `auth.` name passes AWS's 63 characters. */
const LONG_DOMAIN = `${"a".repeat(55)}.com`;
const NO_CLOUDFRONT_RIGHT =
  "Insufficient permissions. CloudFront UpdateDistribution permission is required to create a custom domain.";
const auth = (domain: string) => `auth.${domain}`;

interface Cert {
  arn: string;
  domain: string;
  status: string;
  wildcard: boolean;
  prefix: string;
}
interface Address {
  host: string;
  pool: string;
  certificateArn: string;
  target: string;
  status?: string;
}

let world: {
  address: Address | undefined;
  parameter: string | undefined;
  certificates: Cert[];
  policies: Map<string, string>;
};
/** Records at the zone or at another provider: a name to its CNAME's or alias's target. */
let records: Map<string, { type: "A" | "CNAME"; target: string }>;
let zoneInAccount: boolean;
/** Answers of CreateUserPoolDomain before it succeeds. */
let refusals: Error[];
let steps: string[];
let interrupt: (step: number, name: string, done: boolean) => void;
let slept: number;
let ids: number;
let allowDeadAddress: boolean;
/** The parameter's earlier values, each with the time of its end. */
let parameters: { value: string | undefined; endedAt: number }[];

/** Where public DNS leads a name: its own record, or else the wildcard of its domain. */
const leadsTo = (host: string) =>
  records.get(host)?.target ?? records.get(host.replace(/^[^.]+/, "*"))?.target;

/** CloudFront takes the exact name of the address ahead of the wildcard name. */
function showsPage(host: string): boolean {
  const { address } = world;
  if (!address || address.host !== host) return false;
  if (!world.certificates.some((c) => c.arn === address.certificateArn && c.status === "ISSUED"))
    return false;
  return [CLOUDFRONT, address.target].includes(leadsTo(host) ?? "");
}

function expectSignInsToWork(after: string): void {
  if (allowDeadAddress) return;
  const kept = parameters
    .filter((p) => p.endedAt > slept - SIGN_IN_ADDRESS_SWITCH_WAIT_MS)
    .map((p) => p.value);
  for (const value of [...kept, world.parameter]) {
    const host = parseSignInAddress(value ?? "");
    if (host) expect(showsPage(host), `${host} shows the page after ${after}`).toBe(true);
  }
}

function step<T>(name: string, change: () => T): T {
  const number = steps.push(name);
  interrupt(number, name, false);
  const result = change();
  interrupt(number, name, true);
  expectSignInsToWork(name);
  return result;
}

const now = () => Date.now() + slept;
const aws = new StrictAws(() => world.policies.get("temp-domain-addresses"), now);
const need = aws.need.bind(aws);
/** AWS names no limit for the pool's address, so this one is an assumption. */
const limit = (call: string) => aws.limit(call, 8_000);
const POOL_ARN = `arn:aws:cognito-idp:us-east-2:123456789012:userpool/${POOL}`;
const certificateTags = (arn: string) => ({
  "starkeep:managed": "true",
  "starkeep:appId": "cloud-data-server",
  "starkeep:stackPrefix": world.certificates.find((c) => c.arn === arn)?.prefix ?? "",
});

function setParameter(value: string | undefined): void {
  parameters.push({ value: world.parameter, endedAt: slept });
  world.parameter = value;
}

async function probe(host: string, path: string) {
  if (!path.startsWith("/oauth2/authorize?")) return { status: 404, body: "" };
  if (!showsPage(host)) return { status: 403, body: "Bad request" };
  const ours = new URLSearchParams(path.split("?")[1]).get("client_id") === "deviceclient";
  return {
    status: 302,
    body: "",
    location: `https://${host}/${ours && world.address?.pool === POOL ? "login" : "error"}?x=1`,
  };
}

function input(over: Partial<Input> = {}, signIn: Partial<Input["signIn"]> = {}): Input {
  return {
    stackPrefix: "starkeep",
    region: "us-east-2",
    accountId: "123456789012",
    manager: async () => ({
      accessKeyId: "a",
      secretAccessKey: "s",
      sessionToken: "t",
      expiration: new Date(Date.now() + 3_600_000),
    }),
    domain: FIRST,
    gatewayHost: "abc123.execute-api.us-east-2.amazonaws.com",
    cloudfrontDomain: CLOUDFRONT,
    bootstrapCapabilities: ["push", "auth"],
    installedApps: ["photos"],
    setReturnAddress: async () => {},
    signIn: {
      userPoolId: POOL,
      clientId: "deviceclient",
      awsHost: AWS_HOST,
      addressOfPool: async () => (world.address?.pool === POOL ? world.address.host : undefined),
      ...signIn,
    },
    ...over,
  };
}

/** What the operator reads during a run. */
const said = () => vi.mocked(console.log).mock.calls.map(([line]) => String(line));

async function run(
  over: Partial<Input> = {},
  signIn: Partial<Input["signIn"]> = {},
  look: typeof probe = probe,
) {
  aws.nextRun();
  const outcome = await reconcileConnectAddress(input(over, signIn), {
    probe: look,
    leadsTo: async (name, target) => leadsTo(name) === target,
    now,
    sleep: async (ms) => {
      slept += ms;
      expectSignInsToWork(`a wait of ${ms} ms`);
    },
  });
  return outcome.signIn!;
}

const certificate = (domain: string, over: Partial<Cert> = {}): Cert => ({
  arn: `cert-${domain}`,
  domain,
  status: "ISSUED",
  wildcard: true,
  prefix: "starkeep",
  ...over,
});

/** The domain as an install leaves it: a certificate, and records to CloudFront. */
function attach(domain: string): void {
  world.certificates.push(certificate(domain));
  records.set(domain, { type: "A", target: CLOUDFRONT });
  records.set(`*.${domain}`, { type: "A", target: CLOUDFRONT });
}
function detach(domain: string): void {
  records.delete(domain);
  records.delete(`*.${domain}`);
}

function inventory() {
  return {
    address: world.address?.host ?? null,
    parameter: parseSignInAddress(world.parameter ?? ""),
    certificates: world.certificates.map((c) => c.domain),
    policies: [...world.policies.keys()],
  };
}
const complete = (domain: string) => ({
  address: auth(domain),
  parameter: auth(domain),
  certificates: [domain],
  policies: [],
});
const NOTHING_HAPPENS = () => {};

afterEach(() => {
  vi.useRealTimers();
  expect(aws.lacking, "rights that the temporary policy lacks").toEqual([]);
});

beforeEach(() => {
  aws.reset();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  world = { address: undefined, parameter: undefined, certificates: [], policies: new Map() };
  records = new Map();
  zoneInAccount = true;
  refusals = [];
  steps = [];
  interrupt = NOTHING_HAPPENS;
  slept = 0;
  ids = 0;
  allowDeadAddress = false;
  parameters = [];
  attach(FIRST);
  for (const client of [acm, cognito, iam, route53, ssm, sts]) client.reset();

  sts.on(AssumeRoleCommand).callsFake(async () => ({
    Credentials: {
      AccessKeyId: "a",
      SecretAccessKey: "s",
      SessionToken: "t",
      Expiration: new Date(Date.now() + 3_600_000),
    },
  }));
  iam
    .on(PutRolePolicyCommand)
    .callsFake(async (c) =>
      step("attach policy", () => void world.policies.set(c.PolicyName, c.PolicyDocument)),
    );
  iam.on(DeleteRolePolicyCommand).callsFake(async (c) => {
    if (!world.policies.has(c.PolicyName)) throw named("NoSuchEntityException");
    step("detach policy", () => void world.policies.delete(c.PolicyName));
  });

  ssm.on(GetParameterCommand).callsFake(async (c) => {
    const value = c.Name.endsWith("/_sign-in-address") ? world.parameter : undefined;
    if (value === undefined) throw new ParameterNotFound({ message: "none", $metadata: {} });
    return { Parameter: { Value: value } };
  });
  ssm
    .on(PutParameterCommand)
    .callsFake(async (c) => step("name the address", () => setParameter(c.Value)));
  ssm.on(DeleteParameterCommand).callsFake(async () => {
    if (world.parameter === undefined) {
      throw new ParameterNotFound({ message: "none", $metadata: {} });
    }
    step("withdraw the address", () => setParameter(undefined));
  });

  cognito.on(DescribeUserPoolDomainCommand).callsFake(async (c) => {
    need("cognito-idp:DescribeUserPoolDomain", "*");
    const { address } = world;
    if (!address || address.host !== c.Domain) return { DomainDescription: {} };
    return {
      DomainDescription: {
        UserPoolId: address.pool,
        CloudFrontDistribution: address.target,
        Status: address.status ?? "ACTIVE",
        CustomDomainConfig: { CertificateArn: address.certificateArn },
      },
    };
  });
  cognito.on(CreateUserPoolDomainCommand).callsFake(async (c) => {
    limit("CreateUserPoolDomain");
    need("cognito-idp:CreateUserPoolDomain", POOL_ARN);
    const refusal = refusals.shift();
    if (refusal) throw refusal;
    try {
      // AWS makes this call for the role, on a distribution of its own.
      need("cloudfront:UpdateDistribution", "arn:aws:cloudfront::1:distribution/E1", {
        "aws:ViaAWSService": "true",
      });
    } catch {
      throw named("InvalidParameterException", NO_CLOUDFRONT_RIGHT);
    }
    return step("create address", () => {
      expect(world.address, "a pool has one address").toBeUndefined();
      expect(c.ManagedLoginVersion).toBe(2);
      world.address = {
        host: c.Domain,
        pool: c.UserPoolId,
        certificateArn: c.CustomDomainConfig.CertificateArn,
        target: `dauth${++ids}.cloudfront.net`,
      };
      return { CloudFrontDomain: world.address.target };
    });
  });
  cognito.on(DeleteUserPoolDomainCommand).callsFake(async (c) => {
    limit("DeleteUserPoolDomain");
    need("cognito-idp:DeleteUserPoolDomain", POOL_ARN);
    expect(world.address?.host).toBe(c.Domain);
    return step("delete address", () => void (world.address = undefined));
  });

  acm.on(ListCertificatesCommand).callsFake(async () => {
    need("acm:ListCertificates", "*");
    return {
      CertificateSummaryList: world.certificates.map((c) => ({
        CertificateArn: c.arn,
        DomainName: c.domain,
        Status: c.status,
        SubjectAlternativeNameSummaries: [c.domain, ...(c.wildcard ? [`*.${c.domain}`] : [])],
      })),
    };
  });
  acm.on(ListTagsForCertificateCommand).callsFake(async (c) => {
    need("acm:ListTagsForCertificate", c.CertificateArn);
    return {
      Tags: Object.entries(certificateTags(c.CertificateArn)).map(([Key, Value]) => ({
        Key,
        Value,
      })),
    };
  });
  const zone = "arn:aws:route53:::hostedzone/Z1";
  route53.on(ListHostedZonesCommand).callsFake(async () => {
    need("route53:ListHostedZones", "*");
    return {
      HostedZones: zoneInAccount
        ? [{ Id: "/hostedzone/Z1", Name: "example.com.", Config: { PrivateZone: false } }]
        : [],
    };
  });
  route53.on(GetHostedZoneCommand).callsFake(async () => {
    need("route53:GetHostedZone", zone);
    return { DelegationSet: { NameServers: ["ns1.example.net."] } };
  });
  route53.on(ListResourceRecordSetsCommand).callsFake(async (c) => {
    need("route53:ListResourceRecordSets", zone);
    const name = c.StartRecordName.replace("\\052", "*").replace(/\.$/, "");
    const record = records.get(name);
    if (!record) return { ResourceRecordSets: [], IsTruncated: false };
    return {
      ResourceRecordSets: [
        record.type === "A"
          ? { Name: `${name}.`, Type: "A", AliasTarget: { DNSName: `${record.target}.` } }
          : { Name: `${name}.`, Type: "CNAME", ResourceRecords: [{ Value: record.target }] },
      ],
      IsTruncated: false,
    };
  });
});

describe("setup in the account's own zone (CLOUD-SETUP-843)", () => {
  it("brings the sign-in page to auth.<domain> in one run, and writes no record", async () => {
    const before = new Map(records);
    expect(await run()).toEqual({ state: "ready", host: auth(FIRST), leftovers: [] });
    expect(inventory()).toEqual(complete(FIRST));
    expect(steps).toEqual(["attach policy", "create address", "name the address", "detach policy"]);
    expect(records).toEqual(before);
  });

  it("does the same for a domain from before the feature (CLOUD-SETUP-846)", async () => {
    // Nothing but the domain itself tells such a run from a first setup.
    expect((await run({ earlierDomains: [] })).state).toBe("ready");
  });

  it("does the same for a domain with an international ending (CLOUD-SETUP-901)", async () => {
    const domain = "photos.example.xn--p1ai";
    attach(domain);
    expect(await run({ domain })).toMatchObject({ state: "ready", host: auth(domain) });
    expect(parseSignInAddress(world.parameter ?? "")).toBe(auth(domain));
  });

  it("changes nothing in a later run while the page answers", async () => {
    await run();
    steps = [];
    expect((await run()).state).toBe("ready");
    expect(steps).toEqual([]);
  });

  it("does nothing on a cloud without its own domain", async () => {
    expect(await run({ domain: undefined })).toEqual({ state: "off", leftovers: [] });
    expect(steps).toEqual([]);
    expect(cognito.calls()).toHaveLength(0);
  });
});

const STOPS = ["the call fails", "the answer gets lost", "the program ends"] as const;

function stopAt(at: number, how: (typeof STOPS)[number]): void {
  interrupt = (number, _name, done) => {
    if (how === "the program ends" && number > at) throw new Error("the program has ended");
    if (number === at && done === (how !== "the call fails")) {
      throw new Error(`stopped at step ${at}`);
    }
  };
}

async function resumesFromEveryStep(
  attempt: () => ReturnType<typeof run>,
  end: object,
): Promise<string[]> {
  const start = structuredClone(world);
  steps = [];
  parameters = [];
  await attempt();
  expect(inventory()).toEqual(end);
  const all = [...steps];
  for (const how of STOPS) {
    for (let at = 1; at <= all.length; at++) {
      const where = `${how} at step ${at}, ${all[at - 1]}`;
      world = structuredClone(start);
      parameters = [];
      steps = [];
      stopAt(at, how);
      expect(["ready", "waiting", "off"], where).toContain((await attempt()).state);
      interrupt = NOTHING_HAPPENS;
      await attempt();
      expect(inventory(), where).toEqual(end);
    }
  }
  return all;
}

describe("a run that stops anywhere is finished by the next one", () => {
  it("in the setup", async () => {
    await resumesFromEveryStep(() => run(), complete(FIRST));
  });

  it("in a removal, which first sends sign-ins to the AWS address (CLOUD-SETUP-849)", async () => {
    await run();
    const all = await resumesFromEveryStep(
      () => run({ domain: undefined, earlierDomains: [FIRST] }, { uninstall: true }),
      { address: null, parameter: null, certificates: [FIRST], policies: [] },
    );
    expect(all).toEqual([
      "withdraw the address",
      "attach policy",
      "delete address",
      "detach policy",
    ]);
  });

  it("in a change of the domain (CLOUD-SETUP-850)", async () => {
    await run();
    attach(SECOND);
    const all = await resumesFromEveryStep(() => run({ domain: SECOND, earlierDomains: [FIRST] }), {
      ...complete(SECOND),
      certificates: [FIRST, SECOND],
    });
    expect(all).toEqual([
      "withdraw the address",
      "attach policy",
      "delete address",
      "create address",
      "name the address",
      "detach policy",
    ]);
  });
});

describe("a removal and a change", () => {
  it("wait until no broker names the address any more before they delete it", async () => {
    await run();
    slept = 0;
    parameters = [];
    let waited = -1;
    interrupt = (_n, name) => {
      if (name === "delete address") waited = slept;
    };
    await run({ domain: undefined, earlierDomains: [FIRST] });
    expect(waited).toBe(65_000);
  });

  it("wait no second time after an update that withdrew the address before its install", async () => {
    await run();
    slept = 0;
    parameters = [];
    world.parameter = undefined;
    attach(SECOND);
    const changed = await run({ domain: SECOND, earlierDomains: [FIRST] }, { withdrawn: true });
    expect(changed.state).toBe("ready");
    expect(slept).toBe(0);
  });

  it("find the address by the parameter alone", async () => {
    await run();
    expect(await run({ domain: undefined })).toMatchObject({ state: "off", leftovers: [] });
    expect(world.address).toBeUndefined();
  });

  it("leave the certificates to the sweep of the next install", async () => {
    await run();
    attach(SECOND);
    parameters = [];
    slept = 0;
    const changed = await run({ domain: SECOND, earlierDomains: [FIRST] });
    expect(changed).toEqual({ state: "ready", host: auth(SECOND), leftovers: [] });
    expect(world.certificates.map((c) => c.domain)).toEqual([FIRST, SECOND]);
    expect(slept).toBe(65_000);
  });

  it("find the cloud's own address in an uninstall that knows no domain, and no other (CLOUD-SETUP-852)", async () => {
    await run();
    // A run that stopped after the parameter's deletion, on another computer.
    setParameter(undefined);
    const uninstall = () => run({ domain: undefined, earlierDomains: [] }, { uninstall: true });
    world.certificates[0]!.prefix = "another-cloud";
    expect(await uninstall()).toEqual({ state: "off", leftovers: [] });
    expect(world.address?.host).toBe(auth(FIRST));
    world.certificates[0]!.prefix = "starkeep";
    expect(await uninstall()).toEqual({ state: "off", leftovers: [] });
    expect(world.address).toBeUndefined();
    expect(world.policies.size).toBe(0);
  });

  it("never delete an address that the operator gave the pool", async () => {
    const own = { host: "login.example.net", pool: POOL, certificateArn: "x", target: "dx" };
    world.address = own;
    const found = await run({ earlierDomains: [SECOND] });
    expect(found.message).toContain("already has the address login.example.net");
    expect(await run({ domain: undefined, earlierDomains: [SECOND] })).toMatchObject({
      state: "off",
    });
    expect(world.address).toEqual(own);
  });
});

/** The page stays on the AWS address, and the run says why. */
async function stays(why: RegExp, over: Partial<Input> = {}) {
  const found = await run(over);
  expect(found).toMatchObject({ state: "waiting", host: auth(over.domain ?? FIRST) });
  expect(found.message).toMatch(/^The sign-in page stays on starkeep-123456789012\.auth\./);
  expect(found.message).toMatch(why);
  expect(world.parameter).toBeUndefined();
  expect(world.policies.size).toBe(0);
  return found;
}

describe("obstacles keep the page on the AWS address (CLOUD-SETUP-844)", () => {
  it("a page that does not answer within five minutes", async () => {
    // AWS created the address, and its distribution is not ready yet.
    const show = world.certificates[0]!;
    interrupt = (_n, name, done) => {
      if (name === "create address" && done) show.status = "INACTIVE";
    };
    const found = await stays(/does not show the sign-in page yet\. Update again/);
    expect(found.record).toBeUndefined();
    expect(slept).toBe(5 * 60_000);
    expect(said()).toContainEqual(
      expect.stringMatching(/does not show the sign-in page yet\. Waiting for up to 5 minutes/),
    );

    show.status = "ISSUED";
    interrupt = NOTHING_HAPPENS;
    expect((await run()).state).toBe("ready");
  });

  it("a refusal of AWS that lasts", async () => {
    refusals = [named("LimitExceededException", "Too many custom domains in this account")];
    await stays(/AWS refused to create auth\.photos\.example\.com: Too many custom domains/);
    expect((await run()).state).toBe("ready");
  });

  it("a refusal that ends by itself costs only a wait", async () => {
    const noRecord =
      "Custom domain is not a valid subdomain: Was not able to resolve a DNS A record for the parent domain";
    refusals = [noRecord, noRecord].map((m) => named("InvalidParameterException", m));
    expect((await run()).state).toBe("ready");
    expect(slept).toBe(20_000);
    expect(said()).toContainEqual(
      expect.stringMatching(/AWS does not accept auth\.photos.* yet\. Trying for up to 5 minutes/),
    );
  });

  it("CloudFront's missing right, with a new session for each try", async () => {
    vi.useFakeTimers();
    refusals = [1, 2, 3].map(() => named("InvalidParameterException", NO_CLOUDFRONT_RIGHT));
    const late = run();
    await vi.runAllTimersAsync();
    expect((await late).state).toBe("ready");
    expect(sts.commandCalls(AssumeRoleCommand).length).toBeGreaterThanOrEqual(4);

    world.address = undefined;
    world.parameter = undefined;
    refusals = Array.from({ length: 100 }, () =>
      named("InvalidParameterException", NO_CLOUDFRONT_RIGHT),
    );
    const start = Date.now();
    const lasting = stays(/AWS refused to create auth\.photos.*: Insufficient permissions/);
    await vi.runAllTimersAsync();
    await lasting;
    expect(Date.now() - start).toBeLessThanOrEqual(4 * 60_000);
  });

  it("an address that AWS failed to set up, which the run creates again", async () => {
    await run();
    world.address!.status = "FAILED";
    allowDeadAddress = true;
    const show = world.certificates[0]!;
    show.status = "INACTIVE";
    interrupt = (_n, name, done) => {
      if (name === "delete address" && done) show.status = "ISSUED";
    };
    acm.on(ListCertificatesCommand).callsFake(async () => ({
      CertificateSummaryList: [
        {
          CertificateArn: show.arn,
          DomainName: FIRST,
          Status: "ISSUED",
          SubjectAlternativeNameSummaries: [FIRST, `*.${FIRST}`],
        },
      ],
    }));
    steps = [];
    expect((await run()).state).toBe("ready");
    expect(steps).toEqual([
      "withdraw the address",
      "attach policy",
      "delete address",
      "create address",
      "name the address",
      "detach policy",
    ]);
  });

  it("a page that answers no look counts the time of each look", async () => {
    await run();
    parameters = [];
    allowDeadAddress = true;
    world.parameter = undefined;
    slept = 0;
    const silent: typeof probe = async (host, path) => {
      slept += 10_000;
      return { ...(await probe(host, path)), status: 504 };
    };
    await run({}, {}, silent);
    expect(slept).toBeGreaterThanOrEqual(5 * 60_000);
    expect(slept).toBeLessThanOrEqual(5 * 60_000 + 20_000);
  });

  it("a policy that takes effect late, and the limit that the repeated call meets", async () => {
    vi.useFakeTimers();
    const effective = Date.now() + 5_000;
    aws.refuses = (action) =>
      action === "cognito-idp:CreateUserPoolDomain" && Date.now() < effective;
    const running = run();
    await vi.runAllTimersAsync();
    expect(await running).toEqual({ state: "ready", host: auth(FIRST), leftovers: [] });
    expect(Date.now() - effective).toBeLessThan(60_000);
  });

  it.each(["TooManyRequestsException", "ConcurrentModificationException"])(
    "a removal that AWS answers with %s once",
    async (refusal) => {
      await run();
      vi.useFakeTimers();
      parameters = [];
      let refused = false;
      interrupt = (_n, name, done) => {
        if (name !== "delete address" || done || refused) return;
        refused = true;
        throw named(refusal);
      };
      const running = run({ domain: undefined, earlierDomains: [FIRST] });
      await vi.runAllTimersAsync();
      expect(await running).toEqual({ state: "off", leftovers: [] });
      expect([refused, world.address]).toEqual([true, undefined]);
    },
  );

  it("a limit that lasts, which ends the run and not the next one", async () => {
    vi.useFakeTimers();
    refusals = Array.from({ length: 100 }, () => named("TooManyRequestsException"));
    const start = Date.now();
    const running = run();
    await vi.runAllTimersAsync();
    expect((await running).message).toMatch(/is not finished: TooManyRequestsException\. The next/);
    expect(Date.now() - start).toBeGreaterThan(3 * 60_000);
    expect(Date.now() - start).toBeLessThanOrEqual(4 * 60_000);
    expect(world.policies.size).toBe(0);
    vi.useRealTimers();
    refusals = [];
    expect((await run()).state).toBe("ready");
  });

  it("a certificate that does not cover the name", async () => {
    world.certificates = [certificate(FIRST, { wildcard: false })];
    await stays(/certificate does not cover auth\.photos\.example\.com yet/);
    world.certificates = [certificate(FIRST, { status: "PENDING_VALIDATION" })];
    await stays(/certificate does not cover auth\.photos\.example\.com yet/);
    expect(world.address).toBeUndefined();
  });

  it("a bootstrap that predates the address, without a try of its rights", async () => {
    await stays(/starkeep update --platform --bootstrap/, { bootstrapCapabilities: ["push"] });
    expect(steps).toEqual([]);
  });

  it("a bootstrap that lost the capability, with a live address that the run withdraws", async () => {
    await run();
    await stays(/starkeep update --platform --bootstrap/, { bootstrapCapabilities: ["push"] });
    expect(world.address?.host).toBe(auth(FIRST));
  });

  it("another cloud's page at the name", async () => {
    world.address = { host: auth(FIRST), pool: "other", certificateArn: "x", target: "dx" };
    await stays(/Another user pool in AWS already has the address/);
  });

  it("a denied call, and the policy is gone", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      cognito.on(DescribeUserPoolDomainCommand).rejects(named("AccessDeniedException"));
      const running = run();
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      const found = await running;
      expect(found.message).toMatch(/is not finished: AccessDeniedException\. The next update/);
      expect(world.policies.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a name that is in use (CLOUD-SETUP-847)", () => {
  it("keeps a record that the cloud did not create", async () => {
    records.set(auth(FIRST), { type: "CNAME", target: "login.example.net" });
    await stays(/Route53 already has CNAME auth\.photos\.example\.com \(login\.example\.net\)/);
    expect(world.address).toBeUndefined();
    records.delete(auth(FIRST));
    expect((await run()).state).toBe("ready");
  });

  it('keeps an installed app with the id "auth"', async () => {
    await stays(/The installed app "auth" holds auth\.photos/, { installedApps: ["auth"] });
    expect(world.address).toBeUndefined();
  });
});

describe("a domain that cannot carry the address (CLOUD-SETUP-848)", () => {
  it("keeps the page on the AWS address", async () => {
    attach(LONG_DOMAIN);
    await stays(/longer than the 63 characters that AWS allows/, { domain: LONG_DOMAIN });
    expect(steps).toEqual([]);
  });

  it("withdraws the live address when a change brings such a domain", async () => {
    await run();
    attach(LONG_DOMAIN);
    parameters = [];
    await stays(/longer than the 63/, { domain: LONG_DOMAIN, earlierDomains: [FIRST] });
    expect(world.address).toBeUndefined();
  });
});

describe("a domain at another DNS provider", () => {
  beforeEach(() => {
    zoneInAccount = false;
  });

  it("needs no record beside the wildcard record", async () => {
    records.set(`*.${FIRST}`, { type: "CNAME", target: CLOUDFRONT });
    expect((await run()).state).toBe("ready");
  });

  it("shows one CNAME without a wildcard record, and switches once it exists (CLOUD-SETUP-845)", async () => {
    records.delete(`*.${FIRST}`);
    const found = await stays(/Add the record CNAME auth\.photos\.example\.com → dauth1/);
    const record = { name: auth(FIRST), type: "CNAME", value: "dauth1.cloudfront.net" };
    expect(found.record).toEqual(record);
    expect(slept).toBe(0);
    records.set(record.name, { type: "CNAME", target: record.value });
    expect(await run()).toMatchObject({ state: "ready", host: auth(FIRST) });
    expect(world.address?.target).toBe(record.value);
  });

  it("returns the page to the AWS address when the record is gone, and keeps the address (CLOUD-SETUP-851)", async () => {
    await run();
    const address = structuredClone(world.address);
    allowDeadAddress = true;
    records.delete(`*.${FIRST}`);
    steps = [];
    const found = await stays(/Add the record CNAME/);
    expect(steps).toEqual(["withdraw the address", "attach policy", "detach policy"]);
    // The same address again, so a passkey of it returns with the record.
    expect(world.address).toEqual(address);
    records.set(found.record!.name, { type: "CNAME", target: found.record!.value });
    expect((await run()).state).toBe("ready");
  });
});

describe("a zone whose wildcard record leads elsewhere (CLOUD-SETUP-177)", () => {
  it("asks for the CNAME, and accepts it in the zone", async () => {
    records.set(`*.${FIRST}`, { type: "A", target: "other.example.net" });
    const found = await stays(/Add the record CNAME/);
    records.set(found.record!.name, { type: "CNAME", target: found.record!.value });
    expect((await run()).state).toBe("ready");
  });
});

describe("the live check", () => {
  it("does not take the page of an unknown client for this cloud's", async () => {
    const found = await reconcileConnectAddress(input({}, { clientId: "unknown" }), {
      probe,
      leadsTo: async () => false,
      now,
      sleep: async (ms) => void (slept += ms),
    });
    expect(found.signIn!.state).toBe("waiting");
  });

  it("takes a new certificate for the domain, on a new address of the same name", async () => {
    await run();
    allowDeadAddress = true;
    world.certificates = [certificate(FIRST, { arn: "renewed" })];
    expect((await run()).state).toBe("ready");
    expect(world.address?.certificateArn).toBe("renewed");
  });
});
