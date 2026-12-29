/**
 * The cloud-data-server distribution's custom domain: the checks and the
 * certificate work that run outside the Pulumi program.
 *
 * The install picks one of two DNS modes per run. When a public Route53 zone in
 * the deployment account serves the domain ("route53" mode), the Pulumi program
 * owns the certificate, its validation record and the alias records, and one
 * run finishes everything. Otherwise ("external" mode) the operator edits DNS at
 * another provider, so issuance waits on a person. The installer then requests
 * the certificate here, outside the stack, and a later run attaches it once ACM
 * has issued it. Plan: plan-custom-domain-byo-2026-11-06.md, "Two DNS modes".
 */

import { promises as dns } from "node:dns";
import {
  ACMClient,
  CertificateStatus,
  DeleteCertificateCommand,
  DescribeCertificateCommand,
  ListTagsForCertificateCommand,
  RequestCertificateCommand,
  paginateListCertificates,
  type ResourceRecord,
} from "@aws-sdk/client-acm";
import {
  GetHostedZoneCommand,
  ListResourceRecordSetsCommand,
  Route53Client,
  paginateListHostedZones,
  type ResourceRecordSet,
} from "@aws-sdk/client-route-53";
import { localCallbackUrls } from "@starkeep/protocol-primitives";
import { leadsToGateway, showsSignInPage } from "./connect-probe";
import type { AwsCredentials } from "./session";
import type { CloudDataServerCustomDomain } from "./builtin-programs/cloud-data-server-program";

import { customDomainPolicyFits } from "./iam";

export { customDomainPolicyFits };

export type CustomDomainMode = "route53" | "external";

/** The record ACM asks for before it issues a certificate. */
export interface ValidationRecord {
  name: string;
  type: string;
  value: string;
}

/**
 * What an install reports about the custom domain. `pending-validation` and
 * `awaiting-dns` exist only in external mode: a route53-mode run waits for
 * issuance itself and writes its own alias records. `awaiting-dns` means the
 * distribution answers on the domain, but public DNS does not send the domain
 * there yet, so the cloudfront.net name stays canonical.
 */
export interface CustomDomainStatus {
  name: string;
  mode: CustomDomainMode;
  status: "pending-validation" | "awaiting-dns" | "active";
  /** The record the operator adds at their DNS provider (external mode). */
  validationRecord?: ValidationRecord;
  /** The external-mode certificate, which admin-web's "Check now" reads. */
  certificateArn?: string;
  /** The Route53 zone that holds the domain's records (route53 mode). */
  hostedZoneId?: string;
  /** The distribution's own name, which the domain's CNAME points at. */
  aliasTarget: string;
  /**
   * Whether the attached certificate names `*.<name>` too, so the
   * distribution answers on the wildcard name and apps can have their own
   * addresses (STA-95). Route53 mode always does. In external mode an
   * earlier certificate names the domain alone and stays attached until its
   * replacement issues.
   */
  wildcard?: boolean;
  /**
   * The record at `*.<name>` that the stack did not create, such as
   * "CNAME *.photos.example.com (other.example.net)", on a Route53 domain that
   * went live before own addresses. The update then leaves the record alone
   * and every app on the shared address (CLOUD-SETUP-177).
   */
  wildcardRecord?: string;
}

/**
 * A certificate the distribution holds with no alias, after a removal or while
 * a new external domain waits on validation.
 *
 * ACM releases a certificate at once when CloudFront swaps it for another or
 * deletes the distribution, but holds it for up to an hour after CloudFront
 * falls back to its default certificate. A removal therefore drops only the
 * alias, and a later domain or the uninstall releases the certificate in a way
 * that lets the same run delete it. Findings: plan-pr133-review-fixes-2026-11-07.md,
 * "Toward deterministic certificate cleanup".
 */
export interface KeptCertificate {
  /** The domain the certificate names, which no longer resolves to the cloud. */
  name: string;
  mode: CustomDomainMode;
  /** The installer's certificate (external mode). */
  certificateArn?: string;
  /**
   * The zone that holds the certificate's validation record (route53 mode).
   * The record stays, so ACM keeps renewing the certificate.
   */
  hostedZoneId?: string;
}

/** CloudFront takes certificates only from us-east-1. */
export const CERTIFICATE_REGION = "us-east-1";

const TAG_MANAGED = "starkeep:managed";
const TAG_APP_ID = "starkeep:appId";
const TAG_STACK_PREFIX = "starkeep:stackPrefix";
const TAG_MODE = "starkeep:customDomainMode";

const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;

/**
 * The domain in the form every later step compares against: lowercase, with no
 * trailing dot. Throws on a name CloudFront could not serve as an alias.
 */
export function validateCustomDomain(domain: string): string {
  const name = domain.trim().toLowerCase().replace(/\.$/, "");
  if (name.includes("*")) {
    throw new Error(
      `Custom domain ${domain} has a wildcard; name one host, such as photos.example.com.`,
    );
  }
  const labels = name.split(".");
  if (name.length > 253 || labels.length < 2 || !labels.every((l) => LABEL.test(l))) {
    throw new Error(`Custom domain ${domain} is not a valid host name.`);
  }
  if (name === "cloudfront.net" || name.endsWith(".cloudfront.net")) {
    throw new Error(`Custom domain ${domain} is a CloudFront name; name a domain you own.`);
  }
  return name;
}

/**
 * Whether public DNS sends `name` to the distribution `aliasTarget`: a CNAME to
 * it, or, with no CNAME, for a provider that flattens the record or a Route53
 * alias, addresses that all belong to CloudFront.
 *
 * A flattening provider resolves the distribution from its own location, so
 * its edge addresses differ from the ones this machine's resolver returns for
 * `aliasTarget`. Any CloudFront edge serves the name the same way: CloudFront
 * holds each alias on one distribution only, and the install attaches the alias
 * to this one. Every edge address's reverse name ends in `.cloudfront.net`, as
 * `server-13-32-164-46.ord58.r.cloudfront.net` does.
 */
