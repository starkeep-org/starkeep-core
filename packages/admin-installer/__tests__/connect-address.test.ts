/**
 * The consent pages' own address, `connect.<domain>` (STA-300), against an AWS
 * account held in memory. The account answers a request for the address only
 * when every part of it exists: the record, the name, its mapping, the API's
 * route, integration and stage, and the function's permission.
 *
 * Every change of the account is one step. The account checks after each that
 * the parameter never names an address that does not answer, and that a
 * member's link leads to a page whichever recent value each copy of the broker
 * holds, so a link works at every moment of a run.
 *
 * The account judges each call by the policy that the installer attached, and
 * it limits the calls on a domain name as AWS does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  ACMClient,
  DeleteCertificateCommand,
  DescribeCertificateCommand,
  ListCertificatesCommand,
  ListTagsForCertificateCommand,
  RequestCertificateCommand,
} from "@aws-sdk/client-acm";
import {
  ApiGatewayV2Client,
  CreateApiCommand,
  CreateApiMappingCommand,
  CreateDomainNameCommand,
  CreateIntegrationCommand,
  CreateRouteCommand,
  CreateStageCommand,
  DeleteApiCommand,
  DeleteApiMappingCommand,
  DeleteDomainNameCommand,
  GetApiMappingsCommand,
  GetApisCommand,
  GetDomainNamesCommand,
  GetIntegrationsCommand,
  GetRoutesCommand,
  GetStagesCommand,
  UpdateDomainNameCommand,
} from "@aws-sdk/client-apigatewayv2";
import { DeleteRolePolicyCommand, IAMClient, PutRolePolicyCommand } from "@aws-sdk/client-iam";
import {
  AddPermissionCommand,
  LambdaClient,
  RemovePermissionCommand,
} from "@aws-sdk/client-lambda";
import {
  ChangeResourceRecordSetsCommand,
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
import {
  CognitoIdentityProviderClient,
  CreateUserPoolDomainCommand,
  DeleteUserPoolDomainCommand,
  DescribeUserPoolDomainCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { CONNECT_ADDRESS_SWITCH_WAIT_MS, parseConnectAddress } from "@starkeep/protocol-primitives";

import { named, StrictAws, tagsOf } from "./helpers/strict-aws";

const resolveNs = vi.hoisted(() => vi.fn(async (): Promise<string[]> => []));
vi.mock("node:dns", () => ({ promises: { resolveNs } }));

const { reconcileConnectAddress } = await import("../src/connect-address");
const { attachTempInstallCloudDataServerPolicy, attachTempMoveObjectsPolicy } =
  await import("../src/iam");
type Input = Parameters<typeof reconcileConnectAddress>[0];

const acm = mockClient(ACMClient);
const gateway = mockClient(ApiGatewayV2Client);
const iam = mockClient(IAMClient);
const lambda = mockClient(LambdaClient);
const route53 = mockClient(Route53Client);
const ssm = mockClient(SSMClient);
const sts = mockClient(STSClient);

const GATEWAY = "abc123.execute-api.us-east-2.amazonaws.com";
const CLOUDFRONT = "d111.cloudfront.net";
const FIRST = "photos.example.com";
const SECOND = "pics.example.com";
const KEYS = JSON.stringify({ keys: [{ kid: "k1" }] });
const PARAMETER = "/starkeep/app-creds/_connect-address";
const OWN = { "starkeep:appId": "connect-address", "starkeep:stackPrefix": "starkeep" };

type Tags = Record<string, string>;
interface Cert {
  arn: string;
  domain: string;
  status: string;
  tags: Tags;
}
interface GatewayApi {
  id: string;
  tags: Tags;
  integrations: { IntegrationId: string; IntegrationUri: string }[];
  routes: { RouteKey: string; Target: string }[];
  stages: string[];
}
interface Name {
  host: string;
  tags: Tags;
  certificateArn: string;
  target: string;
  mappings: { ApiMappingId: string; ApiId: string }[];
}

/** The account. */
let world: {
  certificates: Cert[];
  apis: GatewayApi[];
  names: Name[];
  /** Host name to alias target, in the account's zone or at another provider. */
  records: Map<string, string>;
  permissions: Set<string>;
  policies: Map<string, string>;
  parameter: string | undefined;
  returnAddress: string | null;
};
/** Whether the account holds the domain's zone. */
let zoneInAccount: boolean;
/** The status of a certificate that ACM just received. */
let newCertificateStatus: string;
/** A deleted name keeps its certificate in use for so many delete attempts. */
let certificateBusyFor: number;
/** Answers that replace the account's own, by "<host><path>", "cf:" first through CloudFront. */
let answers: Map<string, number | Error>;
let steps: string[];
/** Called with each step's number and name, before the change (`false`) and after it (`true`). */
let interrupt: (step: number, name: string, done: boolean) => void;
let ids: number;
let slept: number;
let onSleep: () => void;

const nextId = (kind: string) => `${kind}${++ids}`;

function servesPages(host: string): boolean {
  const name = world.names.find((n) => n.host === host);
  if (!name || world.records.get(host) !== name.target) return false;
  const certificate = world.certificates.find((c) => c.arn === name.certificateArn);
  if (certificate?.status !== "ISSUED") return false;
  const api = world.apis.find((a) => a.id === name.mappings[0]?.ApiId);
  return (
    api !== undefined &&
    api.stages.includes("$default") &&
    api.routes.some((r) => r.Target === `integrations/${api.integrations[0]?.IntegrationId}`) &&
    world.permissions.has(`connect-address-${api.id}`)
  );
}

/**
 * Follow a link on the gateway's address, for each value of the parameter
 * that the two copies of the broker on the way may hold.
 */
function expectLinksToWork(after: string): void {
  if (allowDeadAddress) return;
  const now = parseConnectAddress(world.parameter ?? "");
  const kept = parameters
    .filter((p) => p.endedAt > slept - CONNECT_ADDRESS_SWITCH_WAIT_MS)
    .map((p) => parseConnectAddress(p.value ?? ""));
  for (const { connectHost } of [...kept, now].filter((a) => a?.forwards) as {
    connectHost: string;
  }[]) {
    for (const held of [...kept, now]) {
      const answers = held?.connectHost === connectHost && servesPages(connectHost);
      expect(answers, `a link to ${connectHost} after ${after}`).toBe(true);
    }
  }
}

