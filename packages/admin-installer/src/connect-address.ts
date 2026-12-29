/**
 * The consent and connections pages' own address, `connect.<domain>`
 * (STA-300): an HTTP API of its own whose one route leads every path to the
 * broker, a regional certificate, the domain name with its mapping, and the
 * record in Route53. The address never leads through CloudFront, so no app's
 * page shares its origin.
 *
 * The installer runs this after a successful install or update. It brings AWS
 * to the wanted state from whatever an earlier run left, so a run that stopped
 * anywhere is finished by the next one. The parameter of `ConnectAddress`
 * switches the broker over. A setup writes it last, first with `forwards`
 * false, and a removal sets `forwards` to false before anything else. Each then
 * waits until every copy of the broker knows, so a member's link opens a page
 * at every moment.
 *
 * It never throws. The pages work on the gateway's address in any case, so a
 * failure is a line in the outcome and never fails the update.
 */
import {
  ACMClient,
  CertificateStatus,
  DeleteCertificateCommand,
  DescribeCertificateCommand,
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
  type Api,
  type DomainName,
} from "@aws-sdk/client-apigatewayv2";
import {
  AddPermissionCommand,
  LambdaClient,
  RemovePermissionCommand,
} from "@aws-sdk/client-lambda";
import {
  ChangeResourceRecordSetsCommand,
  ListResourceRecordSetsCommand,
  Route53Client,
  type ResourceRecordSet,
} from "@aws-sdk/client-route-53";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  CONNECT_ADDRESS_SWITCH_WAIT_MS,
  CONNECT_CALLBACK_ROUTE,
  CONNECT_JWKS_ROUTE,
  connectAddressParameterName,
  connectHostOf,
  parseConnectAddress,
  type ConnectAddress,
} from "@starkeep/protocol-primitives";
import { deleteConnectAddressParameter, putConnectAddressParameter } from "./app-creds";
import { leadsToGateway, probeHttps, type Probe } from "./connect-probe";
import {
  GATEWAY_THROTTLE_BURST_LIMIT,
  GATEWAY_THROTTLE_RATE_LIMIT,
} from "./builtin-programs/cloud-data-server-program";
import {
  DEAD_STATUSES,
  findForeignRecords,
  findHostedZone,
  findTaggedCertificates,
  findZoneInAccount,
  normalizeRecordName,
  type TaggedCertificate,
  type ValidationRecord,
} from "./custom-domain";
import { attachTempDomainAddressesPolicy, detachTempDomainAddressesPolicy } from "./iam";
import { retryingSession } from "./retry-on-access-denied";
import { roleChain, type AwsCredentials } from "./session";
import { CONNECT_ADDRESS_TAG } from "./temp-policies";

export interface ConnectAddressInput {
  stackPrefix: string;
  region: string;
  accountId: string;
  /** Manager's credentials, opened again before they expire (`renewing`). */
  manager: () => Promise<AwsCredentials>;
  /** The cloud's own domain once it is active, or undefined when no address is wanted. */
  domain?: string;
  /**
   * Domains whose address may still exist: the one before a change or a
   * removal. The caller passes them until an outcome reports no leftovers.
   */
  earlierDomains?: readonly string[];
  /** The gateway's execute-api host name. */
  gatewayHost: string;
  cloudfrontDomain: string;
  bootstrapCapabilities: readonly string[];
  /** The ids of the installed cloud apps. */
  installedApps: readonly string[];
  /**
   * Set the one return address of the consent pages' sign-in on
   * `connect.<domain>`, or remove it (null). Safe to repeat.
   */
  setReturnAddress: (url: string | null) => Promise<void>;
  /** What finishes an unfinished run, as a sentence. The next update by default. */
  continues?: string;
}

export interface ConnectAddressOutcome {
  /**
   * `ready`: the pages answer on `host`. `waiting`: they stay on the gateway,
   * and `message` says why. `off`: no address is wanted.
   */
  state: "ready" | "waiting" | "off";
  host?: string;
  message?: string;
  /**
   * The record to add at the domain's DNS provider. Of a ready address it is
   * the one that must stay, which only the run that set the address up names.
   */
  record?: ValidationRecord;
  /** The earlier domains whose address the next run must still clean up. */
  leftovers: string[];
}