export async function domainPointsAt(name: string, aliasTarget: string): Promise<boolean> {
  try {
    return await checkDomainPointsAt(name, aliasTarget);
  } catch (err) {
    if (err instanceof DnsLookupError) return false;
    throw err;
  }
}

/** A DNS lookup that did not answer, as on a timeout or a failing resolver. */
export class DnsLookupError extends Error {
  constructor(name: string, cause: unknown) {
    const code = (cause as { code?: string })?.code;
    super(`DNS did not answer for ${name}${code ? ` (${code})` : ""}`, { cause });
    this.name = "DnsLookupError";
  }
}

/** A resolver answer that the record does not exist: a definite "no". */
function isNoRecord(err: unknown): boolean {
  const code = (err as { code?: string })?.code;
  return code === "ENOTFOUND" || code === "ENODATA";
}

/**
 * {@link domainPointsAt}, but a lookup that did not answer throws
 * {@link DnsLookupError} rather than answering false. An app's address
 * must not move on a resolver's timeout (STA-95).
 */
export async function checkDomainPointsAt(name: string, aliasTarget: string): Promise<boolean> {
  const target = aliasTarget.toLowerCase().replace(/\.$/, "");
  try {
    const cnames = await dns.resolveCname(name);
    // A CNAME elsewhere, such as to an earlier distribution, is a mistake to
    // report, not a flattened record.
    return cnames.some((c) => c.toLowerCase().replace(/\.$/, "") === target);
  } catch (err) {
    // No CNAME: an alias or a flattened record may still answer.
    if (!isNoRecord(err)) throw new DnsLookupError(name, err);
  }
  let addresses: string[];
  try {
    addresses = await dns.resolve4(name);
  } catch (err) {
    if (isNoRecord(err)) return false;
    throw new DnsLookupError(name, err);
  }
  if (addresses.length === 0) return false;
  const reverse = await Promise.all(
    addresses.map((a) =>
      dns.reverse(a).catch((err: unknown) => {
        // An address with no reverse name is not CloudFront's.
        if (isNoRecord(err)) return [] as string[];
        throw new DnsLookupError(a, err);
      }),
    ),
  );
  return reverse.every((names) =>
    names.some((n) => n.toLowerCase().replace(/\.$/, "").endsWith(".cloudfront.net")),
  );
}

/**
 * The domain whose one-label subdomains are apps' own addresses, or undefined
 * while the deployment can serve none: no active custom domain, or a
 * certificate that does not cover the wildcard name yet (STA-95).
 */
export function ownAddressDomain(status: CustomDomainStatus | undefined): string | undefined {
  return status?.status === "active" && status.wildcard ? status.name : undefined;
}

/** What one install does with the custom domain, decided before `pulumi up`. */
export interface CustomDomainPlan {
  /**
   * The program's `customDomain` input, or undefined when the distribution
   * holds no custom certificate. A kept certificate attaches as `detached`.
   */
  program?: CloudDataServerCustomDomain;
  /** Whether the custom domain becomes the canonical host this run. */
  canonical: boolean;
  /** The status the install reports, short of the distribution's name. */
  status?: Omit<CustomDomainStatus, "aliasTarget">;
  /** The certificate the distribution keeps with no alias, if any. */
  kept?: KeptCertificate;
}

/**
 * The certificate the distribution held after the last successful install: the
 * attached domain's, or a kept one. An external certificate still pending
 * validation was never attached.
 */
export function certificateOnDistribution(
  status: CustomDomainStatus | undefined,
  kept: KeptCertificate | undefined,
): KeptCertificate | undefined {
  if (status?.mode === "route53") {
    return { name: status.name, mode: "route53", hostedZoneId: status.hostedZoneId };
  }
  if (status?.mode === "external" && status.status !== "pending-validation") {
    return { name: status.name, mode: "external", certificateArn: status.certificateArn };
  }
  return kept;
}

/**
 * Decide the run from what the installer found: the domain's zone in this
 * account, if any; otherwise the external certificate, and whether public DNS
 * already sends the domain to the distribution.
 *
 * An external domain becomes canonical only once its DNS points at the
 * distribution. Before that, the distribution still answers on the domain, but
 * links and signed URLs keep the cloudfront.net name, which resolves.
 *
 * A run that attaches no domain keeps `held`, the certificate already on the
 * distribution, with no alias: CloudFront then never falls back to its default
 * certificate, the one change after which ACM holds a certificate for up to an
 * hour. A run that attaches a domain swaps the held certificate out, and ACM
 * releases it at once.
 */
export function planCustomDomain(opts: {
  name?: string;
  zone: { id: string; name: string } | null;
  certificate?: ExternalCertificate;
  pointsAtDistribution: boolean;
  /** The certificate on the distribution before this run, from certificateOnDistribution. */
  held?: KeptCertificate;
  /**
   * A record someone else made at `*.<name>` on a Route53 domain that was
   * already active, which keeps the wildcard name out (CLOUD-SETUP-177).
   */
  wildcardRecord?: string;
}): CustomDomainPlan {
  const { name, zone, certificate, held } = opts;
  const keep = (status?: CustomDomainPlan["status"]): CustomDomainPlan => {
    if (!held) return { canonical: false, status };
    if (held.mode === "route53") {
      if (!held.hostedZoneId) {
        throw new Error(`No Route53 zone recorded for the kept certificate of ${held.name}.`);
      }
      return {
        program: {
          name: held.name,
          mode: "route53",
          hostedZoneId: held.hostedZoneId,
          detached: true,
        },
        canonical: false,
        status,
        kept: held,
      };
    }
    if (!held.certificateArn) {
      throw new Error(`No certificate recorded for the kept external domain ${held.name}.`);
    }
    return {
      program: {
        name: held.name,
        mode: "external",
        certificateArn: held.certificateArn,
        canonical: false,
        wildcard: false,
        detached: true,
      },
      canonical: false,
      status,
      kept: held,
    };
  };

  if (!name) return keep();
  if (zone) {
    const wildcardRecord = opts.wildcardRecord;
    return {
      program: {
        name,
        mode: "route53",
        hostedZoneId: zone.id,
        ...(wildcardRecord ? { wildcard: false } : {}),
      },
      canonical: true,
      status: {
        name,
        mode: "route53",
        status: "active",
        hostedZoneId: zone.id,
        wildcard: !wildcardRecord,
        ...(wildcardRecord ? { wildcardRecord } : {}),
      },
    };
  }
  if (!certificate) throw new Error(`No certificate for external-mode domain ${name}.`);
  // The certificate with the wildcard name once ACM issues it, and until then
  // an issued one without it, so a domain already live stays live while its
  // replacement validates.
  const attach = certificate.issued
    ? { arn: certificate.certificateArn, wildcard: true }
    : certificate.fallbackArn
      ? { arn: certificate.fallbackArn, wildcard: false }
      : undefined;
  const external = {
    name,
    mode: "external" as const,
    validationRecord: certificate.validationRecord,
    certificateArn: attach?.arn ?? certificate.certificateArn,
  };
  if (!attach) return keep({ ...external, status: "pending-validation" });
  const canonical = opts.pointsAtDistribution;
  return {
    program: {
      name,
      mode: "external",
      certificateArn: attach.arn,
      canonical,
      wildcard: attach.wildcard,
    },
    canonical,
    status: {
      ...external,
      status: canonical ? "active" : "awaiting-dns",
      wildcard: attach.wildcard,
    },
  };
}

