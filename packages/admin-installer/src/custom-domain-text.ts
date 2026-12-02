/**
 * The words a custom-domain change shows before it acts, and the check's
 * sentences, for Admin's Custom Domain section and `starkeep cloud domain`
 * alike (STA-141). Both surfaces show the same sentences, so the operator
 * approves the same change either way. Only the next step differs: Admin
 * names its buttons, and the terminal names its commands.
 *
 * Text between backticks is a name or a command, which Admin shows in a
 * fixed-width font and the terminal prints with the backticks. Free of
 * `node:*` imports, because the section runs in the browser.
 */
import type { CustomDomainStatus, ValidationRecord } from "./custom-domain";

/** One block of the words: a paragraph, or a list of short items. */
export type DomainTextBlock =
  | { kind: "paragraph"; text: string }
  | {
      kind: "list";
      items: string[];
      /** Numbered steps, in order. */
      ordered?: boolean;
      /** Every item is a record, shown whole in a fixed-width font. */
      records?: boolean;
    };

/** Which surface shows the words: Admin's section, or the terminal. */
export type DomainSurface = "admin" | "cli";

const p = (text: string): DomainTextBlock => ({ kind: "paragraph", text });

/**
 * The words before a setup: the records the update adds to the account's
 * Route53 zone, or the steps at the DNS provider for a domain hosted
 * elsewhere. `zone` is the account's zone for the domain, or null.
 */
export function setUpWords(
  domain: string,
  zone: string | null,
  surface: DomainSurface,
): DomainTextBlock[] {
  if (zone) {
    return [
      p(
        `The domain's DNS lives in the Route53 zone ${zone} in this AWS account. The cloud ` +
          `update requests a certificate for ${domain} and its wildcard name, and adds three ` +
          "records to that zone:",
      ),
      {
        kind: "list",
        items: [
          `\`A ${domain}\` points the domain at the cloud.`,
          `\`A *.${domain}\` points every name under the domain at the cloud, which gives ` +
            "each app its own address.",
          `\`CNAME _<code>.${domain}\` proves ownership to the certificate authority.`,
        ],
      },
      p(
        `The update changes no other record, and stops if ${domain} or its wildcard name ` +
          "already has an A, AAAA or CNAME record. Removing the domain later deletes both A " +
          "records. The CNAME record stays until another domain replaces the certificate or the " +
          "cloud is removed.",
      ),
    ];
  }
  const records =
    "One proves you own the domain, one points the domain at the cloud, and one points every " +
    "name under the domain at the cloud, which gives each app its own address. The first " +
    "record exists only once the certificate is requested.";
  const steps =
    surface === "admin"
      ? [
          `"Set up" runs a cloud update that requests a certificate for ${domain}. The update ` +
            "changes no DNS records.",
          `This section then shows the records to add at your DNS provider. ${records}`,
          `"Check now" confirms that the certificate is issued and the domain resolves.`,
          `"Finish" runs a second cloud update, which attaches the domain. Links then use ${domain}.`,
        ]
      : [
          `This command runs a cloud update that requests a certificate for ${domain}. The ` +
            "update changes no DNS records.",
          `The command then shows the records to add at your DNS provider. ${records}`,
          "`starkeep cloud domain` confirms that the certificate is issued and the domain " +
            "resolves.",
          "`starkeep cloud domain apply` runs a second cloud update, which attaches the domain. " +
            `Links then use ${domain}.`,
        ];
  return [
    p(
      `The DNS of ${domain} lives outside this AWS account. You add its records at your DNS ` +
        "provider, in these steps:",
    ),
    { kind: "list", items: steps, ordered: true },
    p("The cloud's cloudfront.net address keeps working throughout."),
  ];
}

/**
 * The words before a removal of `domain`, from where the last install left
 * it: the links that stop working, the records the update deletes or the
 * operator deletes at the provider, and what stays.
 */