/** The phase's contact with the world beside the AWS SDK. A test replaces it. */
export interface ConnectAddressDeps {
  probe: Probe;
  sleep: (ms: number) => Promise<void>;
}

const POLL_MS = 10_000;
const SWITCH_WAIT = `${CONNECT_ADDRESS_SWITCH_WAIT_MS / 1000} seconds`;
/** How long a run waits for ACM to issue the certificate. */
const CERTIFICATE_WAIT_MS = 10 * 60_000;
/** How long a run waits for a record it wrote to reach the gateway. */
const ANSWER_WAIT_MS = 5 * 60_000;
/** How long a live address may fail before the run repairs it. */
const RECHECK_WAIT_MS = 60_000;
/** How long ACM may take to release a certificate from a deleted name. */
const RELEASE_WAIT_MS = 3 * 60_000;
/**
 * How long one call to AWS may repeat, because the update waits for the run.
 * The limit is longer than the retry's own 24 attempts take when AWS answers
 * at once, so a fresh policy keeps its whole time to take effect.
 */
const CALL_WAIT_MS = 4 * 60_000;
/** How long a call waits after AWS throttled it, for a limit of some calls a second. */
const THROTTLED_WAIT_MS = 10_000;
/**
 * The same for API Gateway. It creates, changes and deletes one domain name in
 * 30 seconds for the whole account, and a refused call seems to count too.
 */
const GATEWAY_THROTTLED_WAIT_MS = 35_000;

/** A reason to leave the pages on the gateway that the operator can act on. */
class Obstacle extends Error {
  constructor(
    message: string,
    readonly record?: ValidationRecord,
  ) {
    super(message);
  }
}

/** Bring the address to the wanted state. Never throws. */
export async function reconcileConnectAddress(
  input: ConnectAddressInput,
  deps: ConnectAddressDeps = { probe: probeHttps, sleep },
): Promise<ConnectAddressOutcome> {
  const wanted = input.domain ? connectHostOf(input.domain) : undefined;
  // A domain counts until a run saw its address gone.
  const progress: Progress = {
    leftovers: new Set((input.earlierDomains ?? []).filter((d) => d !== input.domain)),
    ready: false,
  };
  try {
    return await new Phase(input, deps, wanted, progress).run();
  } catch (err) {
    const reason = sentenceOf(err);
    const leftovers = [...progress.leftovers];
    if (!wanted && leftovers.length === 0) {
      // A cloud without its own domain has no address to report on.
      console.warn(`Could not look for an earlier address of the consent pages: ${reason}`);
      return { state: "off", leftovers };
    }
    const message = messageFor(err, reason, input, progress);
    console.warn(message);
    return {
      state: progress.ready ? "ready" : "waiting",
      ...(wanted ? { host: wanted } : {}),
      message,
      ...(err instanceof Obstacle && err.record ? { record: err.record } : {}),
      leftovers,
    };
  }
}

/** What a run has established so far, for the outcome of a run that fails. */
interface Progress {
  leftovers: Set<string>;
  /** Whether the pages answer on the wanted address. */
  ready: boolean;
}

/** An error's message, ended with a full stop, so another sentence can follow. */
export function sentenceOf(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err)).trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/** What the operator reads after a run that did not finish. */
function messageFor(
  err: unknown,
  reason: string,
  input: ConnectAddressInput,
  progress: Progress,
): string {
  const continues = input.continues ?? "The next update continues.";
  const left = [...progress.leftovers].map(connectHostOf).join(" and ");
  if (progress.ready || !input.domain) {
    const why = isNamed(err, "ResourceInUseException")
      ? "AWS still holds its certificate."
      : reason;
    return `${left || "An earlier address"} is not removed completely: ${why} ${continues}`;
  }
  if (err instanceof Obstacle) return `The consent pages stay on ${input.gatewayHost}. ${reason}`;
  return `The consent pages' own address is not finished: ${reason} ${continues}`;
}

class Phase {
  private readonly asBroker: <T>(
    label: string,
    use: (creds: AwsCredentials) => Promise<T>,
    throttledDelayMs?: number,
  ) => Promise<T>;
  private readonly tags: Record<string, string>;
  private readonly parameterName: string;
  private record?: ValidationRecord;

