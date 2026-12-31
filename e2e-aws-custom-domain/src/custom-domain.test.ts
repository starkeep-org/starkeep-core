/**
 * Custom domains against real AWS and real DNS.
 *
 * Unit tests and the IAM simulator use inputs the test supplies. This suite
 * proves what only the real services can: that ACM issues through real DNS
 * validation and CloudFront accepts the certificate and the alias; that IAM's
 * record-name condition admits Route53's own normalization of real requests;
 * that the narrowed temp-policy wildcards admit every call Pulumi makes; that
 * PutRolePolicy takes the two-domain temp policy; that sessions work on both
 * hosts in a real browser; that the preflight reads real ListResourceRecordSets
 * output; and that the teardown script deletes what an attach created. The
 * consent pages' own address (STA-300) adds the rights of API Gateway's domain
 * names, which the IAM simulator does not model, and the browser's own cookie
 * rules between names under one domain. The sign-in page's own address adds the
 * rights that AWS checks inside Cognito's calls, and the one long answer that
 * starts a sign-in in a real browser.
 *
 * Every per-run record lands in the operator's dedicated test zone
 * (STARKEEP_AWS_CUSTOM_DOMAIN_ZONE), under names unique to the run. The
 * README's "Safety" section lists the layers that keep the run away from live
 * resources; the preconditions and postconditions below are two of them.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { get as httpsGet } from "node:https";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ApiGatewayV2Client,
  CreateApiCommand,
  DeleteApiCommand,
  GetApisCommand,
} from "@aws-sdk/client-apigatewayv2";
import { CloudFrontClient, DescribeFunctionCommand } from "@aws-sdk/client-cloudfront";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  CLIENT_DOCUMENT_PATH,
  CliFailure,
  CliTimeout,
  REGION,
  STACK_PREFIX,
  TEARDOWN,
  TEARDOWN_HOOK_TIMEOUT_MS,
  callMcpTool,
  chromium,
  cloudAppTokens,
  connectMcpClient,
  createDelegationToken,
  defineOAuthSteps,
  ensureBootstrapStack,
  openConsentPage,
  probeApp,
  readConfig,
  refuseUnlessDisposable,
  renewMcpClient,
  revokeMcpClient,
  trackRunOutcome,
  runInstallCli,
  runCliProcess,
  runPaths,
  runTeardownScript,
  signInAdmin,
  signInTestAdmin,
  signInWithBrowser,
  stackConfigFrom,
  stopLiveCliProcesses,
  watchPageProblems,
  writeConfig,
  type AdminCredentials,
  type InstallerScript,
  type Browser,
  type McpClientOptions,
  type MemoryProvider,
  type Page,
  type TestStackConfig,
} from "@starkeep/e2e-aws";
import {
  CONNECT_ADDRESS_SWITCH_WAIT_MS,
  CONNECT_ADDRESS_TTL_MS,
  idTokenClaims,
  SIGN_IN_ADDRESS_SWITCH_WAIT_MS,
  signInAddressProblem,
  signInHostOf,
} from "@starkeep/protocol-primitives";
import {
  attachTempDomainAddressesPolicy,
  detachTempDomainAddressesPolicy,
  roleChain,
} from "@starkeep/admin-installer";
import {
  deleteSignInAddressParameter,
  putSignInAddressParameter,
} from "@starkeep/admin-installer/app-creds";
import { probeHttps } from "@starkeep/admin-installer/connect-probe";
import { retryOnAccessDenied } from "@starkeep/admin-installer/retry-on-access-denied";
import {
  findHostedZone,
  type ConnectAddressState,
  type CustomDomainStatus,
  type KeptCertificate,
} from "@starkeep/admin-installer/custom-domain";
import { createRecordWithBytes, solidPng, type LdsApp } from "@starkeep/e2e";
import { signedFetch, USER_TOKEN_HEADER, type AppCredentials } from "@starkeep/app-client";
import {
  NO_CONNECT_ADDRESS,
  connectResources,
  connectionsPageHost,
  parameterStoreLateness,
  plantedCookies,
  plantedHeaders,
  watchConnectionsPage,
  type Seen,
} from "./connect.js";
import { CUSTOM_DOMAIN_SUITE_ENABLED, CUSTOM_DOMAIN_ZONE } from "./env.js";
import {
  namedSignInHost,
  pageCookieDeletions,
  plantedLeft,
  plantedPageCookies,
  signInAddress,
  signInPageHost,
  watchSignInPage,
} from "./sign-in.js";
import {
  TestZoneWriter,
  ambientCredentials,
  certificatesFor,
  distributionServing,
  foreignToSuite,
  normalizeName,
  parentZoneOf,
  publiclyDelegated,
  recordSets,
  recordSetsText,
  recordsAtOrUnder,
  zoneNamed,
  type ZoneRef,
} from "./zone.js";

type Config = TestStackConfig & {
  customDomain?: string;
  customDomainStatus?: CustomDomainStatus;
  customDomainAttempted?: string;
  customDomainKept?: KeptCertificate;
  connectAddress?: ConnectAddressState;
  cloudfrontDomain?: string;
};

const ZONE = CUSTOM_DOMAIN_ZONE ?? "";
const RUN_ID = randomBytes(3).toString("hex");
const RUN_PREFIX = `${STACK_PREFIX}-${RUN_ID}`;
const FIRST = `${RUN_PREFIX}.${ZONE}`;
const SECOND = `${RUN_PREFIX}-b.${ZONE}`;
/** TEST-NET-1: routes nowhere. */
const FOREIGN_ADDRESS = "192.0.2.1";
/**
 * Each CLI call's limit, below the suite's 60-minute steps: a certificate
 * validation and a CloudFront change outlast the journey's limits.
 */
const CLI_LIMIT = { timeoutMs: 50 * 60_000 };
/** A `starkeep cloud domain` status read or refusal deploys nothing. */
const STARKEEP_CLI_LIMIT_MS = 10 * 60_000;

/** The operator's own deployments, which the run must leave exactly as it found them. */
function liveConfigs(): Array<{ path: string; config: Config }> {
  const paths = new Set([join(homedir(), ".starkeep", "config.json")]);
  if (process.env.STARKEEP_DIR) paths.add(join(process.env.STARKEEP_DIR, "config.json"));
  return [...paths]
    .filter((p) => existsSync(p))
    .map((path) => ({ path, config: JSON.parse(readFileSync(path, "utf-8")) as Config }));
}

/**
 * What the run must not change outside the test zone: the parent zone's record
 * sets, and each live deployment's custom domain, its records and its
 * certificate.
 */
async function snapshotOutsideTestZone(parent: ZoneRef | null): Promise<string> {
  const parts: string[] = [];
  if (parent) parts.push(`zone ${parent.name}\n${recordSetsText(await recordSets(parent.id))}`);
  for (const { path, config } of liveConfigs()) {
    const domain = config.customDomainStatus?.name ?? config.customDomain;
    if (!domain) continue;
    const zone = await longestZoneFor(domain);
    const records = zone ? recordSetsText(recordsAtOrUnder(await recordSets(zone.id), domain)) : "";
    const certificates = (await certificatesFor([domain])).map((c) =>
      JSON.stringify({ arn: c.arn, status: c.status, inUseBy: c.inUseBy }),
    );
    parts.push(`live ${path}: ${domain}\n${records}\n${certificates.join("\n")}`);
  }
  return parts.join("\n\n");
}

async function longestZoneFor(domain: string): Promise<ZoneRef | null> {
  return (await zoneNamed(domain)) ?? (await parentZoneOf(domain));
}

/**
 * Retry a fetch through DNS propagation and CloudFront deployment.
 *
 * `consecutive` asks for that many good answers in a row, a second apart.
 * Each request can land on another edge server, and each server takes up
 * the published edge functions, which carry the address map, on its own
 * clock, so one good answer says little about the next request.
 *
 * Every attempt opens a new connection. Node's fetch keeps one connection
 * open and sends the next request on it, and one connection reaches one edge
 * server, so a streak on it proves only that server current. APP-LIFE-292's
 * check failed that way: ten forwards in a row on one connection, then a
 * request on another connection met a server that still held the old entry.
 */
async function fetchEventually(
  url: string,
  init?: RequestInit,
  ok: (r: Response) => boolean = (r) => r.status < 500,
  attempts = 60,
  consecutive = 1,
): Promise<Response> {
  let last: unknown;
  let streak = 0;
  const headers = new Headers(init?.headers);
  headers.set("connection", "close");
  for (let i = 0; i < attempts * consecutive; i++) {
    try {
      const res = await fetch(url, { ...init, headers });
      if (ok(res)) {
        if (++streak >= consecutive) return res;
        await new Promise((r) => setTimeout(r, 1_000));
        continue;
      }
      last = new Error(
        `${res.status} from ${url} at edge ${res.headers.get("x-amz-cf-pop") ?? "unknown"}`,
      );
    } catch (err) {
      last = err;
    }
    streak = 0;
    await new Promise((r) => setTimeout(r, 10_000));
  }
  throw new Error(`${url} never answered as expected: ${String(last)}`);
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Run the `starkeep` CLI against the test stack's state directory, as the
 * admin whose session the suite saved there. The terminal's AWS credentials
 * stay out: every command here runs in the admin lane. No command here runs
 * an install, which would take the stack's ephemeral flag away.
 */
async function runStarkeep(
  dataDir: string,
  args: string[],
): Promise<{ code: number; output: string; result: Record<string, any> | null }> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("AWS_")),
  ) as NodeJS.ProcessEnv;
  console.log(`\n[custom-domain] starkeep ${args.join(" ")}`);
  let code: number;
  let output: string;
  try {
    output = await runCliProcess(
      process.execPath,
      [join(REPO_ROOT, "scripts", "starkeep.mjs"), ...args],
      {
        label: `starkeep ${args.join(" ")}`,
        timeoutMs: STARKEEP_CLI_LIMIT_MS,
        cwd: REPO_ROOT,
        env: { ...env, STARKEEP_DIR: dataDir },
        echo: false,
      },
    );
    code = 0;
  } catch (err) {
    // A refusal is an answer the steps assert on; a call past its limit is not.
    if (!(err instanceof CliFailure) || err instanceof CliTimeout) throw err;
    code = err.exitCode ?? 1;
    output = err.output;
  }
  const last = output
    .split("\n")
    .filter((l) => l.startsWith('{"type":"result"'))
    .at(-1);
  return { code, output, result: last ? JSON.parse(last) : null };
}