/**
 * The hosts the signing config lists and sign-in accepts, canonical first:
 * the signing domain, the attached custom domain when it is not canonical yet,
 * and the distribution's own name.
 */
export function signingHosts(
  signingDomain: string,
  cloudfrontDomain: string,
  attachedDomain?: string,
): string[] {
  return [
    ...new Set([signingDomain, attachedDomain, cloudfrontDomain].filter((h): h is string => !!h)),
  ];
}

/** Where the last update left the sign-in page's own address, `auth.<domain>` (STA-300). */
export interface SignInAddressState {
  /** `ready`: new sign-ins open `host`. `waiting`: they open the AWS address. */
  state: "ready" | "waiting";
  /** Absent when only an earlier domain's address is left to remove. */
  host?: string;
  /** What is left to do, and why. */
  message?: string;
  /** The CNAME that the operator adds, or keeps, at the domain's DNS provider. */
  record?: ValidationRecord;
}

/**
 * Where the last update left the consent pages' own address, `connect.<domain>`
 * (STA-300; `connect-address.ts`), and the sign-in page's beside it.
 */
export interface ConnectAddressState {
  /** `ready`: the pages answer on `host`. `waiting`: they stay on the gateway. */
  state: "ready" | "waiting" | "off";
  host?: string;
  /** What is left to do, and why. */
  message?: string;
  /** The record that the operator adds, or keeps, at the domain's DNS provider. */
  record?: ValidationRecord;
  /** The domains whose addresses may exist in AWS, which the next run looks at. */
  domains: string[];
  /** Absent before the first update that looked for `auth.<domain>`. */
  signIn?: SignInAddressState;
}

/** The custom-domain fields of `~/.starkeep/config.json`. */
export interface CustomDomainConfigFields {
  /** The operator's choice, set in admin-web. */
  customDomain?: string;
  /** Where the domain stood after the last successful install. */
  customDomainStatus?: CustomDomainStatus;
  /**
   * The domain an install started on and has not finished. A failed first
   * attach can leave a certificate and records that only this name's grants
   * can delete, and `customDomainStatus` never names it.
   */
  customDomainAttempted?: string;
  /** The certificate the distribution kept with no alias after the last install. */
  customDomainKept?: KeptCertificate;
  /** The consent pages' own address after the last install; absent without one. */
  connectAddress?: ConnectAddressState;
}

/**
 * The failed attempt that blocks setting `domain`, or null.
 *
 * A failed attach can leave records and a certificate that only the attempted
 * name's grants can delete. A new domain would replace the attempt in
 * `customDomainAttempted`, and the next install would lose those grants and
 * fail on the leftovers. So a new domain waits until an update with no domain
 * has cleaned the attempt up. Clearing the domain, or retrying the same one,
 * stays allowed, and an attempt the last install's status already names is
 * covered by that status.
 */
export function pendingAttemptBlocking(
  config: Pick<CustomDomainConfigFields, "customDomainAttempted" | "customDomainStatus">,
  domain: string | null | undefined,
): string | null {
  const attempted = config.customDomainAttempted;
  if (!domain || !attempted) return null;
  if (domain === attempted || attempted === config.customDomainStatus?.name) return null;
  return attempted;
}

/** The refusal text for a blocked domain; see pendingAttemptBlocking. */
export function pendingAttemptRefusal(attempted: string): string {
  return (
    `An install for ${attempted} failed and may have left records behind. ` +
    `Remove ${attempted} and update the cloud, then set another domain.`
  );
}

/**
 * Why `domain` cannot be set now, or null: a failed attempt at another domain
 * still waits for its cleanup, or the next install's grants would not fit.
 * Admin's save and `starkeep cloud domain set` both ask, so they refuse alike
 * (CLOUD-SETUP-089, CLOUD-SETUP-116, CLOUD-SETUP-182).
 *
 * The next install's grants name this domain, the one the last install acted
 * on, one an unfinished install attempted, and the one whose certificate the
 * distribution keeps. IAM caps the role's inline policies together, so a
 * domain that would overflow the cap fails here rather than at the install's
 * PutRolePolicy. The refusal names the other domains when they, not this one
 * alone, push the grants over: the install must still delete their records.
 * `region` is the deployment's; without a stack prefix the quota goes unchecked.
 */