  constructor(
    private readonly input: ConnectAddressInput,
    private readonly deps: ConnectAddressDeps,
    private readonly wanted: string | undefined,
    private readonly progress: Progress,
  ) {
    const { stackPrefix, accountId, region } = input;
    const roleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-app-cloud-data-server-role`;
    const call = retryingSession(async () =>
      roleChain([roleArn], {
        baseCredentials: await input.manager(),
        region,
        assumeAttempts: 1,
      }),
    );
    this.asBroker = (label, use, throttledDelayMs = THROTTLED_WAIT_MS) =>
      call(label, use, { maxElapsedMs: CALL_WAIT_MS, throttledDelayMs });
    this.tags = {
      "starkeep:managed": "true",
      "starkeep:appId": CONNECT_ADDRESS_TAG,
      "starkeep:stackPrefix": stackPrefix,
    };
    this.parameterName = connectAddressParameterName(stackPrefix);
  }

  async run(): Promise<ConnectAddressOutcome> {
    const { input, wanted } = this;
    const { leftovers } = this.progress;
    // A run that stopped may have left its policy on the role.
    await detachTempDomainAddressesPolicy(input.stackPrefix, await input.manager());

    const live = await this.liveAddress();
    if (live && live.connectHost !== wanted) leftovers.add(domainOf(live.connectHost));
    const unwanted = new Set([...leftovers].map(connectHostOf));
    if (!wanted && unwanted.size === 0) return { state: "off", leftovers: [] };

    if (!input.bootstrapCapabilities.includes("connect")) {
      // The boundary never admitted an address, so an earlier domain left none.
      if (!live) leftovers.clear();
      if (!wanted && !live) return { state: "off", leftovers: [] };
      throw new Obstacle(
        "The deployment's bootstrap predates connect.<domain>. Run " +
          "`starkeep update --platform --bootstrap` with the AWS account owner's credentials, " +
          "then update the platform again.",
      );
    }

    // An address that does not forward belongs to a run that stopped.
    const current =
      live?.forwards === true &&
      live.connectHost === wanted &&
      live.gatewayHost === input.gatewayHost;
    const healthy = current && (await this.check(RECHECK_WAIT_MS)) === null;
    if (healthy) {
      // An older checkout's install names the gateway's address alone.
      await input.setReturnAddress(returnAddressOf(wanted!));
      this.progress.ready = true;
      if (unwanted.size === 0) return this.ready();
    } else if (current) {
      console.log(`${wanted} does not pass its check; setting it up again.`);
    }

    try {
      // Inside the try: an attach that threw may still have reached IAM.
      await attachTempDomainAddressesPolicy(
        { ...input, hosts: [...(wanted ? [wanted] : []), ...unwanted] },
        await input.manager(),
      );
      if (!healthy) {
        if (live) await this.switchOff(live);
        // Also without the parameter: a run may have stopped between the two.
        await input.setReturnAddress(null);
      }
      await this.removeNames(unwanted);
      if (!wanted) {
        await this.removeApis();
        await this.removeCertificates();
        leftovers.clear();
        console.log("The consent pages' own address is removed.");
        return { state: "off", leftovers: [] };
      }
      if (!healthy) this.record = await this.setUp(wanted, input.domain!);
      await this.removeCertificates(input.domain);
      leftovers.clear();
      return this.ready();
    } finally {
      await this.dropPolicy();
    }
  }

  private ready(): ConnectAddressOutcome {
    return {
      state: "ready",
      host: this.wanted!,
      ...(this.record ? { record: this.record } : {}),
      leftovers: [],
    };
  }

  /** The role works without the policy, so a failed detach is a warning. */
  private async dropPolicy(): Promise<void> {
    try {
      await detachTempDomainAddressesPolicy(this.input.stackPrefix, await this.input.manager());
    } catch (err) {
      console.warn(
        `Could not detach temp-domain-addresses: ${sentenceOf(err)} ` +
          "The next install, update or uninstall removes it.",
      );
    }
  }

  // ── The switch ───────────────────────────────────────────────────────────

  private async liveAddress(): Promise<ConnectAddress | null> {
    return this.asBroker("read the consent pages' address", async (credentials) => {
      try {
        const ssm = new SSMClient({ region: this.input.region, credentials });
        const read = await ssm.send(new GetParameterCommand({ Name: this.parameterName }));
        return parseConnectAddress(read.Parameter?.Value ?? "");
      } catch (err) {
        if (isNamed(err, "ParameterNotFound")) return null;
        throw err;
      }
    });
  }

  private async switchOff(live: ConnectAddress): Promise<void> {
    const { stackPrefix, region, manager } = this.input;
    console.log(
      `Returning the consent pages to the gateway's address. Waiting ${SWITCH_WAIT}, until ` +
        `no link leads to ${live.connectHost} any more…`,
    );
    await this.holdForward(live);
    await deleteConnectAddressParameter({ stackPrefix, region, awsCreds: await manager() });
  }

  /** Let both addresses answer, without a forward, until every copy of the broker knows. */
  private async holdForward(address: ConnectAddress): Promise<void> {
    await this.writeAddress({ ...address, forwards: false });
    await this.deps.sleep(CONNECT_ADDRESS_SWITCH_WAIT_MS);
  }

  private async writeAddress(address: ConnectAddress): Promise<void> {
    const { stackPrefix, region, manager } = this.input;
    const awsCreds = await manager();
    await putConnectAddressParameter({ stackPrefix, region, address, awsCreds });
  }

  private async switchOn(host: string): Promise<void> {
    const { gatewayHost, setReturnAddress } = this.input;
    await setReturnAddress(returnAddressOf(host));
    const address = { gatewayHost, connectHost: host, forwards: true };
    console.log(
      `${host} passed its check. Waiting ${SWITCH_WAIT}, until the whole cloud answers there, ` +
        "before links lead to it…",
    );
    await this.holdForward(address);
    await this.writeAddress(address);
    this.progress.ready = true;
    console.log(`The consent pages answer on ${host}.`);
  }

  // ── Setup ────────────────────────────────────────────────────────────────

  /** Returns the record that the operator keeps at another DNS provider. */
  private async setUp(host: string, domain: string): Promise<ValidationRecord | undefined> {
    if (host.length > 253) throw new Obstacle(`${host} is longer than a DNS name may be.`);
    if (this.input.installedApps.includes("connect")) {
      throw new Obstacle(
        `The installed app "connect" holds ${host}. Uninstall it, then update the platform again.`,
      );
    }
    const zone = await this.asBroker("find the domain's zone", (creds) =>
      findHostedZone(domain, creds),
    );
    const before = (await this.domainNames()).find((n) => n.DomainName === host);
    if (before && !this.owns(before.Tags)) {
      throw new Obstacle(
        `API Gateway in this account already has the domain name ${host}, which the cloud did ` +
          "not create. Delete it, then update the platform again.",
      );
    }
    if (zone) {
      const target = targetOf(before);
      const foreign = await this.asBroker("read the zone's records", (creds) =>
        findForeignRecords({
          name: host,
          hostedZoneId: zone.id,
          ownedAliasTargets: target ? [target.name] : [],
          creds,
        }),
      );
      if (foreign.length > 0) {
        throw new Obstacle(
          `Route53 already has ${foreign.join(" and ")}, which the cloud did not create. ` +
            "Delete it, then update the platform again.",
        );
      }
    }

    const certificateArn = await this.ensureCertificate(domain);
    const apiId = await this.ensureApi();
    await this.allowInvoke(apiId);
    const target = await this.ensureName(host, certificateArn);
    await this.ensureMapping(host, apiId);
    if (zone) await this.changeRecord("UPSERT", zone.id, host, target);

    // At another provider, the operator adds the record after this run names it.
    const record = zone ? undefined : { name: host, type: "CNAME", value: target.name };
    const failed = await this.check(zone ? ANSWER_WAIT_MS : 0);
    if (failed === null) {
      await this.switchOn(host);
      return record;
    }
    if (failed.unsafe) {
      throw new Obstacle(
        `${host} did not pass the safety check: ${failed.unsafe.path} answered ` +
          `${failed.unsafe.answer}. Update the platform, and report the problem if the message returns.`,
      );
    }
    throw new Obstacle(
      `${host} does not lead to the cloud's gateway yet. ` +
        (zone
          ? "Update again in a few minutes."
          : `Add the record CNAME ${host} → ${target.name} at the domain's DNS provider, then ` +
            "update the platform again."),
      record,
    );
  }

  private async certificates(): Promise<TaggedCertificate[]> {
    return this.asBroker("list the address's certificates", (credentials) =>
      findTaggedCertificates(new ACMClient({ region: this.input.region, credentials }), {
        "starkeep:appId": CONNECT_ADDRESS_TAG,
        "starkeep:stackPrefix": this.input.stackPrefix,
      }),
    );
  }

  /**
   * The regional certificate for the domain and `*.<domain>`, once ACM has
   * issued it. ACM gives the names the same validation record in every Region,
   * so the record of the distribution's certificate validates this one too.
   */
  private async ensureCertificate(domain: string): Promise<string> {
    const { region } = this.input;
    const usable = (await this.certificates()).filter(
      (c) => c.domain === domain && !DEAD_STATUSES.has(c.status),
    );
    const held = usable.find((c) => c.status === CertificateStatus.ISSUED) ?? usable[0];
    const arn =
      held?.arn ??
      (await this.asBroker("request the certificate", async (credentials) => {
        console.log(`Requesting a certificate for ${domain} in ${region}…`);
        const requested = await new ACMClient({ region, credentials }).send(
          new RequestCertificateCommand({
            DomainName: domain,
            SubjectAlternativeNames: [`*.${domain}`],
            ValidationMethod: "DNS",
            Tags: Object.entries(this.tags).map(([Key, Value]) => ({ Key, Value })),
          }),
        );
        return requested.CertificateArn!;
      }));

    let record: ValidationRecord | undefined;
    for (let waited = 0; ; waited += POLL_MS) {
      const described = await this.asBroker("read the certificate", (credentials) =>
        new ACMClient({ region, credentials }).send(
          new DescribeCertificateCommand({ CertificateArn: arn }),
        ),
      );
      if (described.Certificate?.Status === CertificateStatus.ISSUED) return arn;
      const shown = described.Certificate?.DomainValidationOptions?.[0]?.ResourceRecord;
      if (shown?.Name && shown.Type && shown.Value) {
        record = { name: shown.Name, type: shown.Type, value: shown.Value };
      }
      if (waited >= CERTIFICATE_WAIT_MS) break;
      await this.deps.sleep(POLL_MS);
    }
    throw new Obstacle(
      `AWS has not issued the certificate for ${domain} yet.` +
        (record
          ? ` Check that the record ${record.type} ${record.name} → ${record.value} exists, then ` +
            "update the platform again."
          : " Update the platform again in a few minutes."),
      record,
    );
  }

  /**
   * The API whose one route, `$default`, leads every path to the broker. Each
   * part is looked up before it is created, inside the retried call, so a lost
   * answer makes no second one.
   */
  private async ensureApi(): Promise<string> {
    const { stackPrefix } = this.input;
    const apiId = await this.gateway("find or create the API", async (gateway) => {
      const held = (await this.apis(gateway)).find((a) => this.owns(a.Tags));
      if (held) return held.ApiId!;
      console.log("Creating the gateway of the consent pages…");
      const created = await gateway.send(
        new CreateApiCommand({
          Name: `${stackPrefix}-connect`,
          ProtocolType: "HTTP",
          // The address has one name, so the check of that name covers it all.
          DisableExecuteApiEndpoint: true,
          Tags: this.tags,
        }),
      );
      return created.ApiId!;
    });
    const integrationId = await this.gateway("find or create the integration", async (gateway) => {
      const held = await gateway.send(new GetIntegrationsCommand({ ApiId: apiId }));
      if (held.Items?.[0]) return held.Items[0].IntegrationId!;
      const created = await gateway.send(
        new CreateIntegrationCommand({
          ApiId: apiId,
          IntegrationType: "AWS_PROXY",
          IntegrationUri: this.functionArn(),
          PayloadFormatVersion: "2.0",
        }),
      );
      return created.IntegrationId!;
    });
    await this.gateway("find or create the route", async (gateway) => {
      const held = await gateway.send(new GetRoutesCommand({ ApiId: apiId }));
      if (held.Items?.some((r) => r.RouteKey === "$default")) return;
      await gateway.send(
        new CreateRouteCommand({
          ApiId: apiId,
          RouteKey: "$default",
          Target: `integrations/${integrationId}`,
        }),
      );
    });
    await this.gateway("find or create the stage", async (gateway) => {
      const held = await gateway.send(new GetStagesCommand({ ApiId: apiId }));
      if (held.Items?.some((s) => s.StageName === "$default")) return;
      await gateway.send(
        new CreateStageCommand({
          ApiId: apiId,
          StageName: "$default",
          AutoDeploy: true,
          DefaultRouteSettings: {
            ThrottlingRateLimit: GATEWAY_THROTTLE_RATE_LIMIT,
            ThrottlingBurstLimit: GATEWAY_THROTTLE_BURST_LIMIT,
          },
          Tags: this.tags,
        }),
      );
    });
    return apiId;
  }

  private async allowInvoke(apiId: string): Promise<void> {
    const { region, accountId } = this.input;
    await this.asBroker("let the API call the broker", async (credentials) => {
      try {
        await new LambdaClient({ region, credentials }).send(
          new AddPermissionCommand({
            FunctionName: this.functionArn(),
            StatementId: permissionId(apiId),
            Action: "lambda:InvokeFunction",
            Principal: "apigateway.amazonaws.com",
            SourceArn: `arn:aws:execute-api:${region}:${accountId}:${apiId}/*`,
          }),
        );
      } catch (err) {
        if (!isNamed(err, "ResourceConflictException")) throw err;
      }
    });
  }

  private async ensureName(host: string, certificateArn: string): Promise<AliasTarget> {
    const configuration = {
      DomainName: host,
      DomainNameConfigurations: [
        {
          CertificateArn: certificateArn,
          EndpointType: "REGIONAL" as const,
          SecurityPolicy: "TLS_1_2" as const,
        },
      ],
    };
    return this.gateway(`find or create ${host}`, async (gateway) => {
      let name: NameTarget | undefined = (await this.domainNamesOf(gateway)).find(
        (n) => n.DomainName === host,
      );
      if (!name) {
        console.log(`Creating ${host}…`);
        name = await gateway.send(
          new CreateDomainNameCommand({ ...configuration, Tags: this.tags }),
        );
      } else if (name.DomainNameConfigurations?.[0]?.CertificateArn !== certificateArn) {
        name = await gateway.send(new UpdateDomainNameCommand(configuration));
      }
      const target = targetOf(name);
      if (!target) throw new Error(`API Gateway names no target for ${host}.`);
      return target;
    });
  }

  private async ensureMapping(host: string, apiId: string): Promise<void> {
    await this.gateway(`map ${host}`, async (gateway) => {
      const held = await gateway.send(new GetApiMappingsCommand({ DomainName: host }));
      for (const mapping of held.Items ?? []) {
        if (mapping.ApiId === apiId && !mapping.ApiMappingKey) return;
        await gateway.send(
          new DeleteApiMappingCommand({ DomainName: host, ApiMappingId: mapping.ApiMappingId }),
        );
      }
      await gateway.send(
        new CreateApiMappingCommand({ DomainName: host, ApiId: apiId, Stage: "$default" }),
      );
    });
  }

  // ── Removal ──────────────────────────────────────────────────────────────

  /** Each host's record goes first, so no record ever names a target that is gone. */
  private async removeNames(hosts: ReadonlySet<string>): Promise<void> {
    if (hosts.size === 0) return;
    const names = (await this.domainNames()).filter(
      (n) => hosts.has(n.DomainName ?? "") && this.owns(n.Tags),
    );
    for (const name of names) {
      const host = name.DomainName!;
      console.log(`Removing ${host}…`);
      const target = targetOf(name);
      // Whatever public DNS says now, because the name's target alone finds the
      // record, and the name goes next.
      const zone = await this.asBroker("find the domain's zone", (creds) =>
        findZoneInAccount(domainOf(host), creds),
      );
      if (zone && target) await this.removeRecord(zone.id, host, target);
      await this.gateway(`delete ${host}`, async (gateway) => {
        const mappings = await gateway
          .send(new GetApiMappingsCommand({ DomainName: host }))
          .catch(ignoring("NotFoundException"));
        for (const { ApiMappingId } of mappings?.Items ?? []) {
          await gateway.send(new DeleteApiMappingCommand({ DomainName: host, ApiMappingId }));
        }
        await gateway
          .send(new DeleteDomainNameCommand({ DomainName: host }))
          .catch(ignoring("NotFoundException"));
      });
    }
  }

  private async removeRecord(zoneId: string, host: string, target: AliasTarget): Promise<void> {
    const listed = await this.asBroker("read the address's record", (credentials) =>
      new Route53Client({ region: "us-east-1", credentials }).send(
        new ListResourceRecordSetsCommand({
          HostedZoneId: zoneId,
          StartRecordName: host,
          StartRecordType: "A",
          MaxItems: 1,
        }),
      ),
    );
    const record = listed.ResourceRecordSets?.[0];
    const ours =
      record?.Type === "A" &&
      normalizeRecordName(record.Name ?? "") === host &&
      normalizeRecordName(record.AliasTarget?.DNSName ?? "") === normalizeRecordName(target.name);
    if (ours) await this.changeRecord("DELETE", zoneId, host, target);
  }

  private async removeApis(): Promise<void> {
    const { region } = this.input;
    const own = await this.gateway("list the APIs", async (gateway) =>
      (await this.apis(gateway)).filter((a) => this.owns(a.Tags)),
    );
    for (const { ApiId } of own) {
      await this.asBroker("withdraw the API's right to call the broker", (credentials) =>
        new LambdaClient({ region, credentials })
          .send(
            new RemovePermissionCommand({
              FunctionName: this.functionArn(),
              StatementId: permissionId(ApiId!),
            }),
          )
          .catch(ignoring("ResourceNotFoundException")),
      );
      await this.gateway("delete the API", (gateway) =>
        gateway.send(new DeleteApiCommand({ ApiId })).catch(ignoring("NotFoundException")),
      );
    }
  }

  /**
   * Delete the address's certificates, except the live ones of `keepDomain`.
   * ACM releases a certificate some minutes after its domain name is gone.
   */
  private async removeCertificates(keepDomain?: string): Promise<void> {
    const unused = (await this.certificates()).filter(
      (c) => c.domain !== keepDomain || DEAD_STATUSES.has(c.status),
    );
    for (const { arn, domain } of unused) {
      console.log(`Deleting the certificate ${arn} for ${domain}…`);
      for (let waited = 0; ; waited += POLL_MS) {
        try {
          await this.asBroker("delete the certificate", (credentials) =>
            new ACMClient({ region: this.input.region, credentials })
              .send(new DeleteCertificateCommand({ CertificateArn: arn }))
              .catch(ignoring("ResourceNotFoundException")),
          );
          break;
        } catch (err) {
          if (!isNamed(err, "ResourceInUseException") || waited >= RELEASE_WAIT_MS) throw err;
        }
        await this.deps.sleep(POLL_MS);
      }
    }
  }

  // ── The live check ───────────────────────────────────────────────────────

  /**
   * Whether `connect.<domain>` leads straight to this cloud's gateway, and
   * nothing else serves its pages. Null when it does. Repeats a failed check
   * until `budgetMs` has passed, because DNS and the gateway settle in minutes.
   */
  private async check(budgetMs: number): Promise<FailedCheck | null> {
    for (let waited = 0; ; waited += POLL_MS) {
      const failed = await this.checkOnce();
      if (failed === null || waited >= budgetMs) return failed;
      await this.deps.sleep(POLL_MS);
    }
  }

  private async checkOnce(): Promise<FailedCheck | null> {
    const { gatewayHost, cloudfrontDomain, installedApps } = this.input;
    const { probe } = this.deps;
    const host = this.wanted!;

    if (!(await leadsToGateway(host, gatewayHost, probe))) return {};

    // The wildcard record leads every name under the domain to CloudFront, so
    // an attacker's DNS answer could bring a browser there under this name.
    for (const path of ["/connect", "/connect/authorize", "/connections", CONNECT_JWKS_ROUTE]) {
      const answer = await probe(host, path, cloudfrontDomain).then(
        ({ status }) => status,
        (err: unknown) => (isRefusedConnection(err) ? "refused" : "nothing"),
      );
      if (answer !== 403 && answer !== 404 && answer !== "refused") {
        return { unsafe: { path: `${path} through CloudFront`, answer: String(answer) } };
      }
    }

    for (const app of installedApps) {
      for (const path of [`/apps/${app}/`, `/apps/${app}/data/`]) {
        const answer = await probe(host, path).then(
          ({ status }) => status,
          () => "nothing",
        );
        if (answer !== 404) return { unsafe: { path, answer: String(answer) } };
      }
    }
    return null;
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  private functionArn(): string {
    const { region, accountId, stackPrefix } = this.input;
    return `arn:aws:lambda:${region}:${accountId}:function:${stackPrefix}-app-cloud-data-server-api`;
  }

  private owns(tags: Record<string, string> | undefined): boolean {
    return (
      tags?.["starkeep:appId"] === CONNECT_ADDRESS_TAG &&
      tags["starkeep:stackPrefix"] === this.input.stackPrefix
    );
  }

  private gateway<T>(label: string, use: (client: ApiGatewayV2Client) => Promise<T>): Promise<T> {
    const { region } = this.input;
    return this.asBroker(
      label,
      (credentials) => use(new ApiGatewayV2Client({ region, credentials })),
      GATEWAY_THROTTLED_WAIT_MS,
    );
  }

  private async apis(gateway: ApiGatewayV2Client): Promise<Api[]> {
    return everyPage((NextToken) => gateway.send(new GetApisCommand({ NextToken })));
  }

  private async domainNamesOf(gateway: ApiGatewayV2Client): Promise<DomainName[]> {
    return everyPage((NextToken) => gateway.send(new GetDomainNamesCommand({ NextToken })));
  }

  private domainNames(): Promise<DomainName[]> {
    return this.gateway("list the domain names", (gateway) => this.domainNamesOf(gateway));
  }

  private async changeRecord(
    action: "UPSERT" | "DELETE",
    zoneId: string,
    host: string,
    target: AliasTarget,
  ): Promise<void> {
    const record: ResourceRecordSet = {
      Name: host,
      Type: "A",
      AliasTarget: {
        DNSName: target.name,
        HostedZoneId: target.zoneId,
        EvaluateTargetHealth: false,
      },
    };
    await this.asBroker("write the address's record", (credentials) =>
      new Route53Client({ region: "us-east-1", credentials }).send(
        new ChangeResourceRecordSetsCommand({
          HostedZoneId: zoneId,
          ChangeBatch: { Changes: [{ Action: action, ResourceRecordSet: record }] },
        }),
      ),
    );
  }
}