export function removeWords(
  domain: string,
  status: CustomDomainStatus | undefined,
): DomainTextBlock[] {
  const blocks: DomainTextBlock[] = [
    p(
      status?.status === "active"
        ? `The cloud stops answering on ${domain}, and every link sent with ${domain} stops ` +
            "working. Links on the cloud's cloudfront.net address keep working."
        : `Links never used ${domain}, so no link stops working.`,
    ),
  ];
  if (status?.status === "pending-validation") {
    blocks.push(
      p(
        `The cloud update deletes the certificate requested for ${domain}, which the cloud ` +
          "never used, and changes no DNS records. Afterwards, delete these records at your DNS " +
          "provider if you added them:",
      ),
      {
        kind: "list",
        records: true,
        items: [
          ...(status.validationRecord ? [`CNAME ${status.validationRecord.name}`] : []),
          `CNAME ${domain}`,
          `CNAME *.${domain}`,
        ],
      },
    );
  } else if (status?.mode === "route53") {
    const deletes = status.wildcardRecord
      ? `the A record at ${domain}`
      : `the A records at ${domain} and *.${domain}`;
    blocks.push(
      p(
        `The cloud update deletes ${deletes} from the domain's Route53 zone in this AWS account. ` +
          `The CNAME record at _<code>.${domain} stays, so the certificate keeps renewing. The ` +
          "update changes no other record.",
      ),
    );
  } else {
    blocks.push(
      p(
        "The cloud update changes no DNS records. Afterwards, delete these records at your DNS " +
          "provider:",
      ),
      { kind: "list", records: true, items: [`CNAME ${domain}`, `CNAME *.${domain}`] },
    );
    if (status?.validationRecord) {
      blocks.push(
        p(
          `Keep the record \`CNAME ${status.validationRecord.name}\`, so the certificate keeps ` +
            "renewing.",
        ),
      );
    }
  }
  if (status?.status !== "pending-validation") {
    blocks.push(
      p(
        `The domain's certificate stays on the cloud, unused and at no cost. Setting up ${domain} ` +
          "again reuses it. Setting up another domain, or removing the cloud, deletes it.",
      ),
    );
  }
  return blocks;
}

/** One record the operator adds at the DNS provider. */
export type DnsRecord = ValidationRecord;

/**
 * The records an external domain needs at the DNS provider: the validation
 * record while the certificate is pending, the domain's CNAME, and the
 * wildcard name's CNAME, which apps' own addresses resolve through. A Route53
 * domain needs none, because the update writes them.
 */
export function recordsToAdd(status: CustomDomainStatus | undefined): DnsRecord[] {
  if (status?.mode !== "external") return [];
  return [
    ...(status.status === "pending-validation" && status.validationRecord
      ? [status.validationRecord]
      : []),
    { name: status.name, type: "CNAME", value: status.aliasTarget },
    { name: `*.${status.name}`, type: "CNAME", value: status.aliasTarget },
  ];
}

/** What "Check now" and `starkeep cloud domain` found, as the sentences need it. */
export interface DomainCheckFacts {
  certificateStatus?: string;
  pointsAtDistribution: boolean;
  wildcardPointsAtDistribution?: boolean;
  wildcardCertificateStatus?: string;
}

export const certificateSentence = (status: string | undefined): string =>
  status === "ISSUED"
    ? "The certificate is issued."
    : `The certificate is not issued yet (${status ?? "unknown"}).`;

export const pointsSentence = (domain: string, pointed: boolean): string =>
  pointed
    ? `${domain} points at the cloud.`
    : `${domain} does not point at the cloud yet. DNS changes can take a while to spread.`;

/** Apps' own addresses resolve through the wildcard name (STA-95). */
export const wildcardPointsSentence = (domain: string, pointed: boolean): string =>
  pointed
    ? `*.${domain} points at the cloud.`
    : `*.${domain} does not point at the cloud yet. Apps get their own addresses once it does.`;

/**
 * The certificate that adds the wildcard name to a domain that went live
 * before own addresses (CLOUD-SETUP-178).
 */
export const wildcardCertificateSentence = (domain: string, status: string): string =>
  status === "ISSUED"
    ? `The certificate for *.${domain} is issued.`
    : `The certificate for *.${domain} is not issued yet (${status}).`;