function setParameter(value: string | undefined): void {
  parameters.push({ value: world.parameter, endedAt: slept });
  world.parameter = value;
}

/** One change of the account. */
function step<T>(name: string, change: () => T): T {
  const number = steps.push(name);
  interrupt(number, name, false);
  const result = change();
  interrupt(number, name, true);
  if (world.parameter !== undefined && !allowDeadAddress) {
    const { connectHost } = JSON.parse(world.parameter) as { connectHost: string };
    expect(servesPages(connectHost), `${connectHost} answers after ${name}`).toBe(true);
    expect(world.returnAddress).toBe(`https://${connectHost}/connect/callback`);
  }
  expectLinksToWork(name);
  return result;
}
let allowDeadAddress: boolean;
/** The parameter's earlier values, each with the time of its end. */
let parameters: { value: string | undefined; endedAt: number }[];

const AWS_GATEWAY = "arn:aws:apigateway:us-east-2::";
const BROKER = "arn:aws:lambda:us-east-2:123456789012:function:starkeep-app-cloud-data-server-api";
const now = () => Date.now() + slept;
const aws = new StrictAws(() => world.policies.get("temp-domain-addresses"), now);
const need = aws.need.bind(aws);
/** API Gateway changes one domain name in 30 seconds. */
const limit = (call: string) => aws.limit(call, 30_000);

async function probe(host: string, path: string, connectTo?: string) {
  const key = `${connectTo === CLOUDFRONT ? "cf:" : ""}${host}${path}`;
  const forced = answers.get(key);
  if (forced instanceof Error) throw forced;
  if (forced !== undefined) return { status: forced, body: "" };
  if (connectTo === CLOUDFRONT) return { status: 403, body: "" };
  if (host !== GATEWAY && !servesPages(host)) return { status: 403, body: "Bad request" };
  return path === "/connect/jwks.json" ? { status: 200, body: KEYS } : { status: 404, body: "" };
}

function input(over: Partial<Input> = {}): Input {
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
    gatewayHost: GATEWAY,
    cloudfrontDomain: CLOUDFRONT,
    bootstrapCapabilities: ["push", "connect"],
    installedApps: ["photos"],
    setReturnAddress: async (url) => {
      if (world.returnAddress !== url)
        step(url ? "set return address" : "remove return address", () => {
          world.returnAddress = url;
        });
    },
    ...over,
  };
}

const run = (over: Partial<Input> = {}) => {
  aws.nextRun();
  return reconcileConnectAddress(input(over), {
    probe,
    now,
    sleep: async (ms) => {
      slept += ms;
      onSleep();
      expectLinksToWork(`a wait of ${ms} ms`);
    },
  });
};

/** Everything of the address that the account holds, for the domains it names. */
function inventory() {
  return {
    certificates: world.certificates.map((c) => c.domain),
    apis: world.apis.length,
    names: world.names.map((n) => n.host),
    records: [...world.records.keys()],
    permissions: world.permissions.size,
    policies: [...world.policies.keys()],
    parameter: world.parameter === undefined ? null : JSON.parse(world.parameter),
    returnAddress: world.returnAddress,
  };
}
const complete = (domain: string) => ({
  certificates: [domain],
  apis: 1,
  names: [`connect.${domain}`],
  records: [`connect.${domain}`],
  permissions: 1,
  policies: [],
  parameter: { gatewayHost: GATEWAY, connectHost: `connect.${domain}`, forwards: true },
  returnAddress: `https://connect.${domain}/connect/callback`,
});
const NOTHING = {
  certificates: [],
  apis: 0,
  names: [],
  records: [],
  permissions: 0,
  policies: [],
  parameter: null,
  returnAddress: null,
};

const NOTHING_HAPPENS = () => {};

afterEach(() => {
  expect(aws.lacking, "rights that the temporary policy lacks").toEqual([]);
});