export function customDomainSetRefusal(
  config: CustomDomainConfigFields & { stackPrefix?: string },
  domain: string,
  region: string | undefined,
): string | null {
  const attempted = pendingAttemptBlocking(config, domain);
  if (attempted) return pendingAttemptRefusal(attempted);
  if (!config.stackPrefix || !region) return null;
  const fits = (domains: string[]) => customDomainPolicyFits(config.stackPrefix!, region, domains);
  const others = [
    ...new Set(
      [
        config.customDomainStatus?.name,
        config.customDomainAttempted,
        config.customDomainKept?.name,
      ].filter((d): d is string => !!d && d !== domain),
    ),
  ];
  if (fits([domain, ...others])) return null;
  if (others.length > 0 && fits([domain])) {
    return (
      `${domain} does not fit beside ${others.join(" and ")}: the next install must still ` +
      `delete ${others.length > 1 ? "their" : "its"} records and certificate, and the ` +
      "permissions for all of them would not fit IAM's inline-policy quota. Choose a shorter domain."
    );
  }
  return (
    `${domain} is too long: the install's permissions for it would not fit IAM's ` +
    "inline-policy quota. Choose a shorter domain."
  );
}

/**
 * The config's custom-domain fields after one step of an install:
 *
 * - `starting`, written before the install touches AWS: the domain the run
 *   attaches becomes `customDomainAttempted`. A run that names no domain
 *   keeps an earlier attempt, so the attempt's leftovers stay in play. A run
 *   that names another domain while an attempt waits throws; see
 *   pendingAttemptBlocking.
 * - `succeeded`: the run's status and kept certificate replace the attempt.
 * - `failed`: nothing changes, so the attempt carries into the next run.
 */
export function nextCustomDomainConfig<T extends CustomDomainConfigFields>(
  previous: T,
  outcome:
    | { stage: "starting" }
    | { stage: "succeeded"; status?: CustomDomainStatus; kept?: KeptCertificate }
    | { stage: "failed" },
): T {
  const next = { ...previous };
  switch (outcome.stage) {
    case "starting": {
      const blocking = pendingAttemptBlocking(previous, previous.customDomain);
      if (blocking) throw new Error(pendingAttemptRefusal(blocking));
      if (previous.customDomain) next.customDomainAttempted = previous.customDomain;
      return next;
    }
    case "succeeded":
      delete next.customDomainAttempted;
      if (outcome.status) next.customDomainStatus = outcome.status;
      else delete next.customDomainStatus;
      if (outcome.kept) next.customDomainKept = outcome.kept;
      else delete next.customDomainKept;
      return next;
    case "failed":
      return next;
  }
}

/**
 * The custom-domain part of an install or uninstall's input, from the config:
 * the domain to attach, and the earlier names whose records and certificates
 * the run's grants must still cover.
 */
export function customDomainInstallInput(config: {
  customDomain?: string;
  customDomainStatus?: CustomDomainStatus;
  customDomainAttempted?: string;
  customDomainKept?: KeptCertificate;
  cloudfrontDomain?: string;
}): {
  customDomain?: string;
  previousCustomDomain?: string;
  attemptedCustomDomain?: string;
  heldCertificate?: KeptCertificate;
  activeExternalDomain?: string;
  activeRoute53Domain?: string;
  cloudfrontDomain?: string;
} {
  const status = config.customDomainStatus;
  return {
    customDomain: config.customDomain || undefined,
    previousCustomDomain: status?.name,
    attemptedCustomDomain: config.customDomainAttempted,
    heldCertificate: certificateOnDistribution(status, config.customDomainKept),
    activeExternalDomain:
      status?.mode === "external" &&
      status.status === "active" &&
      status.aliasTarget === config.cloudfrontDomain
        ? status.name
        : undefined,
    activeRoute53Domain:
      status?.mode === "route53" && status.status === "active" ? status.name : undefined,
    cloudfrontDomain: config.cloudfrontDomain,
  };
}

function credentialsOf(creds: Omit<AwsCredentials, "expiration">) {
  return {
    accessKeyId: creds.accessKeyId,
    secretAccessKey: creds.secretAccessKey,
    sessionToken: creds.sessionToken,
  };
}

function acmClient(creds: AwsCredentials): ACMClient {
  return new ACMClient({ region: CERTIFICATE_REGION, credentials: credentialsOf(creds) });
}

/**
 * The public Route53 zone in this account that holds the records of `domain`,
 * or null. The longest zone name that equals the domain or ends it wins,
 * whether or not public DNS uses the zone.
 */