/** Someone else's record holds the wildcard name (CLOUD-SETUP-177). */
export const wildcardRecordSentence = (record: string): string =>
  `Apps use the shared address, because the zone already has \`${record}\`. Remove it and ` +
  "update the cloud to give apps their own addresses.";

/**
 * The blocks as terminal lines: a blank line between blocks, list items
 * indented, numbered for steps.
 */
export function domainTextLines(blocks: readonly DomainTextBlock[]): string[] {
  const lines: string[] = [];
  for (const block of blocks) {
    if (lines.length > 0) lines.push("");
    if (block.kind === "paragraph") lines.push(block.text);
    else
      block.items.forEach((item, i) =>
        lines.push(`  ${block.ordered ? `${i + 1}.` : "-"} ${item}`),
      );
  }
  return lines;
}

/**
 * The step the domain awaits, so Admin's buttons and the terminal's next
 * command agree:
 *
 * - `set-up`: no domain is saved.
 * - `apply`: an update advances the domain; `why` says what it does.
 * - `wait`: the domain waits on records at the DNS provider, on ACM, or on
 *   the operator's removal of a record; `why` says what.
 * - `check`: only a check tells which of `apply` and `wait` holds.
 * - `done`: nothing is left to do.
 */
export type DomainNext =
  | { kind: "set-up" }
  | { kind: "apply"; why: string }
  | { kind: "wait"; why: string }
  | { kind: "check" }
  | { kind: "done" };

export function customDomainNext(opts: {
  /** The saved domain, `customDomain`. */
  domain?: string;
  /** Where the last install left the domain, `customDomainStatus`. */
  status?: CustomDomainStatus;
  check?: DomainCheckFacts & { wildcardRecordNow?: string | null };
  /**
   * Web apps that follow the default or chose their own address, but answer
   * on the shared address while the domain could serve their own. Unknown
   * when omitted, as in Admin's section.
   */
  appsAwaitingOwnAddress?: number;
}): DomainNext {
  const { domain, status, check } = opts;
  if (!domain) {
    return status ? { kind: "apply", why: `finish removing ${status.name}` } : { kind: "set-up" };
  }
  if (status?.name !== domain) return { kind: "apply", why: `set up ${domain}` };
  if (status.status === "pending-validation") {
    if (!check) return { kind: "check" };
    const issued = check.certificateStatus === "ISSUED";
    if (issued && check.pointsAtDistribution) return { kind: "apply", why: `attach ${domain}` };
    const missing = [
      ...(issued ? [] : ["the certificate to be issued"]),
      ...(check.pointsAtDistribution ? [] : [`${domain} to point at the cloud`]),
    ];
    return { kind: "wait", why: `Waiting for ${missing.join(" and ")}.` };
  }
  if (status.status === "awaiting-dns") {
    if (!check) return { kind: "check" };
    return check.pointsAtDistribution
      ? { kind: "apply", why: `make ${domain} the cloud's address` }
      : { kind: "wait", why: `Waiting for ${domain} to point at the cloud.` };
  }
  const moveApps = (): DomainNext =>
    opts.appsAwaitingOwnAddress
      ? {
          kind: "apply",
          why: `move ${opts.appsAwaitingOwnAddress} app(s) to their own addresses`,
        }
      : { kind: "done" };
  if (status.mode === "route53") {
    if (!status.wildcardRecord) return moveApps();
    const now = check?.wildcardRecordNow;
    return typeof now === "string"
      ? { kind: "wait", why: `Waiting for ${now} to be removed.` }
      : { kind: "apply", why: "give apps their own addresses" };
  }
  if (!status.wildcard) {
    if (!check) return { kind: "check" };
    const certificate = check.wildcardCertificateStatus;
    if (certificate === undefined) {
      return { kind: "apply", why: `request the certificate for *.${domain}` };
    }
    return certificate === "ISSUED"
      ? { kind: "apply", why: `attach the certificate for *.${domain}` }
      : { kind: "wait", why: `Waiting for the certificate for *.${domain} to be issued.` };
  }
  if (check && check.wildcardPointsAtDistribution === false) {
    return { kind: "wait", why: `Waiting for *.${domain} to point at the cloud.` };
  }
  return moveApps();
}