beforeEach(() => {
  vi.useRealTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  world = {
    certificates: [],
    apis: [],
    names: [],
    records: new Map(),
    permissions: new Set(),
    policies: new Map(),
    parameter: undefined,
    returnAddress: null,
  };
  zoneInAccount = true;
  resolveNs.mockReset().mockResolvedValue(["ns1.example.net"]);
  newCertificateStatus = "ISSUED";
  certificateBusyFor = 0;
  answers = new Map();
  steps = [];
  interrupt = NOTHING_HAPPENS;
  allowDeadAddress = false;
  ids = 0;
  slept = 0;
  parameters = [];
  onSleep = NOTHING_HAPPENS;
  aws.reset();
  for (const client of [acm, gateway, iam, lambda, route53, ssm, sts]) client.reset();

  sts.on(AssumeRoleCommand).callsFake(async () => ({
    Credentials: {
      AccessKeyId: "a",
      SecretAccessKey: "s",
      SessionToken: "t",
      Expiration: new Date(Date.now() + 3_600_000),
    },
  }));

  iam.on(PutRolePolicyCommand).callsFake(async (c) =>
    step("attach policy", () => {
      world.policies.set(c.PolicyName, c.PolicyDocument);
    }),
  );
  iam.on(DeleteRolePolicyCommand).callsFake(async (c) => {
    if (!world.policies.has(c.PolicyName)) {
      interrupt(steps.length, "detach nothing", false);
      throw named("NoSuchEntityException");
    }
    return step("detach policy", () => void world.policies.delete(c.PolicyName));
  });

  ssm.on(GetParameterCommand, { Name: PARAMETER }).callsFake(async () => {
    if (world.parameter === undefined) {
      throw new ParameterNotFound({ message: "none", $metadata: {} });
    }
    return { Parameter: { Value: world.parameter } };
  });
  ssm
    .on(PutParameterCommand, { Name: PARAMETER })
    .callsFake(async (c) =>
      step(parseConnectAddress(c.Value)?.forwards ? "forward on" : "forward off", () =>
        setParameter(c.Value),
      ),
    );
  ssm
    .on(DeleteParameterCommand, { Name: PARAMETER })
    .callsFake(async () => step("delete parameter", () => setParameter(undefined)));

  const certificateTags = (arn: string) => world.certificates.find((x) => x.arn === arn)?.tags;
  acm.on(ListCertificatesCommand).callsFake(async () => {
    need("acm:ListCertificates", "*");
    return {
      CertificateSummaryList: world.certificates.map((c) => ({
        CertificateArn: c.arn,
        DomainName: c.domain,
        Status: c.status,
        // The domain's own certificate covers its wildcard name.
        SubjectAlternativeNameSummaries: [c.domain, `*.${c.domain}`],
      })),
    };
  });
  acm.on(ListTagsForCertificateCommand).callsFake(async (c) => {
    need("acm:ListTagsForCertificate", c.CertificateArn);
    return {
      Tags: Object.entries(certificateTags(c.CertificateArn) ?? {}).map(([Key, Value]) => ({
        Key,
        Value,
      })),
    };
  });
  acm.on(RequestCertificateCommand).callsFake(async (c) => {
    need("acm:RequestCertificate", "*");
    need("acm:AddTagsToCertificate", "*");
    return step("request certificate", () => {
      const arn = nextId("cert");
      world.certificates.push({
        arn,
        domain: c.DomainName,
        status: newCertificateStatus,
        tags: Object.fromEntries(
          c.Tags.map((t: { Key: string; Value: string }) => [t.Key, t.Value]),
        ),
      });
      return { CertificateArn: arn };
    });
  });
  acm.on(DescribeCertificateCommand).callsFake(async (c) => {
    need("acm:DescribeCertificate", c.CertificateArn);
    return {
      Certificate: {
        Status: world.certificates.find((x) => x.arn === c.CertificateArn)?.status,
        DomainValidationOptions: [
          { ResourceRecord: { Name: "_x.photos.example.com.", Type: "CNAME", Value: "_y.acm." } },
        ],
      },
    };
  });
  acm.on(DeleteCertificateCommand).callsFake(async (c) => {
    need("acm:DeleteCertificate", c.CertificateArn, tagsOf(certificateTags(c.CertificateArn)));
    const inUse = world.names.some((n) => n.certificateArn === c.CertificateArn);
    if (inUse || certificateBusyFor-- > 0) throw named("ResourceInUseException");
    return step("delete certificate", () => {
      world.certificates = world.certificates.filter((x) => x.arn !== c.CertificateArn);
    });
  });

  const api = (id: string) => {
    const found = world.apis.find((a) => a.id === id);
    if (!found) throw named("NotFoundException");
    return found;
  };
  const name = (host: string) => {
    const found = world.names.find((n) => n.host === host);
    if (!found) throw named("NotFoundException");
    return found;
  };
  /** One call of API Gateway, whose rights are HTTP verbs on paths. */
  const rest = (verb: string, path: string, tags?: Tags) =>
    need(`apigateway:${verb}`, `${AWS_GATEWAY}${path}`, tagsOf(tags));
  const shown = (n: Name) => ({
    DomainName: n.host,
    Tags: n.tags,
    DomainNameConfigurations: [
      { CertificateArn: n.certificateArn, ApiGatewayDomainName: n.target, HostedZoneId: "ZGW" },
    ],
  });
  gateway.on(GetApisCommand).callsFake(async () => {
    rest("GET", "/apis");
    return {
      // The cloud's own gateway stands beside the address's.
      Items: [{ ApiId: "abc123", Name: "starkeep-gateway" }].concat(
        world.apis.map((a) => ({ ApiId: a.id, Name: "starkeep-connect", Tags: a.tags })) as never,
      ),
    };
  });
  gateway.on(CreateApiCommand).callsFake(async (c) => {
    rest("POST", "/apis");
    return step("create api", () => {
      expect(c.DisableExecuteApiEndpoint).toBe(true);
      const id = nextId("api");
      world.apis.push({ id, tags: c.Tags, integrations: [], routes: [], stages: [] });
      return { ApiId: id };
    });
  });
  gateway.on(DeleteApiCommand).callsFake(async (c) => {
    rest("DELETE", `/apis/${c.ApiId}`, world.apis.find((a) => a.id === c.ApiId)?.tags);
    return step("delete api", () => {
      const { id } = api(c.ApiId);
      // AWS refuses to delete an API that a domain name still maps.
      if (world.names.some((n) => n.mappings.some((m) => m.ApiId === id))) {
        throw named("BadRequestException");
      }
      world.apis = world.apis.filter((a) => a.id !== id);
    });
  });
  gateway.on(GetIntegrationsCommand).callsFake(async (c) => {
    rest("GET", `/apis/${c.ApiId}/integrations`);
    return { Items: api(c.ApiId).integrations };
  });
  gateway.on(CreateIntegrationCommand).callsFake(async (c) => {
    rest("POST", `/apis/${c.ApiId}/integrations`);
    return step("create integration", () => {
      const IntegrationId = nextId("int");
      api(c.ApiId).integrations.push({ IntegrationId, IntegrationUri: c.IntegrationUri });
      return { IntegrationId };
    });
  });
  gateway.on(GetRoutesCommand).callsFake(async (c) => {
    rest("GET", `/apis/${c.ApiId}/routes`);
    return { Items: api(c.ApiId).routes };
  });
  gateway.on(CreateRouteCommand).callsFake(async (c) => {
    rest("POST", `/apis/${c.ApiId}/routes`);
    return step("create route", () => {
      api(c.ApiId).routes.push({ RouteKey: c.RouteKey, Target: c.Target });
    });
  });
  gateway.on(GetStagesCommand).callsFake(async (c) => {
    rest("GET", `/apis/${c.ApiId}/stages`);
    return { Items: api(c.ApiId).stages.map((StageName) => ({ StageName })) };
  });
  gateway.on(CreateStageCommand).callsFake(async (c) => {
    rest("POST", `/apis/${c.ApiId}/stages`);
    return step("create stage", () => {
      expect(c.DefaultRouteSettings.ThrottlingRateLimit).toBeGreaterThan(0);
      api(c.ApiId).stages.push(c.StageName);
    });
  });
  gateway.on(GetDomainNamesCommand).callsFake(async () => {
    rest("GET", "/domainnames");
    return { Items: world.names.map(shown) };
  });
  gateway.on(CreateDomainNameCommand).callsFake(async (c) => {
    limit("CreateDomainName");
    rest("POST", "/domainnames");
    // Of this phase's creates, AWS checks this one's tags as a PUT of its own.
    rest("PUT", `/tags/${encodeURIComponent(`${AWS_GATEWAY}/domainnames/${c.DomainName}`)}`);
    return step("create name", () => {
      const created: Name = {
        host: c.DomainName,
        tags: c.Tags,
        certificateArn: c.DomainNameConfigurations[0].CertificateArn,
        target: `d-${nextId("t")}.execute-api.us-east-2.amazonaws.com`,
        mappings: [],
      };
      world.names.push(created);
      return shown(created);
    });
  });
  gateway.on(UpdateDomainNameCommand).callsFake(async (c) => {
    limit("UpdateDomainName");
    rest("PATCH", `/domainnames/${c.DomainName}`);
    return step("update name", () => {
      name(c.DomainName).certificateArn = c.DomainNameConfigurations[0].CertificateArn;
      return shown(name(c.DomainName));
    });
  });
  gateway.on(DeleteDomainNameCommand).callsFake(async (c) => {
    limit("DeleteDomainName");
    rest("DELETE", `/domainnames/${c.DomainName}`);
    return step("delete name", () => {
      name(c.DomainName);
      world.names = world.names.filter((n) => n.host !== c.DomainName);
    });
  });
  gateway.on(GetApiMappingsCommand).callsFake(async (c) => {
    rest("GET", `/domainnames/${c.DomainName}/apimappings`);
    return { Items: name(c.DomainName).mappings.map((m) => ({ ...m })) };
  });
  gateway.on(CreateApiMappingCommand).callsFake(async (c) => {
    rest("POST", `/domainnames/${c.DomainName}/apimappings`);
    return step("create mapping", () => {
      expect(api(c.ApiId).stages).toContain(c.Stage);
      name(c.DomainName).mappings.push({ ApiMappingId: nextId("map"), ApiId: c.ApiId });
    });
  });
  gateway.on(DeleteApiMappingCommand).callsFake(async (c) => {
    rest("DELETE", `/domainnames/${c.DomainName}/apimappings/${c.ApiMappingId}`);
    return step("delete mapping", () => {
      const held = name(c.DomainName);
      held.mappings = held.mappings.filter((m) => m.ApiMappingId !== c.ApiMappingId);
    });
  });

  lambda.on(AddPermissionCommand).callsFake(async (c) => {
    need("lambda:AddPermission", BROKER);
    if (world.permissions.has(c.StatementId)) throw named("ResourceConflictException");
    return step("add permission", () => void world.permissions.add(c.StatementId));
  });
  lambda.on(RemovePermissionCommand).callsFake(async (c) => {
    need("lambda:RemovePermission", BROKER);
    if (!world.permissions.has(c.StatementId)) throw named("ResourceNotFoundException");
    return step("remove permission", () => void world.permissions.delete(c.StatementId));
  });

  const zone = "arn:aws:route53:::hostedzone/Z1";
  route53.on(ListHostedZonesCommand).callsFake(async () => {
    need("route53:ListHostedZones", "*");
    return {
      HostedZones: zoneInAccount ? [{ Id: "/hostedzone/Z1", Name: "example.com." }] : [],
      IsTruncated: false,
    };
  });
  route53.on(GetHostedZoneCommand).callsFake(async () => {
    need("route53:GetHostedZone", zone);
    return { DelegationSet: { NameServers: ["ns1.example.net"] } };
  });
  route53.on(ListResourceRecordSetsCommand).callsFake(async (c) => {
    need("route53:ListResourceRecordSets", zone);
    const host = String(c.StartRecordName).replace(/\.$/, "");
    const target = world.records.get(host);
    return {
      IsTruncated: false,
      ResourceRecordSets: target
        ? [{ Name: `${host}.`, Type: "A", AliasTarget: { DNSName: `${target}.` } }]
        : [],
    };
  });
  route53.on(ChangeResourceRecordSetsCommand).callsFake(async (c) => {
    const [{ Action, ResourceRecordSet: record }] = c.ChangeBatch.Changes;
    need("route53:ChangeResourceRecordSets", zone, {
      "route53:ChangeResourceRecordSetsNormalizedRecordNames": record.Name,
      "route53:ChangeResourceRecordSetsRecordTypes": record.Type,
    });
    if (Action === "DELETE") {
      return step("delete record", () => {
        expect(world.records.get(record.Name)).toBe(record.AliasTarget.DNSName);
        world.records.delete(record.Name);
      });
    }
    return step("write record", () => {
      world.records.set(record.Name, record.AliasTarget.DNSName);
    });
  });
});