export async function findZoneInAccount(
  domain: string,
  creds: AwsCredentials,
): Promise<{ id: string; name: string } | null> {
  // Route53 is global; its API lives in us-east-1.
  const route53 = new Route53Client({ region: "us-east-1", credentials: credentialsOf(creds) });
  let best: { id: string; name: string } | null = null;
  for await (const page of paginateListHostedZones({ client: route53 }, {})) {
    for (const zone of page.HostedZones ?? []) {
      if (zone.Config?.PrivateZone || !zone.Id || !zone.Name) continue;
      const name = zone.Name.toLowerCase().replace(/\.$/, "");
      if (domain !== name && !domain.endsWith(`.${name}`)) continue;
      if (!best || name.length > best.name.length) {
        best = { id: zone.Id.replace(/^\/hostedzone\//, ""), name };
      }
    }
  }
  return best;
}

/**
 * The public Route53 zone in this account that serves `domain`, or null.
 *
 * A zone counts only when public DNS delegates to it: a zone nobody delegated
 * to would take the validation record and ACM would never see it, so the
 * install would wait out the validation timeout. Such a domain takes external
 * mode instead. For the same reason, a name between the zone and the domain
 * that public DNS delegates to other name servers hides the zone's records,
 * and the domain takes external mode.
 */
export async function findHostedZone(
  domain: string,
  creds: AwsCredentials,
): Promise<{ id: string; name: string } | null> {
  const best = await findZoneInAccount(domain, creds);
  if (!best) return null;

  const route53 = new Route53Client({ region: "us-east-1", credentials: credentialsOf(creds) });
  const zone = await route53.send(new GetHostedZoneCommand({ Id: best.id }));
  const assigned = new Set(
    (zone.DelegationSet?.NameServers ?? []).map((n) => n.toLowerCase().replace(/\.$/, "")),
  );
  let published: string[];
  try {
    published = await dns.resolveNs(best.name);
  } catch {
    published = [];
  }
  if (!published.some((n) => assigned.has(n.toLowerCase().replace(/\.$/, "")))) {
    console.log(
      `Route53 zone ${best.name} (${best.id}) is not the zone public DNS uses for it; ` +
        "treating the domain as hosted elsewhere.",
    );
    return null;
  }
  // Each name strictly between the domain and the zone, deepest first.
  const labels = domain.split(".");
  const depth = labels.length - best.name.split(".").length;
  for (let i = 0; i < depth; i++) {
    const name = labels.slice(i).join(".");
    let servers: string[];
    try {
      servers = await dns.resolveNs(name);
    } catch {
      // ENODATA or ENOTFOUND: the name has no delegation of its own.
      continue;
    }
    if (
      servers.length > 0 &&
      !servers.some((n) => assigned.has(n.toLowerCase().replace(/\.$/, "")))
    ) {
      console.log(
        `${name} is delegated to ${servers.join(", ")}, not to Route53 zone ${best.name}; ` +
          "treating the domain as hosted elsewhere.",
      );
      return null;
    }
  }
  return best;
}

/** A Route53 name as the API returns it, in the form every check compares. */
export function normalizeRecordName(name: string): string {
  return name.replace(/\\052/g, "*").toLowerCase().replace(/\.$/, "");
}

/** The record types that would take the name the stack's alias record needs. */
const CONFLICTING_TYPES = new Set(["A", "AAAA", "CNAME"]);

/**
 * The records at exactly `name` that would stop a route53-mode install, as
 * text naming each one. An A or AAAA alias to one of `ownedAliasTargets`, this
 * deployment's own distribution, belongs to the stack: a rerun after Pulumi
 * created it, or an AAAA record an earlier version wrote, which the run then
 * deletes. Any other A, AAAA or CNAME belongs to the operator, and the stack's
 * alias record never overwrites one.
 */
export async function findForeignRecords(opts: {
  name: string;
  hostedZoneId: string;
  ownedAliasTargets: readonly string[];
  /** Where a CNAME that the operator added for this cloud leads. */
  expectedCname?: string;
  creds: Omit<AwsCredentials, "expiration">;
}): Promise<string[]> {
  const route53 = new Route53Client({
    region: "us-east-1",
    credentials: credentialsOf(opts.creds),
  });
  const owned = new Set(opts.ownedAliasTargets.map(normalizeRecordName));
  const atName: ResourceRecordSet[] = [];
  // Route53 lists a wildcard name in its escaped form.
  let start: { name?: string; type?: string; identifier?: string } = {
    name: `${opts.name.replace(/^\*\./, "\\052.")}.`,
  };
  for (;;) {
    const page = await route53.send(
      new ListResourceRecordSetsCommand({
        HostedZoneId: opts.hostedZoneId,
        StartRecordName: start.name,
        StartRecordType: start.type as never,
        StartRecordIdentifier: start.identifier,
      }),
    );
    const sets = page.ResourceRecordSets ?? [];
    // Route53 lists from the start name onward in its own order, so the
    // records after this name (a sibling, a deeper name) follow; stop there.
    const here = sets.filter((r) => normalizeRecordName(r.Name ?? "") === opts.name);
    atName.push(...here);
    const next = page.NextRecordName && normalizeRecordName(page.NextRecordName);
    if (!page.IsTruncated || next !== opts.name || here.length < sets.length) break;
    start = {
      name: page.NextRecordName,
      type: page.NextRecordType,
      identifier: page.NextRecordIdentifier,
    };
  }
  return atName
    .filter((r) => CONFLICTING_TYPES.has(r.Type ?? ""))
    .filter((r) => {
      const cname = r.Type === "CNAME" ? r.ResourceRecords?.[0]?.Value : undefined;
      if (cname && opts.expectedCname) {
        return normalizeRecordName(cname) !== normalizeRecordName(opts.expectedCname);
      }
      const target = r.AliasTarget?.DNSName;
      return !(r.Type !== "CNAME" && target && owned.has(normalizeRecordName(target)));
    })
    .map((r) => {
      const value = r.AliasTarget?.DNSName
        ? `alias to ${normalizeRecordName(r.AliasTarget.DNSName)}`
        : (r.ResourceRecords ?? []).map((v) => v.Value).join(", ");
      return `${r.Type} ${opts.name} (${value})`;
    });
}

/**
 * Refuse a route53-mode install when the domain already holds a record the
 * stack does not own. Runs before `pulumi up` creates the certificate, so a
 * refusal leaves nothing behind.
 */
export async function assertNoForeignRecords(opts: {
  name: string;
  hostedZoneId: string;
  ownedAliasTargets: readonly string[];
  creds: AwsCredentials;
}): Promise<void> {
  const foreign = await findForeignRecords(opts);
  if (foreign.length === 0) return;
  throw new Error(
    `Route53 already has ${foreign.join(" and ")} in zone ${opts.hostedZoneId}. ` +
      `The install will not replace a record it did not create. Remove the record, ` +
      `then install again.`,
  );
}

/** A certificate the installer found by tag. */
export interface TaggedCertificate {
  arn: string;
  domain: string;
  status: string;
  /** Requested by the installer for an external-DNS domain, not by Pulumi. */
  external: boolean;
  /** Whether the certificate also names `*.<domain>`. */
  wildcard: boolean;
}

/** The external-mode certificate an install attaches, from ensureExternalCertificate. */
export interface ExternalCertificate {
  /** The certificate that names the domain and `*.<domain>`. */
  certificateArn: string;
  issued: boolean;
  validationRecord?: ValidationRecord;
  /**
   * An issued certificate for the domain alone, from before own addresses,
   * which stays attached until `certificateArn` issues.
   */
  fallbackArn?: string;
}

/**
 * The certificates in `acm`'s Region that carry every one of `tags`, for one of
 * `domains` when given. A summary for any other domain is skipped before its
 * tags are read, so the cost tracks the domains in play rather than the
 * account's certificates.
 */
export async function findTaggedCertificates(
  acm: ACMClient,
  tags: Record<string, string>,
  domains?: ReadonlySet<string>,
): Promise<TaggedCertificate[]> {
  const found: TaggedCertificate[] = [];
  const paginator = paginateListCertificates(
    { client: acm },
    // Without a status filter ACM lists only some statuses.
    { CertificateStatuses: Object.values(CertificateStatus) },
  );
  for await (const page of paginator) {
    for (const summary of page.CertificateSummaryList ?? []) {
      if (!summary.CertificateArn || !summary.DomainName) continue;
      if (domains && !domains.has(summary.DomainName.toLowerCase())) continue;
      const listed = await acm.send(
        new ListTagsForCertificateCommand({ CertificateArn: summary.CertificateArn }),
      );
      const held = new Map((listed.Tags ?? []).map((t) => [t.Key, t.Value]));
      if (Object.entries(tags).every(([k, v]) => held.get(k) === v)) {
        const domain = summary.DomainName.toLowerCase();
        found.push({
          arn: summary.CertificateArn,
          domain,
          status: summary.Status ?? "",
          external: held.get(TAG_MODE) === "external",
          wildcard: (summary.SubjectAlternativeNameSummaries ?? []).some(
            (n) => n.toLowerCase() === `*.${domain}`,
          ),
        });
      }
    }
  }
  return found;
}

/**
 * This deployment's certificates, of either mode: for the domains an install
 * has in play, or every one when `domains` is omitted, as the uninstall needs.
 * One install lists once and hands the result to both
 * ensureExternalCertificate and deleteUnusedCertificates.
 */
export async function listDeploymentCertificates(opts: {
  stackPrefix: string;
  domains?: readonly string[];
  creds: AwsCredentials;
}): Promise<TaggedCertificate[]> {
  return findTaggedCertificates(
    acmClient(opts.creds),
    deploymentTags(opts.stackPrefix),
    opts.domains ? new Set(opts.domains) : undefined,
  );
}

/** The tags on every certificate of the deployment, in either mode. */
function deploymentTags(stackPrefix: string): Record<string, string> {
  return {
    [TAG_MANAGED]: "true",
    [TAG_APP_ID]: "cloud-data-server",
    [TAG_STACK_PREFIX]: stackPrefix,
  };
}

function externalTags(stackPrefix: string): Record<string, string> {
  return { ...deploymentTags(stackPrefix), [TAG_MODE]: "external" };
}

/** Statuses after which a certificate can never issue. */
export const DEAD_STATUSES = new Set<string>([
  CertificateStatus.FAILED,
  CertificateStatus.VALIDATION_TIMED_OUT,
  CertificateStatus.EXPIRED,
  CertificateStatus.REVOKED,
  CertificateStatus.INACTIVE,
]);

/**
 * Find or request the external-mode certificate for `domain` and `*.<domain>`,
 * and report whether ACM has issued it.
 *
 * A certificate that can no longer issue (validation timed out after 72 hours,
 * say) is deleted and requested again, so a rerun recovers by itself. ACM fills
 * in the validation record a few seconds after a request, so the function waits
 * for the record before it returns.
 *
 * A certificate issued before own addresses names the domain alone. While the
 * wildcard certificate waits on validation, the function keeps that one and
 * returns it as `fallbackArn`, so the install keeps the domain attached. ACM
 * gives both names the same validation record, which the operator already
 * added, so the replacement usually issues within minutes.
 */
export async function ensureExternalCertificate(opts: {
  stackPrefix: string;
  domain: string;
  /** This install's listing, from listDeploymentCertificates. */
  certificates: readonly TaggedCertificate[];
  creds: AwsCredentials;
}): Promise<ExternalCertificate> {
  const acm = acmClient(opts.creds);
  const tags = externalTags(opts.stackPrefix);
  const forDomain = opts.certificates.filter((c) => c.external && c.domain === opts.domain);
  // A live certificate without the wildcard name is never this run's choice.
  // An issued one stays attached as the fallback, and the run's cleanup
  // deletes it, or a pending one, once nothing holds it.
  const mine = forDomain.filter((c) => c.wildcard || DEAD_STATUSES.has(c.status));
  const fallback = forDomain.find((c) => !c.wildcard && c.status === CertificateStatus.ISSUED);

  // An issued certificate first: it is the one most likely attached, and the
  // one this run keeps among duplicates.
  const rank = (status: string) =>
    status === CertificateStatus.ISSUED
      ? 0
      : status === CertificateStatus.PENDING_VALIDATION
        ? 1
        : 2;
  const ordered = [...mine].sort((a, b) => rank(a.status) - rank(b.status));

  let arn: string | undefined;
  for (const cert of ordered) {
    if (DEAD_STATUSES.has(cert.status) || arn) {
      console.log(`Deleting certificate ${cert.arn} (${cert.status}) for ${opts.domain}.`);
      try {
        await acm.send(new DeleteCertificateCommand({ CertificateArn: cert.arn }));
      } catch (err) {
        const name = (err as { name?: string }).name;
        if (name !== "ResourceInUseException" && name !== "ResourceNotFoundException") throw err;
        // The distribution still holds it. The run attaches a live certificate
        // once ACM issues one, and that swap releases this one at once; the
        // run's cleanup then deletes it.
        console.log(`Leaving certificate ${cert.arn} until a live one replaces it: ${name}.`);
      }
    } else {
      arn = cert.arn;
    }
  }

  if (!arn) {
    console.log(`Requesting a certificate for ${opts.domain} in ${CERTIFICATE_REGION}…`);
    const requested = await acm.send(
      new RequestCertificateCommand({
        DomainName: opts.domain,
        SubjectAlternativeNames: [`*.${opts.domain}`],
        ValidationMethod: "DNS",
        // No IdempotencyToken: a fixed token hands back, for an hour, the
        // certificate the loop above may just have deleted. ACM applies the
        // tags in this same request, so a rerun finds a pending certificate
        // by tag instead.
        Tags: Object.entries(tags).map(([Key, Value]) => ({ Key, Value })),
      }),
    );
    arn = requested.CertificateArn!;
  }

  for (let attempt = 0; ; attempt++) {
    const described = await acm.send(new DescribeCertificateCommand({ CertificateArn: arn }));
    const cert = described.Certificate;
    const record: ResourceRecord | undefined = cert?.DomainValidationOptions?.[0]?.ResourceRecord;
    if (cert?.Status === CertificateStatus.ISSUED) {
      return { certificateArn: arn, issued: true, validationRecord: toValidationRecord(record) };
    }
    if (record?.Name && record.Value) {
      return {
        certificateArn: arn,
        issued: false,
        validationRecord: toValidationRecord(record),
        ...(fallback ? { fallbackArn: fallback.arn } : {}),
      };
    }
    if (attempt >= 15) {
      throw new Error(`ACM gave certificate ${arn} no validation record after 30 seconds.`);
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

function toValidationRecord(record: ResourceRecord | undefined): ValidationRecord | undefined {
  if (!record?.Name || !record.Type || !record.Value) return undefined;
  return { name: record.Name, type: record.Type, value: record.Value };
}

/** How long a sweep waits for AWS to release a certificate of a deleted sign-in address. */
export const CERTIFICATE_RELEASE_WAIT_MS = 10 * 60_000;
const RELEASE_POLL_MS = 10_000;

/**
 * Delete every certificate in the listing except those in `keepArns`.
 *
 * Runs after `pulumi up` or `pulumi destroy`. The certificates it deletes left
 * the distribution by a swap or with the distribution itself, and ACM releases
 * a certificate at once after either. A removal never detaches a certificate:
 * the distribution keeps it with no alias. A delete that fails therefore means
 * an assumption broke, and the run stops with an error that names the
 * certificate and what ACM says still uses it. A rerun deletes it.
 *
 * One other holder is expected after an install: the sign-in page's address on
 * the earlier domain (STA-300), which AWS serves from a distribution of its
 * own. The run after the install deletes that address (`sign-in-address.ts`), so
 * with `ownDistributionId` the sweep leaves a certificate that this cloud's
 * distribution does not hold. The answer names its domain, and the next
 * install's sweep deletes the certificate.
 *
 * An uninstall has deleted that address minutes before, and AWS releases the
 * certificate only some minutes after the deletion. With `release`, a delete
 * that AWS refuses for that reason repeats for as long as `waitMs`.
 */
export async function deleteUnusedCertificates(opts: {
  keepArns: readonly (string | undefined)[];
  /** This run's listing, from listDeploymentCertificates. */
  certificates: readonly TaggedCertificate[];
  creds: AwsCredentials;
  ownDistributionId?: string;
  release?: { waitMs: number; sleep?: (ms: number) => Promise<void> };
}): Promise<string[]> {
  const left = new Set<string>();
  const acm = acmClient(opts.creds);
  const { waitMs = 0, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms)) } =
    opts.release ?? {};
  // One limit for the whole sweep, because AWS releases every certificate at once.
  let waited = 0;
  const deleteCertificate = async (arn: string): Promise<void> => {
    for (;;) {
      try {
        await acm.send(new DeleteCertificateCommand({ CertificateArn: arn }));
        return;
      } catch (err) {
        if ((err as { name?: string }).name !== "ResourceInUseException" || waited >= waitMs) {
          throw err;
        }
      }
      if (waited === 0) {
        console.log(`AWS still holds ${arn}. Trying again for up to ${waitMs / 60_000} minutes…`);
      }
      await sleep(RELEASE_POLL_MS);
      waited += RELEASE_POLL_MS;
    }
  };
  for (const cert of opts.certificates) {
    if (opts.keepArns.includes(cert.arn)) continue;
    console.log(`Deleting unused certificate ${cert.arn} for ${cert.domain}.`);
    try {
      await deleteCertificate(cert.arn);
    } catch (err) {
      // ensureExternalCertificate already deleted a dead certificate from the
      // same listing.
      if ((err as { name?: string }).name === "ResourceNotFoundException") continue;
      const { ownDistributionId } = opts;
      const inUse = (err as { name?: string }).name === "ResourceInUseException";
      let inUseBy: string[] = [];
      try {
        const described = await acm.send(
          new DescribeCertificateCommand({ CertificateArn: cert.arn }),
        );
        inUseBy = described.Certificate?.InUseBy ?? [];
        if (
          inUse &&
          ownDistributionId &&
          !inUseBy.some((arn) => arn.endsWith(`/${ownDistributionId}`))
        ) {
          console.log(
            `Leaving certificate ${cert.arn}, which another address still holds. ` +
              "The next update deletes it.",
          );
          left.add(cert.domain);
          continue;
        }
      } catch {
        // The error below names the certificate either way.
      }
      throw new Error(
        `Could not delete certificate ${cert.arn} for ${cert.domain}` +
          (inUseBy.length > 0 ? `, which ACM reports in use by ${inUseBy.join(", ")}` : "") +
          `: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return [...left];
}

/** A refusal from IAM, as when the admin's role predates a grant. */
export function isAccessDenied(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e?.name === "AccessDenied" ||
    e?.name === "AccessDeniedException" ||
    e?.Code === "AccessDenied" ||
    e?.$metadata?.httpStatusCode === 403
  );
}

/**
 * The records at the domain and its wildcard name that would stop the setup
 * of a Route53 domain, as text naming each one; or null when the admin's role
 * cannot read the zone's records, as before the bootstrap update that grants
 * it. An alias to `cloudfrontDomain`, this deployment's own distribution,
 * belongs to the stack. Admin's Set up and `starkeep cloud domain set` ask
 * before they save, so a record never costs a failed install
 * (CLOUD-SETUP-186); the install's own preflight still refuses it
 * (CLOUD-SETUP-096).
 */
export async function setUpBlockers(opts: {
  domain: string;
  hostedZoneId: string;
  cloudfrontDomain?: string;
  creds: AwsCredentials;
}): Promise<string[] | null> {
  const owned = opts.cloudfrontDomain ? [opts.cloudfrontDomain] : [];
  try {
    const found: string[] = [];
    for (const name of [opts.domain, `*.${opts.domain}`]) {
      found.push(
        ...(await findForeignRecords({
          name,
          hostedZoneId: opts.hostedZoneId,
          ownedAliasTargets: owned,
          creds: opts.creds,
        })),
      );
    }
    return found;
  } catch (err) {
    if (isAccessDenied(err)) return null;
    throw err;
  }
}

/** The refusal for records that stop a setup; see setUpBlockers. */
export function setUpBlockersRefusal(domain: string, records: readonly string[]): string {
  return (
    `Route53 already has ${records.join(" and ")}, which the cloud did not create. ` +
    `Remove ${records.length > 1 ? "them" : "it"}, then set up ${domain}.`
  );
}

/** What "Check now" and `starkeep cloud domain` find about the domain the last install acted on. */
export interface CustomDomainCheck {
  /** ACM's status for an external-DNS domain's certificate, e.g. ISSUED. */
  certificateStatus?: string;
  /** Whether public DNS sends the domain to the distribution. */
  pointsAtDistribution: boolean;
  /**
   * Whether public DNS sends the wildcard name to the distribution, which
   * apps' own addresses need (CLOUD-SETUP-176).
   */
  wildcardPointsAtDistribution: boolean;
  /**
   * For an external domain that went live before own addresses, the status of
   * the certificate that adds the wildcard name, which the last install left
   * unattached (CLOUD-SETUP-178). Absent when no such certificate is found.
   */
  wildcardCertificateStatus?: string;
  /**
   * For a Route53 domain whose wildcard name someone else's record held at
   * the last install (CLOUD-SETUP-177): the record now, null once it is
   * gone, or absent when the admin's role cannot read the zone's records.
   */
  wildcardRecordNow?: string | null;
  /**
   * Whether `connect.<domain>` leads to the cloud's gateway. Absent when no
   * update has worked on that address.
   */
  connectAnswers?: boolean;
  /**
   * Whether `auth.<domain>` shows this cloud's sign-in page. Absent when no
   * update has worked on that address.
   */
  signInAnswers?: boolean;
}

/** A name under the domain that no app owns, which only a wildcard record answers. */
const WILDCARD_PROBE_LABEL = "starkeep-wildcard-check";

/** The order in which a certificate's status best describes the domain's prospects. */
const STATUS_RANK = ["ISSUED", "PENDING_VALIDATION"];

/**
 * Check the domain the last install acted on, as the signed-in admin: the
 * external certificate's state in ACM, whether public DNS sends the domain
 * and its wildcard name to the distribution, and what still keeps apps off
 * their own addresses. With `config`, also whether the consent pages' own
 * address leads to the gateway, and the sign-in page's shows the page. Throws
 * when ACM cannot be read.
 */
export async function checkCustomDomain(
  status: CustomDomainStatus,
  creds: AwsCredentials,
  config: Pick<CustomDomainConfigFields, "connectAddress"> & {
    apiGatewayUrl?: string;
    deviceUserPoolClientId?: string;
  } = {},
): Promise<CustomDomainCheck> {
  const connectHost = config.connectAddress?.host;
  const signInHost = config.connectAddress?.signIn?.host;
  const [pointsAtDistribution, wildcardPointsAtDistribution, connectAnswers, signInAnswers] =
    await Promise.all([
      domainPointsAt(status.name, status.aliasTarget),
      domainPointsAt(`${WILDCARD_PROBE_LABEL}.${status.name}`, status.aliasTarget),
      connectHost && config.apiGatewayUrl
        ? leadsToGateway(connectHost, new URL(config.apiGatewayUrl).host)
        : undefined,
      signInHost && config.deviceUserPoolClientId
        ? showsSignInPage(signInHost, {
            id: config.deviceUserPoolClientId,
            returnTo: localCallbackUrls()[0]!,
          })
        : undefined,
    ]);
  const result: CustomDomainCheck = {
    pointsAtDistribution,
    wildcardPointsAtDistribution,
    ...(connectAnswers === undefined ? {} : { connectAnswers }),
    ...(signInAnswers === undefined ? {} : { signInAnswers }),
  };
  const acm = acmClient(creds);
  if (status.certificateArn) {
    const described = await acm.send(
      new DescribeCertificateCommand({ CertificateArn: status.certificateArn }),
    );
    result.certificateStatus = described.Certificate?.Status;
  }
  if (status.mode === "external" && status.status !== "pending-validation" && !status.wildcard) {
    // The install looks the replacement up by this deployment's tags, which
    // the admin's role cannot read. A certificate for the domain that names
    // the wildcard name too is the replacement, or one just like it.
    const found: string[] = [];
    for await (const page of paginateListCertificates(
      { client: acm },
      { CertificateStatuses: Object.values(CertificateStatus) },
    )) {
      for (const c of page.CertificateSummaryList ?? []) {
        if (c.DomainName?.toLowerCase() !== status.name || !c.Status) continue;
        const names = (c.SubjectAlternativeNameSummaries ?? []).map((n) => n.toLowerCase());
        if (names.includes(`*.${status.name}`)) found.push(c.Status);
      }
    }
    const best = [...found].sort(
      (a, b) => (STATUS_RANK.indexOf(a) + 1 || 99) - (STATUS_RANK.indexOf(b) + 1 || 99),
    )[0];
    if (best) result.wildcardCertificateStatus = best;
  }
  if (status.mode === "route53" && status.wildcardRecord && status.hostedZoneId) {
    try {
      const foreign = await findForeignRecords({
        name: `*.${status.name}`,
        hostedZoneId: status.hostedZoneId,
        ownedAliasTargets: [status.aliasTarget],
        creds,
      });
      result.wildcardRecordNow = foreign.length > 0 ? foreign.join(" and ") : null;
    } catch (err) {
      if (!isAccessDenied(err)) throw err;
    }
  }
  return result;
}