/** A failed live check: what answered wrongly, or nothing when the name leads elsewhere. */
interface FailedCheck {
  unsafe?: { path: string; answer: string };
}

/** The name that API Gateway gave a domain name, for its record. */
interface AliasTarget {
  name: string;
  zoneId: string;
}

type NameTarget = Pick<DomainName, "DomainNameConfigurations">;

function targetOf(name: NameTarget | undefined): AliasTarget | undefined {
  const { ApiGatewayDomainName, HostedZoneId } = name?.DomainNameConfigurations?.[0] ?? {};
  if (!ApiGatewayDomainName || !HostedZoneId) return undefined;
  return { name: ApiGatewayDomainName, zoneId: HostedZoneId };
}

/** The statement's id on the broker's function, one for each API. */
function permissionId(apiId: string): string {
  return `connect-address-${apiId}`;
}

async function everyPage<T>(
  read: (token: string | undefined) => Promise<{ Items?: T[]; NextToken?: string }>,
): Promise<T[]> {
  const items: T[] = [];
  let token: string | undefined;
  do {
    const page = await read(token);
    items.push(...(page.Items ?? []));
    token = page.NextToken;
  } while (token);
  return items;
}

function isNamed(err: unknown, name: string): boolean {
  return (err as { name?: string } | null)?.name === name;
}

function ignoring(name: string): (err: unknown) => undefined {
  return (err) => {
    if (!isNamed(err, name)) throw err;
    return undefined;
  };
}

/** Whether a browser would have shown no page: no connection, or no valid certificate. */
function isRefusedConnection(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code ?? "";
  return (
    ["ECONNREFUSED", "ECONNRESET", "EPROTO", "ERR_TLS_CERT_ALTNAME_INVALID"].includes(code) ||
    code.startsWith("ERR_SSL_")
  );
}

const domainOf = (connectHost: string) => connectHost.replace(/^connect\./, "");

const returnAddressOf = (host: string) => `https://${host}${CONNECT_CALLBACK_ROUTE}`;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