describe("setup in the account's own zone (CLOUD-SETUP-861)", () => {
  it("brings the pages to connect.<domain> in one run", async () => {
    expect(await run()).toEqual({ state: "ready", host: `connect.${FIRST}`, leftovers: [] });
    expect(inventory()).toEqual(complete(FIRST));
    expect(world.apis[0].routes.map((r) => r.RouteKey)).toEqual(["$default"]);
    expect(steps.slice(-4)).toEqual([
      "set return address",
      "forward off",
      "forward on",
      "detach policy",
    ]);
  });

  it("changes nothing in a later run while the address answers", async () => {
    await run();
    steps = [];
    expect((await run()).state).toBe("ready");
    expect(steps).toEqual([]);
  });

  it("repairs the return address that an older checkout's update dropped", async () => {
    await run();
    allowDeadAddress = true;
    world.returnAddress = null;
    steps = [];
    expect((await run()).state).toBe("ready");
    expect(steps).toEqual(["set return address"]);
    expect(inventory()).toEqual(complete(FIRST));
  });

  it("names only this address in its temporary policy", async () => {
    let policy = "";
    interrupt = (_n, name) => {
      if (name === "create api") policy = world.policies.get("temp-domain-addresses")!;
    };
    await run();
    expect(policy).toContain(`/domainnames/connect.${FIRST}"`);
    expect(policy).not.toContain(SECOND);
  });

  it("says what the update waits for at each switch", async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(line));
    onSleep = () => lines.push(`waits ${slept / 1000}`);
    await run();
    slept = 0;
    parameters = [];
    await run({ domain: undefined });
    log.mockRestore();
    const said = lines.filter((_, i) => lines[i + 1] === "waits 65");
    expect(said).toEqual([
      `connect.${FIRST} passed its check. Waiting 65 seconds, until the whole cloud answers there, ` +
        "before links lead to it…",
      "Returning the consent pages to the gateway's address. Waiting 65 seconds, until no link " +
        `leads to connect.${FIRST} any more…`,
    ]);
  });

  it("says once how long the change can take, and nothing when nothing changes", async () => {
    const lines: string[] = [];
    const log = vi.spyOn(console, "log").mockImplementation((line) => void lines.push(line));
    const said = () => lines.filter((line) => line.includes("up to 30 minutes"));
    await run();
    expect(said()).toEqual([
      "Changing the addresses of the sign-in page and the consent pages. This can take up to 30 minutes.",
    ]);
    lines.length = 0;
    await run();
    log.mockRestore();
    expect(said()).toEqual([]);
  });

  it("finishes the setup when the certificate issues during the run", async () => {
    newCertificateStatus = "PENDING_VALIDATION";
    onSleep = () => {
      if (slept === 60_000) world.certificates[0].status = "ISSUED";
    };
    expect((await run()).state).toBe("ready");
    expect(slept).toBe(60_000 + CONNECT_ADDRESS_SWITCH_WAIT_MS);
  });
});