/** Good answers in a row before an address move counts as reaching the edge. */
const EDGE_STEADY = 10;

// The title stays the same on every run, because scenarios cite these tests by
// full name. The zone, prefix and run go to the log instead.
(CUSTOM_DOMAIN_SUITE_ENABLED ? describe : describe.skip)(
  "custom domains on a dedicated, delegated test zone",
  () => {
    // The journey's run-state directory, so a stack a journey run kept warm
    // serves this suite too.
    const paths = runPaths(STACK_PREFIX);
    let zone: ZoneRef;
    let writer: TestZoneWriter;
    let parent: ZoneRef | null = null;
    let before: string | undefined;
    let config: Config;
    let admin: AdminCredentials;
    const outcome = trackRunOutcome();

    beforeAll(() => {
      console.log(`[custom-domain] zone ${ZONE}, stack prefix ${STACK_PREFIX}, run ${RUN_ID}`);
      // A live deployment's prefix stops the suite before any AWS call. Such a
      // run started nothing, so the afterAll prints no advice for debugging.
      refuseUnlessDisposable(STACK_PREFIX);
      // A throw below skips every step; the run still counts as failed.
      outcome.markFailed();
      expect(ZONE).not.toBe("");
      outcome.clearFailed();
    });

    // Postconditions. They run whatever happened above, and only read: a
    // failed run tears nothing down, and leaves the stack for inspection.
    afterAll(async () => {
      // Nothing a timed-out step left running may outlive the suite.
      await stopLiveCliProcesses();
      if (outcome.failed) {
        console.log(
          "[custom-domain] run failed; leaving the test stack and its records up for debugging. " +
            `Records for this run sit under ${RUN_PREFIX}*.${ZONE}.`,
        );
      }
      if (before === undefined) return;
      const after = await snapshotOutsideTestZone(parent);
      expect(after, "the run changed DNS or a certificate outside the test zone").toBe(before);
    });

    function writeDomain(domain: string | undefined): void {
      config = readConfig(paths) as Config;
      if (domain) config.customDomain = domain;
      else delete config.customDomain;
      writeConfig(paths, config);
    }

    /**
     * Run an installer CLI as the admin. The admin's AWS credentials end after
     * an hour, and a run takes longer, so each call signs in again.
     */
    async function runInstaller(script: InstallerScript, args: string[] = []): Promise<string> {
      const { session } = await signInTestAdmin(paths, config);
      return runInstallCli(script, args, paths, session, CLI_LIMIT);
    }

    async function installCloudDataServer(): Promise<string> {
      const output = await runInstaller("cli-install-cloud-data-server", ["--ephemeral"]);
      config = readConfig(paths) as Config;
      return output;
    }

    /** The distribution's certificates for `domain`, without the one of `connect.<domain>`. */
    async function stackCertificates(domain: string) {
      return (await certificatesFor([domain])).filter(
        (c) =>
          c.tags["starkeep:stackPrefix"] === STACK_PREFIX &&
          c.tags["starkeep:appId"] !== "connect-address",
      );
    }

    // ---- The consent pages' own address (STA-300) ---------------------------

    const gatewayUrl = () => config.apiGatewayUrl!.replace(/\/+$/, "");
    const gatewayHost = () => new URL(gatewayUrl()).host;

    /**
     * Run the update again while the last one left something of an earlier
     * address. AWS holds a certificate for some minutes after its last use, so
     * one or two more updates are part of the design.
     */
    async function finishConnectAddress(): Promise<void> {
      const wanted = config.customDomainStatus?.name;
      for (let run = 0; run < 3; run++) {
        const left = (config.connectAddress?.domains ?? []).filter((d) => d !== wanted);
        if (left.length === 0) return;
        console.log(`[custom-domain] ${config.connectAddress?.message}`);
        await installCloudDataServer();
      }
    }

    /** Assert that the consent pages answer on `connect.<domain>`, and nothing older is left. */
    async function expectConnectReady(domain: string): Promise<void> {
      const host = `connect.${domain}`;
      await finishConnectAddress();
      expect(config.connectAddress).toMatchObject({ state: "ready", host, domains: [domain] });
      const held = await connectResources(STACK_PREFIX, REGION);
      const target = held.names[0]?.target ?? "";
      const api = held.apis[0]?.id ?? "";
      expect(target).not.toBe("");
      expect(held).toEqual({
        apis: [{ id: api, ownAddress: false }],
        names: [{ host, target, apis: [api] }],
        certificates: [{ domain, status: "ISSUED" }],
        live: { gatewayHost: gatewayHost(), connectHost: host, forwards: true },
      });
      const records = recordsAtOrUnder(await recordSets(zone.id), host);
      expect(records.map((r) => [r.Type, normalizeName(r.AliasTarget?.DNSName ?? "")])).toEqual([
        ["A", normalizeName(target)],
      ]);
      // Until each copy of the broker reads the switch again, some links still
      // open the gateway's own page, and one good look proves nothing.
      await new Promise((r) => setTimeout(r, CONNECT_ADDRESS_SWITCH_WAIT_MS));
      await expect
        .poll(() => connectionsPageHost(gatewayUrl()), { timeout: 180_000, interval: 5_000 })
        .toBe(host);
    }

    /** What a member met at the gateway's link to the connections page during each switch. */
    const seen: Record<string, Seen> = {};
    /** What a member met who started a sign-in during each switch. */
    const signInSeen: Record<string, Seen> = {};

    /** Run `update` while loops open the connections page and start sign-ins. */
    async function watched(name: string, update: () => Promise<unknown>): Promise<void> {
      const pages = watchConnectionsPage(gatewayUrl());
      const signIns = watchSignInPage(gatewayUrl());
      try {
        await update();
      } finally {
        [seen[name], signInSeen[name]] = await Promise.all([pages.stop(), signIns.stop()]);
        for (const [what, { failures, lost, hosts }] of [
          ["the pages", seen[name]],
          ["the sign-ins", signInSeen[name]],
        ] as const) {
          console.log(`[custom-domain] ${what} during ${name}: ${hosts.join(" → ")}`);
          for (const f of failures) console.log(`[custom-domain]   no page: ${f}`);
          for (const l of lost) console.log(`[custom-domain]   no answer of the gateway: ${l}`);
        }
      }
    }

    // ---- The sign-in page's own address (STA-300) ----------------------------

    /**
     * Assert that new sign-ins open `auth.<domain>`. The installer's outcome
     * comes first, because a failed setup names AWS's own words there.
     */
    async function expectSignInReady(domain: string): Promise<void> {
      const host = signInHostOf(domain);
      expect(config.connectAddress?.signIn).toEqual({ state: "ready", host });
      const [certificate] = await stackCertificates(domain);
      expect(await signInAddress(host, REGION)).toEqual({
        userPoolId: config.userPoolId,
        certificateArn: certificate?.arn,
      });
      expect(await namedSignInHost(STACK_PREFIX, REGION)).toBe(host);
      // The wildcard record leads there, so the zone holds no record of its own.
      expect(recordsAtOrUnder(await recordSets(zone.id), host)).toEqual([]);
      await expectSignInsOpen(host);
    }

    /** Wait until a new sign-in opens `host`. The broker reads the switch again within a minute. */
    async function expectSignInsOpen(host: string): Promise<void> {
      await expect
        .poll(() => signInPageHost(gatewayUrl()), { timeout: 180_000, interval: 5_000 })
        .toBe(host);
    }

    /** Assert that AWS holds no address `auth.<domain>`. */
    async function expectNoSignInAddress(domain: string): Promise<void> {
      expect(await signInAddress(signInHostOf(domain), REGION)).toBeNull();
    }

    /** Assert that the account holds nothing of the address. */
    async function expectNoConnectAddress(): Promise<void> {
      expect(await connectResources(STACK_PREFIX, REGION)).toEqual(NO_CONNECT_ADDRESS);
    }

    /** An MCP client of the probe app on `host`, which the admin approves on `pagesHost`. */
    const mcpClient = (browser: Browser, host: string, pagesHost: string): McpClientOptions => ({
      browser,
      serverUrl: `https://${host}/apps/${probeApp.appId}${probeApp.outsideClient!.mcpPath}`,
      appUrl: `https://${host}/apps/${probeApp.appId}`,
      gatewayUrl: gatewayUrl(),
      // An app on the cloudfront.net address names the gateway on every cloud.
      issuerUrl: host === config.cloudfrontDomain ? gatewayUrl() : `https://${pagesHost}`,
      pagesHost,
      admin,
    });

    /**
     * Install the probe app again, so that its client document names `host`, the
     * cloud's main address. The build writes the document for the address of its
     * install, and the consent page refuses a document that names another one.
     */
    async function renewClientDocument(host: string): Promise<void> {
      await runInstaller("cli-install-app", [probeApp.appId]);
      const document = `https://${host}/apps/${probeApp.appId}${CLIENT_DOCUMENT_PATH}`;
      const named = async () =>
        ((await (await fetch(document)).json()) as { client_id: string }).client_id;
      await expect.poll(named, { timeout: 180_000, interval: 5_000 }).toBe(document);
    }

    /** Connect a program that holds a connection to another issuer, reach the app, and end it. */
    const reconnect = async (domain: string, earlier: MemoryProvider): Promise<void> => {
      await renewClientDocument(domain);
      await withBrowser(async (browser) => {
        const options = mcpClient(browser, domain, `connect.${domain}`);
        // A copy of the broker keeps the earlier list of hosts for five
        // minutes, so several looks in a row must find the new one.
        const { host, pathname } = new URL(options.serverUrl);
        const document = `https://${host}/.well-known/oauth-protected-resource${pathname}`;
        const described = async () => {
          const looks = new Set<string>();
          for (let i = 0; i < 5; i++) looks.add(await (await fetch(document)).text());
          return [...looks].map((text) => JSON.parse(text) as Record<string, unknown>);
        };
        await expect.poll(described, { timeout: 420_000, interval: 5_000 }).toEqual([
          expect.objectContaining({
            resource: options.serverUrl,
            authorization_servers: [options.issuerUrl],
          }),
        ]);
        const provider = await connectMcpClient({ ...options, earlier });
        const { access_token } = provider.saved!;
        const listed = await callMcpTool(options.serverUrl, access_token, "list_records");
        expect(listed.status, JSON.stringify(listed.body)).toBe(200);
        await revokeMcpClient(options, provider);
      });
    };

    /** The program that the admin connected on the first name. */
    let onFirst: MemoryProvider | undefined;

    /** Run `use` with a headless browser of its own. */
    async function withBrowser<T>(use: (browser: Browser) => Promise<T>): Promise<T> {
      const browser = await chromium.launch();
      try {
        return await use(browser);
      } finally {
        await browser.close();
      }
    }

    /** Assert that nothing of `domain` is left: no record, and no certificate. */
    async function expectGone(domain: string): Promise<void> {
      const left = recordsAtOrUnder(await recordSets(zone.id), domain);
      expect(left.map((r) => `${r.Type} ${normalizeName(r.Name ?? "")}`)).toEqual([]);
      expect(await stackCertificates(domain)).toEqual([]);
    }

    /**
     * Assert that a removal kept `domain`'s certificate on the distribution,
     * with no alias and no A record, and kept the validation record so the
     * certificate keeps renewing. ACM holds a certificate for up to an hour
     * after CloudFront falls back to its default certificate, so a removal
     * never takes that path.
     */
    async function expectKept(domain: string): Promise<void> {
      const atOrUnder = recordsAtOrUnder(await recordSets(zone.id), domain);
      expect(atOrUnder.filter((r) => normalizeName(r.Name ?? "") === domain)).toEqual([]);
      expect(atOrUnder.map((r) => r.Type)).toEqual(["CNAME"]);
      const certificates = await stackCertificates(domain);
      expect(certificates).toHaveLength(1);
      const serving = await distributionServing(config.cloudfrontDomain!);
      expect(serving.aliases).not.toContain(domain);
      expect(serving.certificateArn).toBe(certificates[0]!.arn);
      expect(config.customDomainKept).toMatchObject({ name: domain, mode: "route53" });
    }

    /** Assert that `domain` is attached in Route53 mode and serves the cloud. */
    async function expectAttached(domain: string): Promise<void> {
      expect(config.customDomainStatus).toMatchObject({
        name: domain,
        mode: "route53",
        status: "active",
      });
      expect(config.publicBaseUrl).toBe(`https://${domain}`);
      const [certificate] = await stackCertificates(domain);
      expect(certificate?.status).toBe("ISSUED");

      const atName = recordsAtOrUnder(await recordSets(zone.id), domain).filter(
        (r) => normalizeName(r.Name ?? "") === domain,
      );
      expect(atName.map((r) => r.Type)).toEqual(["A"]);
      expect(normalizeName(atName[0]!.AliasTarget?.DNSName ?? "")).toBe(config.cloudfrontDomain);

      // The wildcard name, which apps' own addresses resolve through
      // (CLOUD-SETUP-095), and a certificate that covers it.
      const wildcard = recordsAtOrUnder(await recordSets(zone.id), domain).filter(
        (r) => normalizeName(r.Name ?? "") === `*.${domain}`,
      );
      expect(wildcard.map((r) => r.Type)).toEqual(["A"]);
      expect(normalizeName(wildcard[0]!.AliasTarget?.DNSName ?? "")).toBe(config.cloudfrontDomain);
      const serving = await distributionServing(config.cloudfrontDomain!);
      expect(serving.aliases).toEqual(expect.arrayContaining([domain, `*.${domain}`]));
      expect(config.customDomainStatus?.wildcard).toBe(true);

      const res = await fetchEventually(`https://${domain}/apps/${probeApp.appId}`);
      expect((res.headers.get("via") ?? "").toLowerCase()).toContain("cloudfront");
    }

    // ---- 1. Preconditions ---------------------------------------------------

    it("refuses to start anywhere but a dedicated, delegated test zone", async () => {
      for (const { path, config: live } of liveConfigs()) {
        expect(
          live.stackPrefix,
          `${path} is a live deployment with the test prefix ${STACK_PREFIX}`,
        ).not.toBe(STACK_PREFIX);
      }

      const found = await zoneNamed(ZONE);
      expect(found, `the account holds no public zone named ${ZONE}`).not.toBeNull();
      zone = found!;
      expect(
        await publiclyDelegated(zone),
        `public DNS does not delegate ${ZONE}; run scripts/setup-e2e-dns-zone.sh ${ZONE}`,
      ).toBe(true);

      const foreign = foreignToSuite(await recordSets(zone.id), ZONE, STACK_PREFIX);
      expect(foreign, `${ZONE} serves records the suite did not write`).toEqual([]);

      // Each code path picks the longest zone that ends a name; the test names
      // must resolve to the test zone, never to its parent.
      const creds = await ambientCredentials(REGION);
      for (const name of [FIRST, SECOND]) {
        expect((await findHostedZone(name, creds))?.id).toBe(zone.id);
        // A name too long for auth.<name> keeps the sign-in page on the AWS
        // address, and every step on it would fail an hour later.
        expect(signInAddressProblem(name), `auth.${name}`).toBeNull();
      }

      writer = new TestZoneWriter(zone, RUN_PREFIX);
      parent = await parentZoneOf(ZONE);
      before = await snapshotOutsideTestZone(parent);
    });

    it("brings up the test stack's bootstrap layer and signs the admin in", async () => {
      const { outputs } = await ensureBootstrapStack({ stackPrefix: STACK_PREFIX, region: REGION });
      config = stackConfigFrom(readConfig(paths), STACK_PREFIX, outputs, probeApp.appDir);
      writeConfig(paths, config);
      ({ admin } = await signInTestAdmin(paths, config));
    });

    // ---- 2. Preflight refusal -----------------------------------------------

    it("refuses a domain that already holds a record the stack did not write", async () => {
      const foreign = {
        Name: `${FIRST}.`,
        Type: "A" as const,
        TTL: 60,
        ResourceRecords: [{ Value: FOREIGN_ADDRESS }],
      };
      await writer.create(foreign);
      try {
        writeDomain(FIRST);
        const failure = await installCloudDataServer().then(
          () => undefined,
          (err: unknown) => err,
        );
        expect(failure, "the install attached a domain that held a foreign record").toBeInstanceOf(
          CliFailure,
        );
        expect((failure as CliFailure).output).toContain(`A ${FIRST} (${FOREIGN_ADDRESS})`);
        expect(await stackCertificates(FIRST)).toEqual([]);
      } finally {
        await writer.delete(foreign);
      }
    });

    // ---- 3. Attach ----------------------------------------------------------

    it("starts the first setup on a cloud whose consent pages members already open", async () => {
      // The configuration keeps the gateway's address after an uninstall, so
      // only an answer shows that the cloud is still there.
      if (config.apiGatewayUrl) {
        const answers = await connectionsPageHost(gatewayUrl()).catch(() => null);
        if (answers) return;
      }
      writeDomain(undefined);
      await installCloudDataServer();
      expect(await connectionsPageHost(gatewayUrl())).toBe(gatewayHost());
    });

    it("attaches the first name: certificate issued, one A alias, canonical", async () => {
      writeDomain(FIRST);
      await watched("the first setup", installCloudDataServer);
      await expectAttached(FIRST);

      const parameter = await new SSMClient({ region: REGION }).send(
        new GetParameterCommand({
          Name: `/${STACK_PREFIX}/app-creds/_cloudfront-signing`,
          WithDecryption: true,
        }),
      );
      const signing = JSON.parse(parameter.Parameter!.Value!) as {
        domain: string;
        hosts: string[];
      };
      expect(signing.domain).toBe(FIRST);
      expect(signing.hosts).toEqual([FIRST, config.cloudfrontDomain]);
    });

    it("brings the sign-in page to auth.<domain> in the same update, without a record of its own (CLOUD-SETUP-843)", async () => {
      await expectSignInReady(FIRST);
    });

    it("serves the consent and connections pages on connect.<domain> after the same update (CLOUD-SETUP-861)", async () => {
      await expectConnectReady(FIRST);
    });

    it("answers no consent path through CloudFront under any name, and no app's path on connect.<domain> (ACCESS-864)", async () => {
      const paths = ["/connect", "/connect/authorize", "/connections", "/connect/jwks.json"];
      for (const name of [FIRST, `dice.${FIRST}`, `connect.${FIRST}`, config.cloudfrontDomain!]) {
        for (const path of paths) {
          const { status } = await probeHttps(name, path, config.cloudfrontDomain!);
          expect([403, 404], `${path} under ${name}`).toContain(status);
        }
      }
      for (const path of [`/apps/${probeApp.appId}/`, `/apps/${probeApp.appId}/data/`, "/"]) {
        const { status } = await probeHttps(`connect.${FIRST}`, path);
        expect(status, path).toBe(404);
      }
    });

    it("leads the gateway's links to connect.<domain> with the query unchanged, and forwards nothing that a program reads (ACCESS-868)", async () => {
      const query = `?app=${probeApp.appId}&name=a%20b+c&x=%2F`;
      for (const path of ["/connect", "/connections", "/connect/authorize"]) {
        const res = await fetch(`${gatewayUrl()}${path}${query}`, { redirect: "manual" });
        expect(res.status, path).toBe(302);
        // The approval of a program says where it began, because `iss` rests on it.
        const mark = path === "/connect/authorize" ? "&starkeep_issuer=gateway" : "";
        expect(res.headers.get("location")).toBe(`https://connect.${FIRST}${path}${query}${mark}`);
        expect(res.headers.get("cache-control")).toContain("no-store");
      }
      for (const path of ["/connect/jwks.json", "/.well-known/oauth-authorization-server"]) {
        const res = await fetch(`${gatewayUrl()}${path}`, { redirect: "manual" });
        expect(res.status, path).toBe(200);
      }
      const token = await fetch(`${gatewayUrl()}/connect/token`, {
        method: "POST",
        redirect: "manual",
        body: new URLSearchParams({ grant_type: "refresh_token" }),
      });
      expect(token.status).toBe(400);
    });

    it("gives the setup no right to delete another API of the stack", async () => {
      // The IAM simulator does not model these rights. One API carries the
      // address's tags and one does not. Both belong to this step alone.
      const { awsCredentials } = await signInAdmin(config, admin);
      const chain = {
        baseCredentials: { ...awsCredentials, expiration: new Date(Date.now() + 3600_000) },
        region: REGION,
      };
      const managerRole = config.managerRoleArn!;
      const accountId = config.accountId!;
      const brokerRole = `arn:aws:iam::${accountId}:role/${STACK_PREFIX}-app-cloud-data-server-role`;
      const manager = await roleChain([managerRole], chain);
      const operator = new ApiGatewayV2Client({ region: REGION });
      const created: string[] = [];
      const create = async (appId: string) => {
        const { ApiId } = await operator.send(
          new CreateApiCommand({
            Name: `${RUN_PREFIX}-rights-${appId}`,
            ProtocolType: "HTTP",
            Tags: { "starkeep:stackPrefix": STACK_PREFIX, "starkeep:appId": appId },
          }),
        );
        created.push(ApiId!);
        return ApiId!;
      };
      try {
        const own = await create("connect-address");
        const other = await create("suite-decoy");
        await attachTempDomainAddressesPolicy(
          { stackPrefix: STACK_PREFIX, accountId, region: REGION, hosts: [`connect.${FIRST}`] },
          manager,
        );
        const credentials = await roleChain([managerRole, brokerRole], chain);
        const broker = new ApiGatewayV2Client({ region: REGION, credentials });
        // A new policy takes effect after a while, so a refusal proves the
        // tag only once the same session may delete the tagged API.
        await retryOnAccessDenied("list the APIs", () => broker.send(new GetApisCommand({})));
        await retryOnAccessDenied("delete the tagged API", () =>
          broker.send(new DeleteApiCommand({ ApiId: own })),
        );
        await expect(broker.send(new DeleteApiCommand({ ApiId: other }))).rejects.toMatchObject({
          name: "AccessDeniedException",
        });
      } finally {
        await detachTempDomainAddressesPolicy(STACK_PREFIX, manager);
        for (const ApiId of created) {
          await operator.send(new DeleteApiCommand({ ApiId })).catch((err: { name?: string }) => {
            if (err.name !== "NotFoundException") throw err;
          });
        }
      }
    });

    it("shows the attached domain and a passing check through the CLI (CLOUD-SETUP-179, CLOUD-SETUP-853)", async () => {
      // Public DNS may take a moment to answer for the new records.
      let last: Awaited<ReturnType<typeof runStarkeep>> | undefined;
      for (let attempt = 0; attempt < 12; attempt++) {
        last = await runStarkeep(paths.dataDir, ["cloud", "domain", "--json"]);
        const check = last.result?.data?.check;
        if (
          check?.pointsAtDistribution &&
          check?.wildcardPointsAtDistribution &&
          check?.connectAnswers &&
          check?.signInAnswers
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 10_000));
      }
      expect(last!.code, last!.output).toBe(0);
      expect(last!.result).toMatchObject({
        ok: true,
        data: {
          domain: FIRST,
          status: { name: FIRST, mode: "route53", status: "active", wildcard: true },
          check: {
            pointsAtDistribution: true,
            wildcardPointsAtDistribution: true,
            connectAnswers: true,
            signInAnswers: true,
          },
          connectAddress: { state: "ready", host: `connect.${FIRST}` },
          signInPage: signInHostOf(FIRST),
          ownAddresses: true,
          records: [],
        },
      });
    });

    it("refuses through the CLI a domain that holds a record the stack did not write, before saving it (CLOUD-SETUP-186)", async () => {
      const foreign = {
        Name: `${SECOND}.`,
        Type: "A" as const,
        TTL: 60,
        ResourceRecords: [{ Value: FOREIGN_ADDRESS }],
      };
      await writer.create(foreign);
      try {
        // No --yes: a sign-in without the record read would stop at the
        // question with status 3, never at an install.
        const { code, output } = await runStarkeep(paths.dataDir, [
          "cloud",
          "domain",
          "set",
          SECOND,
        ]);
        expect(output).toContain(`A ${SECOND} (${FOREIGN_ADDRESS})`);
        expect(code, output).toBe(1);
        expect((readConfig(paths) as Config).customDomain).toBe(FIRST);
      } finally {
        await writer.delete(foreign);
      }
    });

    it("installs Drive and the probe app in the cloud", async () => {
      // Drive first: the broker reads the app registry and the OAuth metadata
      // as Drive, so a stack no journey run kept warm needs it too.
      await runInstaller("cli-install-drive");
      // On the shared address, which the sessions below sign in on. The
      // app's own address comes in step 6 (APP-LIFE-291's --shared-address).
      await runInstaller("cli-install-app", [probeApp.appId, "--shared-address"]);
      // On a kept stack the probe app may already be installed and following
      // the default, so the domain attach above moved it to its own address.
      // The reinstall writes `shared` back; wait until every edge server reads
      // it, on both names, before the sessions below sign in there.
      for (const host of [FIRST, config.cloudfrontDomain!]) {
        await fetchEventually(
          `https://${host}/apps/${probeApp.appId}/`,
          {
            redirect: "manual",
            headers: {
              "sec-fetch-site": "none",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          },
          (r) => r.status !== 301,
          60,
          EDGE_STEADY,
        );
      }
    });

    // ---- 4. The sign-in page on auth.<domain> --------------------------------

    /** The path that starts a sign-in to the probe app, and the page it returns to. */
    const returnTo = `/apps/${probeApp.appId}/?from=sign-in`;
    const startPath = `/auth/start?${new URLSearchParams({ app: probeApp.appId, return: returnTo })}`;

    /** The host and the path of a tab's address, without its query, which can carry a code. */
    const placeOf = (tab: Page) => {
      const { host, pathname } = new URL(tab.url());
      return `${host}${pathname}`;
    };

    /** The hosts whose sign-in form the tab opened, from now on. */
    function signInFormsOf(tab: Page): Set<string> {
      const hosts = new Set<string>();
      tab.on("request", (r) => {
        const { host, pathname } = new URL(r.url());
        if (r.isNavigationRequest() && pathname === "/login") hosts.add(host);
      });
      return hosts;
    }

    /** Start a sign-in on the main address, and end it as the admin on the page it returns to. */
    async function signInFromStart(tab: Page): Promise<void> {
      await openConsentPage(tab, `https://${FIRST}${startPath}`, admin.email, admin.password);
      const signedIn = tab.getByRole("button", { name: probeApp.browser!.signedInControl });
      const shown = await signedIn.waitFor({ timeout: 60_000 }).then(
        () => true,
        () => false,
      );
      expect(shown, `the sign-in ended on ${placeOf(tab)}`).toBe(true);
      expect(placeOf(tab)).toBe(`${FIRST}/apps/${probeApp.appId}/`);
      expect(new URL(tab.url()).search).toBe("?from=sign-in");
      const session = (await tab.context().cookies(`https://${FIRST}${returnTo}`)).find(
        (c) => c.name === "sk_token",
      );
      const { email } = idTokenClaims(session?.value ?? "");
      expect(email === admin.email, "the app opened in the admin's own account").toBe(true);
    }

    /** The status of a POST to the app's session route, sent from the app's own page. */
    const sessionStatus = (tab: Page, action: "refresh" | "sign-out") =>
      tab.evaluate(
        async (path) => (await fetch(path, { method: "POST" })).status,
        `/apps/${probeApp.appId}/api/session/${action}`,
      );

    describe("the sign-in page on auth.<domain>", () => {
      let browser: Browser;
      /** One member's browser, which AWS's page remembers from step to step. */
      let member: Awaited<ReturnType<Browser["newContext"]>>;
      beforeAll(async () => {
        browser = await chromium.launch();
        member = await browser.newContext();
      });
      afterAll(async () => {
        await browser?.close();
      });

      it("starts a sign-in with one whole answer that clears other pages' cookies (ACCESS-860)", async () => {
        // Without a browser, so a red step names AWS or the broker.
        for (const start of [`${FIRST}${startPath}`, `connect.${FIRST}/connections`]) {
          const from = start.split("?", 1)[0]!;
          const res = await fetch(`https://${start}`, { redirect: "manual" });
          const cookies = res.headers.getSetCookie();
          const { count, bytes } = pageCookieDeletions(cookies);
          console.log(
            `[custom-domain] ${from} answered ${res.status}, ${count} deletions, ${bytes} bytes`,
          );
          expect(res.status, from).toBe(302);
          expect(new URL(res.headers.get("location")!).host, from).toBe(signInHostOf(FIRST));
          // The test domain has parents enough to fill the broker's 8,000 bytes.
          expect(bytes, from).toBeGreaterThan(7_800);
          expect(bytes, from).toBeLessThanOrEqual(8_000);
          expect(cookies.length, `${from} keeps the sign-in's own cookie`).toBeGreaterThan(count);
        }
      });

      it("signs in from /auth/start in a real browser and lands on the page it asked for (ACCESS-856)", async () => {
        const tab = await member.newPage();
        const forms = signInFormsOf(tab);
        await signInFromStart(tab);
        expect([...forms]).toEqual([signInHostOf(FIRST)]);
        await tab.close();
      });

      it("signs in from the connections page in a real browser and lands on it (ACCESS-856)", async () => {
        const context = await browser.newContext();
        const tab = await context.newPage();
        const forms = signInFormsOf(tab);
        await openConsentPage(
          tab,
          `https://connect.${FIRST}/connections`,
          admin.email,
          admin.password,
        );
        const shown = await tab
          .getByText("Signed in as")
          .waitFor({ timeout: 60_000 })
          .then(
            () => true,
            () => false,
          );
        expect(shown, `the sign-in ended on ${placeOf(tab)}`).toBe(true);
        expect(placeOf(tab)).toBe(`connect.${FIRST}/connections`);
        expect((await tab.content()).includes(admin.email), "the page names the admin").toBe(true);
        expect([...forms]).toEqual([signInHostOf(FIRST)]);
        await context.close();
      });

      it("clears the cookies that a closed page planted for the sign-in page, and keeps AWS's own (ACCESS-860)", async () => {
        const page = await member.newPage();
        await page.goto(`https://${FIRST}/apps/${probeApp.appId}/`, { waitUntil: "load" });
        // The cloud's domain, where its apps can write, and the parent above it.
        const planted = plantedPageCookies([FIRST, ZONE]);
        await page.evaluate((cookies) => {
          for (const c of cookies) document.cookie = c;
        }, planted);
        // The browser stores what a page writes to `document.cookie` a moment later.
        const held = async () => plantedLeft(await member.cookies());
        await expect.poll(held, { timeout: 10_000 }).toHaveLength(planted.length);
        const before = await held();
        expect(before.filter((c) => c.endsWith("partitioned"))).toHaveLength(planted.length / 2);
        await page.close();

        const tab = await member.newPage();
        await signInFromStart(tab);
        await tab.close();
        const cookies = await member.cookies();
        expect(plantedLeft(cookies)).toEqual([]);
        // The first sign-in left it there, so this one could go on without the password.
        // AWS names its host in the cookie's `Domain`, so the browser lists it with a dot.
        const ownHosts = [signInHostOf(FIRST), `.${signInHostOf(FIRST)}`];
        const own = cookies.filter((c) => ownHosts.includes(c.domain)).map((c) => c.name);
        expect(own).toContain("cognito");
      });
    });

    // ---- 5. Sessions on both hosts ------------------------------------------

    describe("sessions on both hosts, in a real browser", () => {
      let browser: Browser;
      beforeAll(async () => {
        browser = await chromium.launch();
      });
      afterAll(async () => {
        await browser?.close();
      });

      for (const which of ["custom domain", "cloudfront.net name"] as const) {
        it(`signs in, refreshes and signs out on the ${which}`, async () => {
          const host = which === "custom domain" ? FIRST : config.cloudfrontDomain!;
          const appUrl = `https://${host}/apps/${probeApp.appId}/`;
          const context = await browser.newContext();
          const page = await context.newPage();
          const problems = watchPageProblems(page);
          try {
            // An anonymous page goes to the app's sign-in page on the same host.
            await fetchEventually(appUrl);
            await page.goto(appUrl, { waitUntil: "load" });
            expect(new URL(page.url()).host).toBe(host);
            await page.getByRole("button", { name: "Sign in" }).waitFor({ timeout: 30_000 });

            // A sign-in that begins on this host finishes on it.
            await signInWithBrowser({
              page,
              appUrl,
              email: admin.email,
              password: admin.password,
              signedInControl: probeApp.browser!.signedInControl,
              problemReport: problems,
            });
            expect(new URL(page.url()).host).toBe(host);

            // Refresh: drop the short-lived token, as its expiry would, and let
            // the page's own POST mint another from sk_session. The request
            // carries this host's Origin, which the CSRF check must accept.
            await context.clearCookies({ name: "sk_token" });
            const refreshed = await page.evaluate(
              async (path) => (await fetch(path, { method: "POST" })).status,
              `/apps/${probeApp.appId}/api/session/refresh`,
            );
            expect(refreshed, problems()).toBe(200);
            expect((await context.cookies()).some((c) => c.name === "sk_token")).toBe(true);

            const signedOut = await page.evaluate(
              async (path) => (await fetch(path, { method: "POST" })).status,
              `/apps/${probeApp.appId}/api/session/sign-out`,
            );
            expect(signedOut, problems()).toBe(200);

            // A page on another site is refused, whatever cookies it rides on.
            const foreign = await fetch(
              `https://${host}/apps/${probeApp.appId}/api/session/refresh`,
              {
                method: "POST",
                headers: { origin: "https://evil.example" },
              },
            );
            expect(foreign.status).toBe(403);
          } finally {
            await context.close();
          }
        });
      }
    });

    // An OAuth client finds the metadata at its well-known location on the
    // host it called, so each host's document must name that host: RFC 9728
    // and the MCP SDK refuse a resource that differs from the server URL.
    for (const which of ["custom domain", "cloudfront.net name"] as const) {
      it(`serves OAuth discovery on the ${which}, naming that host`, async () => {
        const host = which === "custom domain" ? FIRST : config.cloudfrontDomain!;
        const mcp = `https://${host}/apps/${probeApp.appId}/mcp`;
        const bare = await fetch(mcp, { method: "POST", body: "{}" });
        expect(bare.status).toBe(401);
        const res = await fetch(
          `https://${host}/.well-known/oauth-protected-resource/apps/${probeApp.appId}/mcp`,
        );
        expect(res.status).toBe(200);
        const doc = (await res.json()) as { resource: string; authorization_servers: string[] };
        expect(doc.resource).toBe(mcp);
        expect(doc.authorization_servers).toEqual([
          which === "custom domain" ? `https://connect.${FIRST}` : gatewayUrl(),
        ]);
      });
    }

    // The official MCP SDK connects to the probe app through the domain, and
    // the member approves on the domain's consent pages.
    describe("an MCP client on the domain, approved on connect.<domain> (ACCESS-867)", () => {
      defineOAuthSteps({
        config: () => config,
        appId: probeApp.appId,
        mcpPath: probeApp.outsideClient!.mcpPath,
        admin: () => admin,
        pagesHost: () => `connect.${FIRST}`,
      });
    });

    it("keeps a browser's session and a connected program through a switch of the sign-in address (ACCESS-855, ACCESS-859)", async () => {
      // The switch alone, as the installer makes it before it changes a domain.
      const target = {
        stackPrefix: STACK_PREFIX,
        region: REGION,
        awsCreds: await ambientCredentials(REGION),
      };
      const aws = config.cognitoDomain!;
      const settled = () => new Promise((r) => setTimeout(r, SIGN_IN_ADDRESS_SWITCH_WAIT_MS));
      await withBrowser(async (browser) => {
        const context = await browser.newContext();
        const tab = await context.newPage();
        await signInFromStart(tab);
        const options = mcpClient(browser, FIRST, `connect.${FIRST}`);
        const program = await connectMcpClient(options);
        const works = async (when: string) => {
          await context.clearCookies({ name: "sk_token" });
          expect(await sessionStatus(tab, "refresh"), when).toBe(200);
          await renewMcpClient(program, options.serverUrl);
          const { access_token } = program.saved!;
          const listed = await callMcpTool(options.serverUrl, access_token, "list_records");
          expect(listed.status, when).toBe(200);
        };

        expect(await deleteSignInAddressParameter(target)).toBe(true);
        try {
          await settled();
          await expectSignInsOpen(aws);
          await works("on the AWS address");
          const fresh = await (await browser.newContext()).newPage();
          const forms = signInFormsOf(fresh);
          await signInFromStart(fresh);
          expect([...forms]).toEqual([aws]);
        } finally {
          await putSignInAddressParameter({ ...target, signInHost: signInHostOf(FIRST) });
        }
        await settled();
        await expectSignInsOpen(signInHostOf(FIRST));
        await works("back on auth.<domain>");
        expect(await sessionStatus(tab, "sign-out")).toBe(200);
        await revokeMcpClient(options, program);
      });
    });

    // ---- 6. Signed bytes on the custom host ---------------------------------

    // A signed file link from the main address, which the own-address steps
    // move onto the app's own address (CLOUD-RUN-080).
    let signedFileUrl = "";

    it("mints signed URLs on the custom host, and the edge enforces them", async () => {
      const secret = await new SSMClient({ region: REGION }).send(
        new GetParameterCommand({
          Name: `/${STACK_PREFIX}/app-creds/${probeApp.appId}`,
          WithDecryption: true,
        }),
      );
      const creds: AppCredentials = {
        appId: probeApp.appId,
        hmacSecret: (JSON.parse(secret.Parameter!.Value!) as { hmacSecret: string }).hmacSecret,
        dataServerUrl: `${config.apiGatewayUrl}/apps/${probeApp.appId}`,
      };
      const { idToken } = await cloudAppTokens(config, admin.email, admin.password);
      const cloudProbe: LdsApp = {
        ...creds,
        fetch: (path, init) =>
          signedFetch(creds, path, {
            ...init,
            headers: { ...(init?.headers ?? {}), [USER_TOKEN_HEADER]: idToken },
          }),
      };

      const bytes = solidPng([...randomBytes(3)] as [number, number, number], 24);
      const { record } = await createRecordWithBytes(cloudProbe, { bytes });
      const minted = await cloudProbe.fetch(`/data/records/${record.id}/file-url`);
      expect(minted.status).toBe(200);
      const { url } = (await minted.json()) as { url: string };
      const signed = new URL(url);
      expect(signed.host).toBe(FIRST);
      signedFileUrl = url;

      const res = await fetchEventually(url, undefined, (r) => r.status === 200);
      expect(Buffer.from(await res.arrayBuffer()).equals(bytes)).toBe(true);

      const tampered = new URL(url);
      const signature = tampered.searchParams.get("Signature")!;
      tampered.searchParams.set(
        "Signature",
        (signature[0] === "A" ? "B" : "A") + signature.slice(1),
      );
      expect((await fetch(tampered)).status).toBe(403);
      expect((await fetch(`https://${FIRST}${signed.pathname}`)).status).toBe(403);

      // The app asks at the gateway's address, and the answer names the domain (SHARED-1075).
      const links = await cloudProbe.fetch("/data/public-shares");
      expect(links.status).toBe(200);
      expect(await links.json()).toMatchObject({ mainBaseUrl: `https://${FIRST}` });
    });

    // ---- 6b. An app's own address (STA-95) ---------------------------------
    //
    // The probe app moves to its own address for these steps and back to the
    // shared address after them, so the steps above and below keep running
    // it on the shared address. The edge checks sign in through the cloud-apps
    // client and send the cookies themselves; the browser step then signs in
    // for real, through the main host's callback and the handoff back.

    describe("an app on its own address", () => {
      const own = () => `${probeApp.appId}.${FIRST}`;
      const page = "/apps/" + probeApp.appId;
      /** A path behind the session authorizer, which no public path names. */
      const gated = `${page}/own-address-check`;
      let idToken: string;

      /**
       * A GET as a browser sends it, with the fetch metadata the edge and the
       * session authorizer read. Through `node:https`, not `fetch`: Node's
       * fetch sets `Sec-Fetch-Mode: cors` whatever the caller passes, which
       * turns every navigation into a script's request.
       */
      function browserFetch(
        url: string,
        opts: { cookie?: string; site?: string; mode?: string; dest?: string } = {},
      ): Promise<Response> {
        return new Promise((resolve, reject) => {
          const req = httpsGet(
            url,
            {
              headers: {
                ...(opts.cookie ? { cookie: opts.cookie } : {}),
                "sec-fetch-site": opts.site ?? "same-origin",
                "sec-fetch-mode": opts.mode ?? "cors",
                "sec-fetch-dest": opts.dest ?? "empty",
              },
            },
            (res) => {
              res.resume();
              res.on("end", () => {
                const headers = new Headers();
                for (const [name, value] of Object.entries(res.headers)) {
                  if (value !== undefined) {
                    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
                  }
                }
                resolve(new Response(null, { status: res.statusCode ?? 0, headers }));
              });
            },
          );
          req.on("error", reject);
        });
      }

      /**
       * One browser for ACCESS-256 and the platform's sign-out. Its managed
       * login session carries from one step to the next, as a member's does.
       */
      let remembered: Awaited<ReturnType<Browser["newContext"]>> | undefined;
      let rememberedBrowser: Browser | undefined;
      afterAll(async () => {
        await rememberedBrowser?.close();
      });

      /** The browser the earlier ACCESS-256 step signed in with. */
      function rememberedContext() {
        if (!remembered) throw new Error("the ACCESS-256 step on the shared address did not run");
        return remembered;
      }

      /**
       * Open the app's page on a host where the browser holds no session of
       * the app, choose Sign in, and report what came first: the app signed
       * in, or the managed login page asking for the email or the password.
       */
      async function signInAgain(
        tab: Page,
        appUrl: string,
      ): Promise<"signed in" | "asked" | "neither"> {
        await tab.goto(appUrl, { waitUntil: "load" });
        await tab.getByRole("button", { name: "Sign in" }).click({ timeout: 30_000 });
        const settle = (what: "signed in" | "asked", wait: Promise<void>) =>
          wait.then(
            () => what,
            () => "neither" as const,
          );
        return await Promise.race([
          settle(
            "signed in",
            tab
              .getByRole("button", { name: probeApp.browser!.signedInControl })
              .waitFor({ state: "visible", timeout: 120_000 }),
          ),
          settle(
            "asked",
            tab
              .locator('input[type="password"], input[name="username"], input[type="email"]')
              .first()
              .waitFor({ state: "visible", timeout: 120_000 }),
          ),
        ]);
      }

      it("moves the probe app to its own address, the default on a custom domain (APP-LIFE-288, APP-LIFE-292)", async () => {
        // Back to the default, which is the own address here. Nothing deploys.
        const output = await runInstaller("cli-set-app-address", [probeApp.appId, "default"]);
        expect(output).toContain(`https://${own()}${page}`);
        ({ idToken } = await cloudAppTokens(config, admin.email, admin.password));
        // The address map and the wildcard record take a moment to reach the edge.
        await fetchEventually(
          `https://${own()}${gated}`,
          { headers: { cookie: `__Host-sk_token=${idToken}` } },
          (r) => r.status !== 404 && r.status !== 403,
          60,
          EDGE_STEADY,
        );
        // Each edge server takes up the map on its own clock, so the main
        // address's forward can lag the own address by a while.
        await fetchEventually(
          `https://${FIRST}${page}/`,
          {
            redirect: "manual",
            headers: {
              "sec-fetch-site": "none",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          },
          (r) => r.status === 301,
          60,
          EDGE_STEADY,
        );
      });

      it("keeps the address map in the edge functions, which read no key value store (CLOUD-SETUP-382)", async () => {
        // The functions' own descriptions, which cost nothing: every call to a
        // key value store's API bills, a list of the stores included (STA-409).
        const cloudfront = new CloudFrontClient({ region: "us-east-1" });
        for (const name of [
          `${STACK_PREFIX}-signed-out-redirect`,
          `${STACK_PREFIX}-app-asset-host`,
        ]) {
          const got = await cloudfront.send(
            new DescribeFunctionCommand({ Name: name, Stage: "LIVE" }),
          );
          const stores = got.FunctionSummary?.FunctionConfig?.KeyValueStoreAssociations;
          expect(stores?.Quantity ?? 0, name).toBe(0);
        }
      });

      it("forwards a navigation on the main address to the app's own address (ACCESS-235)", async () => {
        const res = await browserFetch(`https://${FIRST}${page}/scores?week=3`, {
          site: "none",
          mode: "navigate",
          dest: "document",
        });
        expect(res.status).toBe(301);
        expect(res.headers.get("location")).toBe(`https://${own()}${page}/scores?week=3`);
      });

      it("forwards a navigation on the cloudfront.net name to the app's own address (ACCESS-246)", async () => {
        const res = await fetchEventually(
          `https://${config.cloudfrontDomain!}${page}/scores?week=3`,
          {
            redirect: "manual",
            headers: {
              "sec-fetch-site": "none",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          },
          (r) => r.status === 301,
        );
        expect(res.headers.get("location")).toBe(`https://${own()}${page}/scores?week=3`);
      });

      it("finds nothing on the own address but the app's own pages (CLOUD-RUN-078, CLOUD-RUN-079)", async () => {
        for (const path of [
          "/apps/photos/",
          "/",
          "/public-shares/none/items",
          "/sites/blog/",
          "/apps/photos/_immutable/app.js",
        ]) {
          const res = await browserFetch(`https://${own()}${path}`, {
            mode: "navigate",
            dest: "document",
          });
          expect(res.status, path).toBe(404);
        }
        const unowned = await browserFetch(`https://chess.${FIRST}/apps/chess/`, {
          mode: "navigate",
          dest: "document",
        });
        expect(unowned.status).toBe(404);
      });

      it("refuses the member's cookie on a request from a sibling app's page (ACCESS-237)", async () => {
        const cookie = `__Host-sk_token=${idToken}`;
        const fromSibling = await browserFetch(`https://${own()}${gated}`, {
          cookie,
          site: "same-site",
          mode: "cors",
        });
        expect(fromSibling.status).toBe(403);
        // The same cookie from the app's own page passes the authorizer.
        const fromOwnPage = await browserFetch(`https://${own()}${gated}`, { cookie });
        expect(fromOwnPage.status).not.toBe(403);
        // A followed link still opens the app signed in.
        const followed = await browserFetch(`https://${own()}${gated}`, {
          cookie,
          site: "same-site",
          mode: "navigate",
          dest: "document",
        });
        expect(followed.status).not.toBe(403);
      });

      it("refuses the member's main-address cookie on a request from a shared-address page (ACCESS-248)", async () => {
        const fromSharedPage = await browserFetch(`https://${FIRST}${gated}`, {
          cookie: `sk_token=${idToken}`,
        });
        // The edge removes the cookie; the gateway answers 401 for a missing
        // identity source and the authorizer 403 for an empty one.
        expect([401, 403]).toContain(fromSharedPage.status);
        const signIn = await browserFetch(
          `https://${FIRST}/auth/start?app=${probeApp.appId}&return=${page}/`,
          { site: "none", mode: "navigate", dest: "document" },
        );
        expect(signIn.status).toBe(301);
        expect(signIn.headers.get("location")).toBe(
          `https://${own()}/auth/start?app=${probeApp.appId}&return=${page}/`,
        );
      });

      it("ignores a plain sk_token on the own address, as a planted cookie would be (ACCESS-239)", async () => {
        const planted = await browserFetch(`https://${own()}${gated}`, {
          cookie: `sk_token=${idToken}`,
        });
        expect(planted.status).toBe(403);
        const navigation = await browserFetch(`https://${own()}${page}/scores`, {
          cookie: `sk_token=${idToken}`,
          mode: "navigate",
          dest: "document",
        });
        expect(navigation.status).toBe(302);
        expect(navigation.headers.get("location")).toBe(`${page}/sign-in`);
      });

      it("refuses a signed file link on the own address with access denied (CLOUD-RUN-080)", async () => {
        expect(signedFileUrl).not.toBe("");
        const signed = new URL(signedFileUrl);
        const res = await browserFetch(`https://${own()}${signed.pathname}${signed.search}`, {
          mode: "navigate",
          dest: "document",
        });
        expect(res.status).toBe(403);
      });

      it("tells the browser to show the app's pages in no frame from another address (ACCESS-247)", async () => {
        const res = await browserFetch(`https://${own()}${page}/`, {
          cookie: `__Host-sk_token=${idToken}`,
          mode: "navigate",
          dest: "document",
        });
        expect(res.status).toBeLessThan(400);
        expect(res.headers.get("x-frame-options")).toBe("SAMEORIGIN");
      });

      it("signs in, refreshes and signs out on the own address, in a real browser (ACCESS-236)", async () => {
        const appUrl = `https://${own()}${page}/`;
        const browser = await chromium.launch();
        const context = await browser.newContext();
        const tab = await context.newPage();
        const problems = watchPageProblems(tab);
        try {
          await tab.goto(appUrl, { waitUntil: "load" });
          expect(new URL(tab.url()).host).toBe(own());
          await tab.getByRole("button", { name: "Sign in" }).waitFor({ timeout: 30_000 });

          // The managed login page returns to the main host's callback, which
          // hands the session back to the own address under a one-time code.
          await signInWithBrowser({
            page: tab,
            appUrl,
            email: admin.email,
            password: admin.password,
            signedInControl: probeApp.browser!.signedInControl,
            problemReport: problems,
          });
          expect(new URL(tab.url()).host).toBe(own());
          const cookies = await context.cookies();
          const onOwn = cookies.filter((c) => c.domain === own()).map((c) => c.name);
          expect(onOwn).toEqual(expect.arrayContaining(["__Host-sk_session", "__Host-sk_token"]));
          // The main host keeps no session of the app.
          expect(cookies.some((c) => c.domain === FIRST && c.name.startsWith("sk_session"))).toBe(
            false,
          );

          await context.clearCookies({ name: "__Host-sk_token" });
          const refreshed = await tab.evaluate(
            async (path) => (await fetch(path, { method: "POST" })).status,
            `${page}/api/session/refresh`,
          );
          expect(refreshed, problems()).toBe(200);
          expect((await context.cookies()).some((c) => c.name === "__Host-sk_token")).toBe(true);

          const signedOut = await tab.evaluate(
            async (path) => (await fetch(path, { method: "POST" })).status,
            `${page}/api/session/sign-out`,
          );
          expect(signedOut, problems()).toBe(200);
          expect(
            (await context.cookies()).some(
              (c) => c.domain === own() && c.name === "__Host-sk_session",
            ),
          ).toBe(false);
        } finally {
          await context.close();
          await browser.close();
        }
      });

      it("creates a token and turns a job on at connect.<domain>, each on a page that names the account (ACCESS-129, APP-DATA-093)", async () => {
        const client = `domain-${RUN_ID}`;
        const pagesHost = `connect.${FIRST}`;
        await withBrowser(async (browser) => {
          const tab = await browser.newPage();
          const token = await createDelegationToken(tab, {
            gatewayUrl: gatewayUrl(),
            appId: probeApp.appId,
            client,
            mode: "read",
            ...admin,
          });
          expect(new URL(tab.url()).host).toBe(pagesHost);
          const { serverUrl } = mcpClient(browser, FIRST, pagesHost);
          const listed = await callMcpTool(serverUrl, token, "list_records");
          expect(listed.status, JSON.stringify(listed.body)).toBe(200);

          const query = new URLSearchParams({ app: probeApp.appId, job: probeApp.job!, tz: "UTC" });
          const link = `${gatewayUrl()}/connect/job?${query}`;
          await openConsentPage(tab, link, admin.email, admin.password);
          const turnOn = tab.getByRole("button", { name: "Turn the job on" });
          await turnOn.waitFor();
          expect(new URL(tab.url()).host).toBe(pagesHost);
          expect(await tab.content()).toContain(admin.email);
          await tab.locator('input[name="when"][value="manual"]').check();
          await turnOn.click();
          await tab.getByRole("heading", { name: "Background job on" }).waitFor();

          // Both stand in the member's list, which ends them.
          for (const [name, end] of [
            [probeApp.job!, "Turn off"],
            [client, "Revoke"],
          ]) {
            await openConsentPage(tab, `${gatewayUrl()}/connections`, admin.email, admin.password);
            const row = tab
              .getByRole("row")
              .filter({ hasText: name })
              .filter({ has: tab.getByRole("button", { name: end }) });
            await row.getByRole("button", { name: end }).click();
            // An error page has no such row either, so the list itself must show.
            const list = tab.getByText("Signed in as");
            await expect
              .poll(async () => [await list.count(), await row.count()], { timeout: 30_000 })
              .toEqual([1, 0]);
          }
        });
      });

      it("creates nothing on a sign-in that the member did not start, and names the account (ACCESS-865)", async () => {
        const pages = `https://connect.${FIRST}`;
        const token = { path: `/connect?app=${probeApp.appId}`, button: "Create the token" };
        const job = {
          path: `/connect/job?app=${probeApp.appId}&job=${probeApp.job}&tz=UTC`,
          button: "Turn the job on",
        };
        await withBrowser(async (browser) => {
          const tab = await browser.newPage();
          const list = async () => {
            const { email, password } = admin;
            await openConsentPage(tab, `${pages}/connections`, email, password);
            await tab.getByText("Signed in as").waitFor();
            return tab.getByRole("row").allInnerTexts();
          };
          const before = await list();
          for (const { path, button } of [token, job]) {
            for (const form of Object.keys(plantedHeaders("", ""))) {
              const where = `${path}, ${form}`;
              // Somebody else starts the sign-in and keeps its cookie.
              const started = await fetch(`${pages}${path}`, { redirect: "manual" });
              const [name, value] = started.headers
                .getSetCookie()
                .map((c) => c.split(";", 1)[0]!.split("="))
                .find(([n]) => n === "__Host-sk_connect")!;
              // The member's browser is signed in at the managed login page, so
              // it returns with a code at once, and holds no such cookie.
              await tab.goto(started.headers.get("location")!);
              const back = new URL(tab.url());
              expect(back.searchParams.get("code"), `${where}: ${back.pathname}`).toBeTruthy();

              const answer = await fetch(back, {
                redirect: "manual",
                headers: { cookie: plantedHeaders(name!, value!)[form]! },
              });
              const html = await answer.text();
              const asks = html.includes(button);
              // The page may hold a form's secrets or a token, so a failure prints
              // its first sentence alone.
              const told = `${where}: ${answer.status} ${/<p>(.*?)<\/p>/.exec(html)?.[1]}`;
              console.log(`[custom-domain] ${told}`);
              if (form === "exact") expect(asks, told).toBe(true);
              const expected = asks ? admin.email : "was started elsewhere. Start again.";
              expect(html.includes(expected), told).toBe(true);
              expect(/skd_|Background job on/.test(html), told).toBe(false);
            }
          }
          expect(await list()).toEqual(before);
        });
      });

      it("approves a program beside the cookies that an app's own page planted, in a real browser (ACCESS-865)", async () => {
        const { plain, prefixed } = plantedCookies(FIRST);
        await withBrowser(async (browser) => {
          const options = mcpClient(browser, FIRST, `connect.${FIRST}`);
          // connectMcpClient checks the account that the page names, and that
          // nothing is approved before the member's click.
          const provider = await connectMcpClient({
            ...options,
            prepare: async (tab) => {
              await tab.goto(`https://${own()}${page}/`, { waitUntil: "load" });
              expect(new URL(tab.url()).host).toBe(own());
              await tab.evaluate(
                (cookies) => {
                  for (const c of cookies) document.cookie = c;
                },
                [...plain, ...prefixed],
              );
              const names = (await tab.context().cookies())
                .filter((c) => c.value === "planted")
                .map((c) => c.name);
              // The browser refuses the pages' real names from another host.
              expect(names.sort()).toEqual(plain.map((c) => c.split("=")[0]).sort());
            },
          });
          const { access_token } = provider.saved!;
          const listed = await callMcpTool(options.serverUrl, access_token, "list_records");
          expect(listed.status, JSON.stringify(listed.body)).toBe(200);
          await revokeMcpClient(options, provider);
          onFirst = provider;
        });
      });

      it("returns the probe app to the shared address, and the old address forwards a bookmark (APP-LIFE-292)", async () => {
        await runInstaller("cli-set-app-address", [probeApp.appId, "shared"]);
        const bookmark = `${page}/scores?week=3`;
        await fetchEventually(
          `https://${own()}${bookmark}`,
          {
            redirect: "manual",
            headers: {
              "sec-fetch-site": "none",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          },
          (r) => r.status === 301 && r.headers.get("location") === `https://${FIRST}${bookmark}`,
          60,
          EDGE_STEADY,
        );
        // Anything but a navigation to the app's pages finds nothing there. An
        // edge server that still reads the old entry passes the request to the
        // app, whose gate answers 401 without the session cookie, so the check
        // waits for every server it reaches to read the new one.
        const data = await fetchEventually(
          `https://${own()}${gated}`,
          {
            headers: {
              cookie: `__Host-sk_token=${idToken}`,
              "sec-fetch-site": "same-origin",
              "sec-fetch-dest": "empty",
            },
          },
          (r) => r.status === 404,
          60,
          EDGE_STEADY,
        );
        expect(data.status).toBe(404);
        // The main address stops forwarding once every edge location reads
        // the deleted entry.
        const res = await fetchEventually(
          `https://${FIRST}${page}/`,
          {
            redirect: "manual",
            headers: {
              cookie: `sk_token=${idToken}`,
              "sec-fetch-site": "none",
              "sec-fetch-mode": "navigate",
              "sec-fetch-dest": "document",
            },
          },
          (r) => r.status !== 301,
          60,
          EDGE_STEADY,
        );
        expect(res.status).not.toBe(301);
      });

      it("signs in to the app on a second host without the password while the managed login page remembers the member (ACCESS-256, shared address)", async () => {
        // The suite installs one app with pages. The probe app on a second
        // host stands in for a second app: the browser holds no session of
        // it there, and every app signs in through the same cloud-apps client.
        const navigation = {
          redirect: "manual" as const,
          headers: {
            "sec-fetch-site": "none",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        };
        for (const host of [FIRST, config.cloudfrontDomain!]) {
          await fetchEventually(
            `https://${host}${page}/`,
            navigation,
            (r) => r.status !== 301,
            60,
            EDGE_STEADY,
          );
        }
        rememberedBrowser = await chromium.launch();
        remembered = await rememberedBrowser.newContext();
        const tab = await remembered.newPage();
        const problems = watchPageProblems(tab);
        await signInWithBrowser({
          page: tab,
          appUrl: `https://${FIRST}${page}/`,
          email: admin.email,
          password: admin.password,
          signedInControl: probeApp.browser!.signedInControl,
          problemReport: problems,
        });

        const second = config.cloudfrontDomain!;
        expect(await signInAgain(tab, `https://${second}${page}/`), problems()).toBe("signed in");
        expect(new URL(tab.url()).host).toBe(second);
        await tab.close();
      });

      it("puts the probe app back on the default, so a domain change moves it (APP-LIFE-295)", async () => {
        await runInstaller("cli-set-app-address", [probeApp.appId, "default"]);
        await fetchEventually(
          `https://${own()}${gated}`,
          { headers: { cookie: `__Host-sk_token=${idToken}` } },
          (r) => r.status !== 404 && r.status !== 403,
          60,
          EDGE_STEADY,
        );
      });

      it("signs in to the app on its own address without the password while the managed login page remembers the member (ACCESS-256, own address)", async () => {
        const tab = await rememberedContext().newPage();
        const problems = watchPageProblems(tab);
        expect(await signInAgain(tab, `https://${own()}${page}/`), problems()).toBe("signed in");
        expect(new URL(tab.url()).host).toBe(own());
        const onOwn = (await rememberedContext().cookies())
          .filter((c) => c.domain === own())
          .map((c) => c.name);
        expect(onOwn).toEqual(expect.arrayContaining(["__Host-sk_session", "__Host-sk_token"]));
        await tab.close();
      });

      it("signs out on the own address through the managed login page's logout, and the next sign-in asks for the password (ACCESS-236, ACCESS-045)", async () => {
        const context = rememberedContext();
        const tab = await context.newPage();
        const problems = watchPageProblems(tab);
        const hops: string[] = [];
        tab.on("request", (r) => {
          if (r.isNavigationRequest() && r.frame() === tab.mainFrame()) hops.push(r.url());
        });
        await tab.goto(`https://${own()}/auth/sign-out?app=${probeApp.appId}`, {
          waitUntil: "load",
        });
        await tab.waitForURL((u) => u.host === own() && u.pathname.startsWith(`${page}/`), {
          timeout: 60_000,
        });
        // Through the main host, the managed login page's logout, and the
        // main host's return, then back to the own address.
        const hosts = hops.map((u) => `${new URL(u).host}${new URL(u).pathname}`);
        expect(hosts, `${hops.join("\n")}${problems()}`).toEqual(
          expect.arrayContaining([
            `${own()}/auth/sign-out`,
            `${FIRST}/auth/sign-out`,
            `${signInHostOf(FIRST)}/logout`,
            `${FIRST}/auth/signed-out`,
          ]),
        );
        expect(
          (await context.cookies()).some(
            (c) => c.domain === own() && c.name === "__Host-sk_session",
          ),
        ).toBe(false);
        // The managed login page forgot the member too.
        expect(await signInAgain(tab, `https://${own()}${page}/`), problems()).toBe("asked");
        await tab.close();
      });
    });

    // ---- 7. Change ----------------------------------------------------------

    it("changes to the second name and deletes the records of the first", async () => {
      writeDomain(SECOND);
      await watched("the change", installCloudDataServer);
      await expectAttached(SECOND);
      expect(recordsAtOrUnder(await recordSets(zone.id), FIRST)).toEqual([]);
    });

    it("moves the sign-in page from the first name over the AWS address to the second (CLOUD-SETUP-850)", async () => {
      await expectSignInReady(SECOND);
      await expectNoSignInAddress(FIRST);
      const { hosts: met } = signInSeen["the change"]!;
      const hosts = [signInHostOf(FIRST), config.cognitoDomain!, signInHostOf(SECOND)];
      expect(met[0]).toBe(hosts[0]);
      expect(met).toContain(hosts[1]);
      for (const host of met) expect(hosts).toContain(host);
    });

    it("deletes the first name's certificate with a later update, once AWS has released it (CLOUD-SETUP-903)", async () => {
      // The sign-in page's old address held the certificate until the update's last phase.
      if ((await stackCertificates(FIRST)).length > 0) {
        expect(config.connectAddress?.domains).toContain(FIRST);
      }
      await finishConnectAddress();
      await expectGone(FIRST);
    });

    it("moves the consent pages from the first name over the gateway to the second (CLOUD-SETUP-869)", async () => {
      const { hosts: met } = seen["the change"]!;
      // Each copy of the broker reads the switch on its own clock, so the page
      // may move back and forth for a minute. It never leads anywhere else.
      const hosts = [`connect.${FIRST}`, gatewayHost(), `connect.${SECOND}`];
      expect(met[0]).toBe(hosts[0]);
      expect(met).toContain(hosts[1]);
      for (const host of met) expect(hosts).toContain(host);
      await expectConnectReady(SECOND);
    });

    it("moves the probe app, which follows the default, to its own address under the second name (APP-LIFE-295)", async () => {
      const { idToken } = await cloudAppTokens(config, admin.email, admin.password);
      await fetchEventually(
        `https://${probeApp.appId}.${SECOND}/apps/${probeApp.appId}/own-address-check`,
        { headers: { cookie: `__Host-sk_token=${idToken}` } },
        (r) => r.status !== 404 && r.status !== 403,
        60,
        EDGE_STEADY,
      );
    });

    it("asks a program from the first name for one new approval on the second (ACCESS-890)", async () => {
      await reconnect(SECOND, onFirst!);
    });

    // ---- 8. Removal ---------------------------------------------------------

    it("removes the domain and returns to the cloudfront.net name", async () => {
      writeDomain(undefined);
      await watched("the removal", installCloudDataServer);
      expect(config.customDomainStatus).toBeUndefined();
      expect(config.publicBaseUrl).toBe(`https://${config.cloudfrontDomain}`);
      await expectKept(SECOND);
      // The probe app followed the default back to the shared address, so
      // the cloudfront.net name serves its pages instead of forwarding them.
      await fetchEventually(
        `https://${config.cloudfrontDomain}/apps/${probeApp.appId}/`,
        {
          redirect: "manual",
          headers: {
            "sec-fetch-site": "none",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
          },
        },
        (r) => r.status !== 301 && r.status < 500,
        60,
        EDGE_STEADY,
      );
    });

    it("returns the consent pages to the gateway's address, and leaves nothing of connect.<domain> (CLOUD-SETUP-863)", async () => {
      await finishConnectAddress();
      expect(config.connectAddress).toBeUndefined();
      await expectNoConnectAddress();
      expect(await connectionsPageHost(gatewayUrl())).toBe(gatewayHost());
    });

    it("returns the sign-in page to the AWS address, and leaves nothing of auth.<domain> (CLOUD-SETUP-849)", async () => {
      await expectNoSignInAddress(SECOND);
      expect(await namedSignInHost(STACK_PREFIX, REGION)).toBeNull();
      await expectSignInsOpen(config.cognitoDomain!);
    });

    // ---- 9. Teardown with a domain attached ---------------------------------

    /** A program that the admin connects while the pages answer on the gateway. */
    let earlier: MemoryProvider | undefined;

    it("connects a program while the consent pages answer on the gateway's address (ACCESS-866)", async () => {
      if (TEARDOWN === "none") {
        console.log("[custom-domain] STARKEEP_AWS_TEARDOWN=none; no later move to test");
        return;
      }
      await renewClientDocument(config.cloudfrontDomain!);
      earlier = await withBrowser((browser) =>
        connectMcpClient(mcpClient(browser, config.cloudfrontDomain!, gatewayHost())),
      );
    });

    it(
      "tears the stack down with a domain attached and leaves nothing of it",
      async () => {
        if (TEARDOWN === "none") {
          console.log(
            "[custom-domain] STARKEEP_AWS_TEARDOWN=none; keeping the stack, with the removed name's certificate kept",
          );
          return;
        }
        // The attach swaps the kept certificate out. The same install deletes
        // it with its validation record, or the next one while AWS holds it.
        writeDomain(FIRST);
        await installCloudDataServer();
        await expectAttached(FIRST);
        await expectSignInReady(FIRST);
        expect(config.customDomainKept).toBeUndefined();
        await expectConnectReady(FIRST);
        await expectGone(SECOND);

        // The program from before the move renews its access without a new
        // approval, and the member ends it on the new address (ACCESS-866).
        await withBrowser(async (browser) => {
          const program = mcpClient(browser, config.cloudfrontDomain!, `connect.${FIRST}`);
          await renewMcpClient(earlier!, program.serverUrl);
          const { access_token } = earlier!.saved!;
          const listed = await callMcpTool(program.serverUrl, access_token, "list_records");
          expect(listed.status, JSON.stringify(listed.body)).toBe(200);
          await revokeMcpClient(program, earlier!);
        });
        // On the domain, the same connection names another issuer, as one that a
        // member made there before connect.<domain> existed (ACCESS-889).
        await reconnect(FIRST, earlier!);

        // With `apps`, the probe app goes first. The script then meets the domain
        // with both addresses attached (CLOUD-SETUP-904).
        if (TEARDOWN === "apps") await runInstaller("cli-uninstall-app", [probeApp.appId]);
        // The same reads find everything now that must be gone afterwards.
        expect(await signInAddress(signInHostOf(FIRST), REGION)).not.toBeNull();
        expect(await namedSignInHost(STACK_PREFIX, REGION)).toBe(signInHostOf(FIRST));
        expect(await stackCertificates(FIRST)).toHaveLength(1);
        const { names, certificates } = await connectResources(STACK_PREFIX, REGION);
        expect(names.map((n) => n.host)).toEqual([`connect.${FIRST}`]);
        expect(certificates.map((c) => c.domain)).toEqual([FIRST]);
        // The teardown deletes the sign-in page's address and the distribution,
        // then every certificate of the stack.
        await runTeardownScript(
          TEARDOWN === "all" ? "teardown-bootstrap.sh" : "teardown-cloud-data-server.sh",
          paths,
        );
        await expectNoSignInAddress(FIRST);
        expect(await namedSignInHost(STACK_PREFIX, REGION)).toBeNull();
        await expectGone(FIRST);
        await expectGone(SECOND);
        // The consent pages' address goes with the stack (CLOUD-SETUP-871).
        await expectNoConnectAddress();
      },
      // The limits of the platform's install, the probe app's install and its
      // uninstall, then the teardown's, with the teardown hook's headroom.
      3 * CLI_LIMIT.timeoutMs + TEARDOWN_HOOK_TIMEOUT_MS,
    );

    // ---- 10. What the switches showed ----------------------------------------

    // The suite stops at its first failure, so these steps come last.
    it("reads a changed parameter within the margin of the installer's wait (CLOUD-SETUP-869)", async () => {
      const late = await parameterStoreLateness(`/${RUN_PREFIX}/lateness`, REGION, 50);
      console.log(`[custom-domain] Parameter Store was late by ${JSON.stringify(late)} ms`);
      const margin = CONNECT_ADDRESS_SWITCH_WAIT_MS - CONNECT_ADDRESS_TTL_MS;
      expect(Math.max(...Object.values(late))).toBeLessThan(margin);
    });

    it("kept the consent pages open during the first setup, the change and the removal (CLOUD-SETUP-869)", () => {
      expect(Object.keys(seen)).toEqual(["the first setup", "the change", "the removal"]);
      const ends = [`connect.${FIRST}`, `connect.${SECOND}`, gatewayHost()];
      for (const [i, [name, { failures, hosts }]] of Object.entries(seen).entries()) {
        expect(failures, name).toEqual([]);
        // Without this, a watch that never reached the gateway would pass.
        expect(hosts.at(-1), name).toBe(ends[i]);
      }
    });

    it("kept sign-ins open during the first setup, the change and the removal (CLOUD-SETUP-850)", () => {
      expect(Object.keys(signInSeen)).toEqual(["the first setup", "the change", "the removal"]);
      const ends = [signInHostOf(FIRST), signInHostOf(SECOND), config.cognitoDomain];
      for (const [i, [name, { failures, hosts }]] of Object.entries(signInSeen).entries()) {
        expect(failures, name).toEqual([]);
        expect(hosts.at(-1), name).toBe(ends[i]);
      }
    });
  },
);