/** What stops a run: one failed call, a call whose answer got lost, or the whole program's end. */
const STOPS = ["the call fails", "the answer gets lost", "the program ends"] as const;

function stopAt(at: number, how: (typeof STOPS)[number]): void {
  interrupt = (number, _name, done) => {
    if (how === "the program ends" ? number > at || (number === at && done) : number === at) {
      if (done === (how !== "the call fails")) throw new Error(`stopped at step ${at}`);
      if (how === "the program ends" && number > at) throw new Error("the program has ended");
    }
  };
}

/** Run once per step and way to stop, then again without a stop. */
async function resumesFromEveryStep(
  prepare: () => Promise<void>,
  attempt: () => ReturnType<typeof run>,
  end: object,
): Promise<string[]> {
  const fresh = structuredClone(world);
  await prepare();
  const start = structuredClone(world);
  steps = [];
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
      const stopped = await attempt();
      expect(["waiting", "ready", "off"], where).toContain(stopped.state);
      if (how !== "the program ends" && all[at - 1] !== "detach policy") {
        // Only the cleanup after a change can fail while the new address answers.
        const answers = all.indexOf("forward on") < at - 1 && all.includes("forward on");
        expect(stopped.state, where).toBe(answers ? "ready" : "waiting");
        if (answers) expect(stopped.leftovers, where).toEqual([FIRST]);
        expect(stopped.message, where).toBeTruthy();
        expect([...world.policies.keys()], where).toEqual([]);
      }
      interrupt = NOTHING_HAPPENS;
      await attempt();
      expect(inventory(), where).toEqual(end);
    }
  }
  world = fresh;
  return all;
}

describe("a run that stops anywhere is finished by the next one", () => {
  it("in the setup", async () => {
    const all = await resumesFromEveryStep(
      async () => {},
      () => run(),
      complete(FIRST),
    );
    expect(all).toEqual([
      "attach policy",
      "request certificate",
      "create api",
      "create integration",
      "create route",
      "create stage",
      "add permission",
      "create name",
      "create mapping",
      "write record",
      "set return address",
      "forward off",
      "forward on",
      "detach policy",
    ]);
  });

  it("in the removal, which stops the forward first (CLOUD-SETUP-863)", async () => {
    const all = await resumesFromEveryStep(
      async () => void (await run()),
      () => run({ domain: undefined, earlierDomains: [FIRST] }),
      NOTHING,
    );
    expect(all).toEqual([
      "attach policy",
      "forward off",
      "delete parameter",
      "remove return address",
      "delete record",
      "delete mapping",
      "delete name",
      "remove permission",
      "delete api",
      "delete certificate",
      "detach policy",
    ]);
  });

  it("in a change of the domain (CLOUD-SETUP-869)", async () => {
    const all = await resumesFromEveryStep(
      async () => void (await run()),
      () => run({ domain: SECOND, earlierDomains: [FIRST] }),
      complete(SECOND),
    );
    expect(all).toContain("delete certificate");
    expect(all).not.toContain("create api");
  });

  it("also a setup that stopped during its wait, whose address does not count as healthy", async () => {
    onSleep = () => {
      throw new Error("the program ends");
    };
    await run();
    expect(parseConnectAddress(world.parameter!)).toMatchObject({ forwards: false });
    onSleep = NOTHING_HAPPENS;
    expect((await run()).state).toBe("ready");
    expect(inventory()).toEqual(complete(FIRST));
  });

  it("after a repair that stopped before the pages came back to the address", async () => {
    await run();
    setParameter(JSON.stringify({ ...JSON.parse(world.parameter!), forwards: false }));
    expect((await run()).state).toBe("ready");
    expect(inventory()).toEqual(complete(FIRST));
  });

  it("without taking the new address out of service to finish a change", async () => {
    await run();
    certificateBusyFor = 100;
    const changed = await run({ domain: SECOND, earlierDomains: [FIRST] });
    expect(changed).toMatchObject({
      state: "ready",
      host: `connect.${SECOND}`,
      leftovers: [FIRST],
    });
    expect(changed.message).toMatch(/^connect\.photos\.example\.com is not removed completely/);

    certificateBusyFor = 0;
    steps = [];
    expect(await run({ domain: SECOND, earlierDomains: changed.leftovers })).toEqual({
      state: "ready",
      host: `connect.${SECOND}`,
      leftovers: [],
    });
    expect(steps).toEqual(["attach policy", "delete certificate", "detach policy"]);
    expect(inventory()).toEqual(complete(SECOND));
  });
});

describe("a removal", () => {
  it("waits until no broker forwards any more before it touches the address", async () => {
    await run();
    const start = slept;
    let sleptBefore = 0;
    interrupt = (_n, name, done) => {
      if (name === "remove return address" && !done) sleptBefore = slept - start;
    };
    await run({ domain: undefined, earlierDomains: [FIRST] });
    expect(sleptBefore).toBe(CONNECT_ADDRESS_SWITCH_WAIT_MS);
  });

  it("finds the address by the parameter alone, as an uninstall without its settings does", async () => {
    await run();
    expect((await run({ domain: undefined })).state).toBe("off");
    expect(inventory()).toEqual(NOTHING);
  });

  it("waits for ACM to release the certificate (CLOUD-SETUP-871)", async () => {
    await run();
    certificateBusyFor = 5;
    await run({ domain: undefined, earlierDomains: [FIRST] });
    expect(inventory()).toEqual(NOTHING);
  });

  it("leaves a certificate that stays in use to the next run", async () => {
    await run();
    certificateBusyFor = 100;
    const outcome = await run({ domain: undefined, earlierDomains: [FIRST] });
    expect(outcome).toMatchObject({ state: "waiting", leftovers: [FIRST] });
    expect(outcome.message).toBe(
      `connect.${FIRST} is not removed completely: AWS still holds its certificate. ` +
        "The next update continues.",
    );
    certificateBusyFor = 0;
    expect((await run({ domain: undefined, earlierDomains: [FIRST] })).leftovers).toEqual([]);
    expect(inventory()).toEqual(NOTHING);
  });

  it("names the domain that only the parameter knew when it leaves something", async () => {
    await run();
    certificateBusyFor = 100;
    expect((await run({ domain: undefined })).leftovers).toEqual([FIRST]);
  });

  it("deletes the record also while public DNS names no server for the zone", async () => {
    await run();
    resolveNs.mockRejectedValue(named("ENOTFOUND"));
    expect((await run({ domain: undefined, earlierDomains: [FIRST] })).state).toBe("off");
    expect(inventory()).toEqual(NOTHING);
  });

  it("keeps a record at the name that somebody pointed elsewhere", async () => {
    await run();
    allowDeadAddress = true;
    world.records.set(`connect.${FIRST}`, "elsewhere.example.net");
    await run({ domain: undefined, earlierDomains: [FIRST] });
    expect(inventory()).toEqual({ ...NOTHING, records: [`connect.${FIRST}`] });
  });
});

describe("obstacles keep the pages on the gateway (CLOUD-SETUP-862)", () => {
  const stays = async (message: RegExp, over: Partial<Input> = {}) => {
    const outcome = await run(over);
    expect(outcome.state).toBe("waiting");
    expect(outcome.message).toContain(`The consent pages stay on ${GATEWAY}.`);
    expect(outcome.message).toMatch(message);
    expect(world.parameter).toBeUndefined();
    expect(world.returnAddress).toBeNull();
    expect(world.policies.size).toBe(0);
    return outcome;
  };

  it("a certificate that AWS has not issued, after ten minutes", async () => {
    newCertificateStatus = "PENDING_VALIDATION";
    const { record } = await stays(/has not issued the certificate/);
    expect(record).toEqual({ name: "_x.photos.example.com.", type: "CNAME", value: "_y.acm." });
    expect(slept).toBe(600_000);
    expect(world.names).toEqual([]);
  });

  it("a name that still leads to CloudFront, after five minutes", async () => {
    answers.set(`connect.${FIRST}/connect/jwks.json`, 403);
    await stays(/does not lead to the cloud's gateway yet\. Update again in a few minutes/);
    expect(slept).toBe(300_000);
  });

  it("another cloud's keys at the name", async () => {
    answers.set(`${GATEWAY}/connect/jwks.json`, 500);
    await stays(/does not lead to the cloud's gateway yet/);
  });

  it("a record that the cloud did not create", async () => {
    world.records.set(`connect.${FIRST}`, "elsewhere.example.net");
    await stays(/Route53 already has A connect\.photos\.example\.com/);
    expect(world.records.get(`connect.${FIRST}`)).toBe("elsewhere.example.net");
    expect(world.apis).toEqual([]);
  });

  it("a domain name in API Gateway that the cloud did not create", async () => {
    world.names.push({
      host: `connect.${FIRST}`,
      tags: { ...OWN, "starkeep:stackPrefix": "other" },
      certificateArn: "theirs",
      target: "d-x.execute-api.us-east-2.amazonaws.com",
      mappings: [],
    });
    await stays(/already has the domain name/);
    expect(world.names).toHaveLength(1);
  });

  it('an installed app with the id "connect"', async () => {
    await stays(/The installed app "connect" holds/, { installedApps: ["connect"] });
  });

  it("a bootstrap that predates the address, without a try of its rights", async () => {
    await stays(/starkeep update --platform --bootstrap/, { bootstrapCapabilities: ["push"] });
    expect(steps).toEqual([]);
  });
});

describe("a domain at another DNS provider", () => {
  beforeEach(() => {
    zoneInAccount = false;
  });

  it("shows the CNAME, and switches at the update after it exists", async () => {
    const first = await run();
    const target = world.names[0].target;
    expect(first).toMatchObject({
      state: "waiting",
      record: { name: `connect.${FIRST}`, type: "CNAME", value: target },
    });
    expect(first.message).toContain(target);
    expect(slept).toBe(0);
    expect(world.records.size).toBe(0);

    world.records.set(`connect.${FIRST}`, target);
    expect((await run()).state).toBe("ready");
    expect(inventory()).toEqual(complete(FIRST));
  });

  it("returns the pages to the gateway when the record is gone (CLOUD-SETUP-870)", async () => {
    await run();
    const target = world.names[0].target;
    world.records.set(`connect.${FIRST}`, target);
    await run();
    allowDeadAddress = true;
    world.records.delete(`connect.${FIRST}`);
    const outcome = await run();
    expect(outcome).toMatchObject({ state: "waiting", record: { value: target } });
    expect(world.parameter).toBeUndefined();
    expect(world.returnAddress).toBeNull();
  });
});

describe("the live check", () => {
  const HOST = `connect.${FIRST}`;
  const refusal = (code: string) => Object.assign(new Error(code), { code });

  it.each(["/connect", "/connect/authorize", "/connections", "/connect/jwks.json"])(
    "stops the switch when CloudFront serves %s under the name",
    async (path) => {
      answers.set(`cf:${HOST}${path}`, 200);
      const outcome = await run();
      expect(outcome.message).toContain(
        `did not pass the safety check: ${path} through CloudFront answered 200`,
      );
      expect(world.parameter).toBeUndefined();
    },
  );

  it.each([
    ["a redirect", 302],
    ["a server error", 503],
    ["no answer at all", refusal("ETIMEDOUT")],
  ])("counts %s from CloudFront as a failure", async (_label, answer) => {
    answers.set(`cf:${HOST}/connect`, answer);
    expect((await run()).state).toBe("waiting");
  });

  it.each([
    "ECONNREFUSED",
    "ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE",
    "ERR_TLS_CERT_ALTNAME_INVALID",
  ])("accepts a connection that CloudFront refuses with %s", async (code) => {
    answers.set(`cf:${HOST}/connect`, refusal(code));
    expect((await run()).state).toBe("ready");
  });

  it.each(["/apps/photos/", "/apps/photos/data/"])(
    "stops the switch when an app answers %s on the name",
    async (path) => {
      answers.set(`${HOST}${path}`, 200);
      expect((await run()).message).toContain(`${path} answered 200`);
      expect(world.parameter).toBeUndefined();
    },
  );

  it("takes a live address out of service when it fails at a later update", async () => {
    await run();
    answers.set(`cf:${HOST}/connections`, 200);
    allowDeadAddress = true;
    expect((await run()).state).toBe("waiting");
    expect(world.parameter).toBeUndefined();
    expect(world.returnAddress).toBeNull();
  });
});

describe("the update", () => {
  it("succeeds when AWS denies a call, and the policy is gone", async () => {
    vi.useFakeTimers();
    interrupt = (_n, name) => {
      if (name === "create name") throw named("AccessDeniedException");
    };
    const outcome = run();
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ state: "waiting", leftovers: [] });
    expect((await outcome).message).toMatch(
      /is not finished: AccessDeniedException\. The next update continues\.$/,
    );
    expect(world.policies.size).toBe(0);
    expect(world.parameter).toBeUndefined();
  });

  it("waits out the limit on new names when the policy takes effect late", async () => {
    vi.useFakeTimers();
    const effective = Date.now() + 50_000;
    aws.refuses = (action) => action === "apigateway:PUT" && Date.now() < effective;
    const outcome = run();
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ state: "ready", leftovers: [] });
    expect(inventory()).toEqual(complete(FIRST));
    expect(Date.now() - effective).toBeLessThan(60_000);
  });

  it("names the missing right, and not the limit that the repeated call met", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    aws.refuses = (action) => action === "apigateway:PUT";
    const outcome = run();
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ state: "waiting", leftovers: [] });
    expect((await outcome).message).toContain("is not authorized to perform: apigateway:PUT on");
    expect((await outcome).message).not.toContain("Too Many Requests");
    expect(Date.now() - start).toBeLessThanOrEqual(4 * 60_000);
  });

  it("removes the names of two earlier domains in one run", async () => {
    await run();
    const [first] = world.names;
    world.names.push({ ...first, host: `connect.${SECOND}`, mappings: [] });
    vi.useFakeTimers();
    const outcome = run({ domain: undefined, earlierDomains: [FIRST, SECOND] });
    await vi.runAllTimersAsync();
    expect(await outcome).toEqual({ state: "off", leftovers: [] });
    expect(inventory()).toEqual(NOTHING);
  });

  it("goes on after a few minutes when AWS does not answer", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    // Each attempt ends late, as on a connection that never opens.
    ssm.on(GetParameterCommand, { Name: PARAMETER }).callsFake(async () => {
      await new Promise((r) => setTimeout(r, 200_000));
      throw Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" });
    });
    const outcome = run();
    await vi.runAllTimersAsync();
    expect(await outcome).toMatchObject({ state: "waiting" });
    expect((await outcome).message).toContain("connect ETIMEDOUT. The next update continues.");
    expect(Date.now() - start).toBeLessThan(10 * 60_000);
  });

  it("does nothing on a cloud without its own domain", async () => {
    expect(await run({ domain: undefined })).toEqual({ state: "off", leftovers: [] });
    expect(steps).toEqual([]);
  });

  it("reports nothing on a cloud without its own domain when the lookup fails", async () => {
    ssm.on(GetParameterCommand, { Name: PARAMETER }).rejects(named("InternalServerError"));
    expect(await run({ domain: undefined })).toEqual({ state: "off", leftovers: [] });
  });

  it("does nothing at a removal on a bootstrap that never admitted the address", async () => {
    const outcome = await run({
      domain: undefined,
      earlierDomains: [FIRST],
      bootstrapCapabilities: ["push"],
    });
    expect(outcome).toEqual({ state: "off", leftovers: [] });
    expect(steps).toEqual([]);
  });

  it("leaves the next install and the next move of files room on the role after a stop", async () => {
    const creds = await input().manager();
    world.policies.set("temp-domain-addresses", "{}");
    await attachTempInstallCloudDataServerPolicy("starkeep", "123456789012", "us-east-2", creds);
    expect([...world.policies.keys()]).toEqual(["temp-install-cloud-data-server"]);
    world.policies.set("temp-domain-addresses", "{}");
    await attachTempMoveObjectsPolicy("starkeep", "files", "move", creds);
    expect([...world.policies.keys()]).toEqual(["temp-move-objects-cloud-data-server"]);
  });

  it("removes a policy that an earlier run or a failed install left", async () => {
    world.policies.set("temp-domain-addresses", "{}");
    await run({ domain: undefined });
    expect(steps).toEqual(["detach policy"]);
  });
});

/**
 * Both addresses in one run. The sign-in page's account is small here, because
 * `sign-in-address.test.ts` tests its part. It shares the certificates' list.
 */
describe("together with the sign-in page's address (CLOUD-SETUP-843)", () => {
  const cognito = mockClient(CognitoIdentityProviderClient);
  const AWS_HOST = "starkeep-1.auth.us-east-2.amazoncognito.com";
  let page: string | undefined;
  let named: string | undefined;
  /** Whether AWS shows the page on an address that it created. */
  let answers: boolean;
  let gatewayAnswers: boolean;

  const both = (over: Partial<Input> = {}) => {
    aws.nextRun();
    return reconcileConnectAddress(
      input({
        bootstrapCapabilities: ["push", "connect", "auth"],
        signIn: {
          userPoolId: "us-east-2_pool",
          clientId: "device",
          awsHost: AWS_HOST,
          addressOfPool: async () => page,
        },
        ...over,
      }),
      {
        probe: async (host, path, connectTo) =>
          path.startsWith("/oauth2/authorize")
            ? {
                status: answers && host === page ? 302 : 403,
                body: "",
                location: `https://${host}/login`,
              }
            : gatewayAnswers
              ? probe(host, path, connectTo)
              : { status: 504, body: "" },
        now,
        sleep: async (ms) => {
          slept += ms;
          onSleep();
        },
        leadsTo: async () => true,
      },
    );
  };

  beforeEach(() => {
    page = undefined;
    named = undefined;
    answers = true;
    gatewayAnswers = true;
    cognito.reset();
    for (const domain of [FIRST, SECOND]) {
      world.certificates.push({
        arn: `domain-${domain}`,
        domain,
        status: "ISSUED",
        tags: { ...OWN, "starkeep:appId": "cloud-data-server", "starkeep:managed": "true" },
      });
    }
    const pool = "arn:aws:cognito-idp:us-east-2:123456789012:userpool/us-east-2_pool";
    cognito.on(DescribeUserPoolDomainCommand).callsFake(async (c) => {
      need("cognito-idp:DescribeUserPoolDomain", "*");
      return c.Domain === page
        ? { DomainDescription: { UserPoolId: "us-east-2_pool", CloudFrontDistribution: "dx" } }
        : { DomainDescription: {} };
    });
    cognito.on(CreateUserPoolDomainCommand).callsFake(async (c) => {
      need("cognito-idp:CreateUserPoolDomain", pool);
      return step("create page", () => {
        page = c.Domain;
        return { CloudFrontDomain: "dx" };
      });
    });
    cognito.on(DeleteUserPoolDomainCommand).callsFake(async () => {
      need("cognito-idp:DeleteUserPoolDomain", pool);
      return step("delete page", () => void (page = undefined));
    });
    const parameter = "/starkeep/app-creds/_sign-in-address";
    ssm.on(GetParameterCommand, { Name: parameter }).callsFake(async () => {
      if (!named) throw new ParameterNotFound({ message: "none", $metadata: {} });
      return { Parameter: { Value: named } };
    });
    ssm
      .on(PutParameterCommand, { Name: parameter })
      .callsFake(async (c) => step("name page", () => void (named = c.Value)));
    ssm
      .on(DeleteParameterCommand, { Name: parameter })
      .callsFake(async () => step("withdraw page", () => void (named = undefined)));
  });

  it("brings both in one run under one policy, the sign-in page first", async () => {
    const found = await both();
    expect(found).toMatchObject({
      state: "ready",
      host: `connect.${FIRST}`,
      signIn: { state: "ready", host: `auth.${FIRST}`, leftovers: [] },
    });
    expect(steps.slice(0, 3)).toEqual(["attach policy", "create page", "name page"]);
    expect(steps.filter((s) => s.endsWith("policy"))).toEqual(["attach policy", "detach policy"]);

    steps = [];
    expect((await both()).signIn!.state).toBe("ready");
    expect(steps).toEqual([]);
  });

  it("finishes the consent pages when AWS refuses the sign-in page's address", async () => {
    cognito
      .on(CreateUserPoolDomainCommand)
      .rejects(Object.assign(new Error("Too many domains"), { name: "LimitExceededException" }));
    const found = await both();
    expect(found).toMatchObject({ state: "ready", signIn: { state: "waiting" } });
    expect(found.signIn!.message).toContain("Too many domains. Update the platform again");
  });

  it("finishes the sign-in page when the consent pages meet an obstacle", async () => {
    const found = await both({ installedApps: ["connect"] });
    expect(found).toMatchObject({ state: "waiting", signIn: { state: "ready" } });
    expect(world.policies.size).toBe(0);
  });

  it("waits 25 minutes at most for AWS in one run, and leaves the rest to the next", async () => {
    await both();
    const change = { domain: SECOND, earlierDomains: [FIRST] };
    // Each wait ends just before its own limit, or not at all.
    answers = false;
    gatewayAnswers = false;
    const create = "Was not able to resolve a DNS A record for the parent domain";
    let refusals = 29;
    cognito.on(CreateUserPoolDomainCommand).callsFake(async (c) => {
      if (refusals-- > 0) {
        throw Object.assign(new Error(create), { name: "InvalidParameterException" });
      }
      page = c.Domain;
      return { CloudFrontDomain: "dx" };
    });
    acm.on(RequestCertificateCommand).callsFake(async (c) => {
      const arn = nextId("cert");
      const cert = { arn, domain: c.DomainName, status: "PENDING_VALIDATION", tags: { ...OWN } };
      world.certificates.push(cert);
      const issuedAt = slept + 590_000;
      onSleep = () => {
        if (slept >= issuedAt) cert.status = "ISSUED";
      };
      return { CertificateArn: arn };
    });
    slept = 0;
    parameters = [];
    const found = await both(change);
    expect(found).toMatchObject({ state: "waiting", signIn: { state: "waiting" } });
    expect(slept).toBeGreaterThanOrEqual(25 * 60_000);
    expect(slept).toBeLessThan(26 * 60_000);
    expect(world.policies.size).toBe(0);

    answers = true;
    gatewayAnswers = true;
    const next = await both({ ...change, earlierDomains: [FIRST] });
    expect(next).toMatchObject({ state: "ready", leftovers: [], signIn: { state: "ready" } });
  });

  it("counts the time that throttled calls repeat, too", async () => {
    vi.useFakeTimers();
    try {
      await both();
      parameters = [];
      let calls = 0;
      cognito.on(DescribeUserPoolDomainCommand).callsFake(async () => {
        // Every call succeeds after 3.5 minutes of refusals by AWS's limit.
        if (++calls % 21 !== 0) {
          throw Object.assign(new Error("limit"), { name: "TooManyRequestsException" });
        }
        return { DomainDescription: {} };
      });
      const noRecord = "Was not able to resolve a DNS A record for the parent domain";
      cognito
        .on(CreateUserPoolDomainCommand)
        .rejects(Object.assign(new Error(noRecord), { name: "InvalidParameterException" }));
      certificateBusyFor = 1_000;
      answers = false;
      acm.on(RequestCertificateCommand).callsFake(async (c) => {
        const arn = nextId("cert");
        world.certificates.push({
          arn,
          domain: c.DomainName,
          status: "PENDING_VALIDATION",
          tags: { ...OWN },
        });
        return { CertificateArn: arn };
      });
      slept = 0;
      const start = Date.now();
      const running = both({ domain: SECOND, earlierDomains: [FIRST] });
      await vi.runAllTimersAsync();
      await running;
      const throttled = Date.now() - start;
      expect(throttled).toBeGreaterThan(8 * 60_000);
      expect(throttled + slept).toBeLessThan(25 * 60_000 + 2 * 60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves both to a second domain, and removes both", async () => {
    await both();
    const changed = await both({ domain: SECOND, earlierDomains: [FIRST] });
    expect(changed).toMatchObject({ state: "ready", leftovers: [], signIn: { leftovers: [] } });
    expect(page).toBe(`auth.${SECOND}`);
    expect(world.names.map((n) => n.host)).toEqual([`connect.${SECOND}`]);

    const removed = await both({ domain: undefined, earlierDomains: [SECOND] });
    expect(removed).toEqual({
      state: "off",
      leftovers: [],
      signIn: { state: "off", leftovers: [] },
    });
    expect([page, named, world.names.length, world.policies.size]).toEqual([
      undefined,
      undefined,
      0,
      0,
    ]);
  });
});
