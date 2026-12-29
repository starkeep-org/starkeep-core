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
import { signInAddressProblem, signInHostOf } from "@starkeep/protocol-primitives";
import type { ConnectAddressState, CustomDomainStatus, ValidationRecord } from "./custom-domain";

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
  // A domain that cannot carry the address keeps the page where it is.
  const signInPage = signInAddressProblem(domain)
    ? ""
    : `The sign-in page moves to \`${signInHostOf(domain)}\`.`;
  if (zone) {
    return [
      p(
        `The domain's DNS lives in the Route53 zone ${zone} in this AWS account. The cloud ` +
          `update requests a certificate for ${domain} and its wildcard name, and adds four ` +
          "records to that zone:",
      ),
      {
        kind: "list",
        items: [
          `\`A ${domain}\` points the domain at the cloud.`,
          `\`A *.${domain}\` points every name under the domain at the cloud, which gives ` +
            "each app its own address.",
          `\`A connect.${domain}\` points at the cloud's gateway, for the consent pages.`,
          `\`CNAME _<code>.${domain}\` proves ownership to the certificate authority.`,
        ],
      },
      p(
        `The update changes no other record, and stops if ${domain} or its wildcard name ` +
          "already has an A, AAAA or CNAME record. Removing the domain later deletes the A " +
          "records. The CNAME record stays until another domain replaces the certificate or the " +
          "cloud is removed.",
      ),
      ...(signInPage ? [p(signInPage)] : []),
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
    p(
      `${signInPage && `${signInPage} `}The consent pages move to \`connect.${domain}\` after ` +
        "one more record, which the last update shows.",
    ),
    p("The cloud's cloudfront.net address keeps working throughout."),
  ];
}

/**
 * The words before a removal of `domain`, from where the last install left
 * it: the links that stop working, the records the update deletes or the
 * operator deletes at the provider, and what stays. `connect` is where the
 * last update left the consent pages' and the sign-in page's own addresses.
 */
export function removeWords(
  domain: string,
  status: CustomDomainStatus | undefined,
  connect?: ConnectAddressState,
): DomainTextBlock[] {
  const connectHost = connect?.host === `connect.${domain}` ? connect.host : undefined;
  const signIn = connect?.signIn?.host === signInHostOf(domain) ? connect.signIn : undefined;
  const blocks: DomainTextBlock[] = [
    p(
      status?.status === "active"
        ? `The cloud stops answering on ${domain}, and every link sent with ${domain} stops ` +
            "working. Programs that members connected on the domain must be connected again. " +
            "Links on the cloud's cloudfront.net address keep working."
        : `Links never used ${domain}, so no link stops working.`,
    ),
    ...(signIn?.state === "ready" ? [p("The sign-in page returns to the AWS address.")] : []),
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
    const names = [
      domain,
      ...(status.wildcardRecord ? [] : [`*.${domain}`]),
      ...(connectHost && connect?.state === "ready" ? [connectHost] : []),
    ];
    const deletes =
      names.length === 1
        ? `the A record at ${domain}`
        : `the A records at ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    // A setup that waits may have written its record, or met someone else's.
    const unfinished =
      connectHost && connect?.state === "waiting"
        ? ` It also deletes the A record at ${connectHost}, if the cloud created it.`
        : "";
    blocks.push(
      p(
        `The cloud update deletes ${deletes} from the domain's Route53 zone in this AWS account.` +
          `${unfinished} The CNAME record at _<code>.${domain} stays, so the certificate keeps renewing. The ` +
          "update changes no other record.",
      ),
    );
  } else {
    blocks.push(
      p(
        "The cloud update changes no DNS records. Afterwards, delete these records at your DNS " +
          "provider:",
      ),
      {
        kind: "list",
        records: true,
        items: [
          `CNAME ${domain}`,
          `CNAME *.${domain}`,
          // A setup that has not named its record yet has none to delete.
          ...(connectHost && (connect?.state === "ready" || connect?.record?.name === connectHost)
            ? [`CNAME ${connectHost}`]
            : []),
          ...(signIn?.record ? [`CNAME ${signIn.record.name}`] : []),
        ],
      },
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
 * wildcard name's CNAME, which apps' own addresses resolve through, and the
 * records that the consent pages' and the sign-in page's own addresses wait for
 * or keep. A Route53 domain needs none, because the update writes them.
 */
export function recordsToAdd(
  status: CustomDomainStatus | undefined,
  connect?: ConnectAddressState,
): DnsRecord[] {
  if (status?.mode !== "external") return [];
  return [
    ...(status.status === "pending-validation" && status.validationRecord
      ? [status.validationRecord]
      : []),
    { name: status.name, type: "CNAME", value: status.aliasTarget },
    { name: `*.${status.name}`, type: "CNAME", value: status.aliasTarget },
    ...(status.status === "active" && connect?.record ? [connect.record] : []),
    ...(status.status === "active" && connect?.signIn?.record ? [connect.signIn.record] : []),
  ];
}

/** What "Check now" and `starkeep cloud domain` found, as the sentences need it. */
export interface DomainCheckFacts {
  certificateStatus?: string;
  pointsAtDistribution: boolean;
  wildcardPointsAtDistribution?: boolean;
  wildcardCertificateStatus?: string;
  /** Whether the consent pages' own address leads to the gateway. */
  connectAnswers?: boolean;
  /** Whether `auth.<domain>` shows this cloud's sign-in page. */
  signInAnswers?: boolean;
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
 * Where the consent and connections pages answer, or what keeps them on the
 * gateway's address (STA-300). `answers` is the check's finding. Null while no
 * update has worked on an address of their own.
 */
export function consentPagesSentence(
  connect: ConnectAddressState | undefined,
  answers?: boolean,
): string | null {
  if (!connect) return null;
  const { state, host, message } = connect;
  if (state === "ready" && host) {
    if (answers === false) {
      return (
        `The consent pages do not open, because \`${host}\` does not answer. ` +
        (connect.record ? "Restore its record, or update" : "Update") +
        " the cloud to open them on the gateway's address."
      );
    }
    return `The consent pages answer on \`${host}\`.${message ? ` ${message}` : ""}`;
  }
  if (awaitsRecord(connect) && answers) {
    return `\`${host}\` leads to the gateway. Update the cloud to open the consent pages there.`;
  }
  return message ?? null;
}

/**
 * Where the sign-in page answers, or what keeps it on the AWS address
 * (STA-300). `answers` is the check's finding. Null while no update has worked
 * on an address of its own.
 */
export function signInPageSentence(
  status: CustomDomainStatus | undefined,
  connect: ConnectAddressState | undefined,
  answers?: boolean,
): string | null {
  const signIn = connect?.signIn;
  if (!signIn) return null;
  const { state, host, message, record } = signIn;
  if (state === "ready" && host) {
    if (answers === false) {
      // Without a record of its own, the wildcard record leads to the page.
      const lost = status?.mode === "external" ? (record?.name ?? `*.${status.name}`) : null;
      return (
        `The sign-in page does not open, because \`${host}\` does not answer. ` +
        (lost ? `Restore the record of \`${lost}\`, or update` : "Update") +
        " the cloud to return it to the AWS address."
      );
    }
    return `The sign-in page answers on \`${host}\`.${message ? ` ${message}` : ""}`;
  }
  if (awaitsRecord(signIn) && answers) {
    return `\`${host}\` shows the sign-in page. Update the cloud to open sign-ins there.`;
  }
  return message ?? null;
}

/** Whether an address waits only for its CNAME at another DNS provider. */
const awaitsRecord = ({
  state,
  host,
  record,
}: Pick<ConnectAddressState, "state" | "host" | "record">): boolean =>
  state === "waiting" && host !== undefined && record?.name === host;

/** What the sign-in page's own address awaits, once the domain is active. */
function signInNext(
  { name }: CustomDomainStatus,
  connect: ConnectAddressState | undefined,
  check: DomainCheckFacts | undefined,
): DomainNext {
  const signIn = connect?.signIn;
  if (!signIn?.host) return { kind: "done" };
  const { host, state } = signIn;
  if (state === "ready") {
    return check?.signInAnswers === false
      ? { kind: "apply", why: "return the sign-in page to the AWS address" }
      : { kind: "done" };
  }
  // No update changes what the domain cannot carry.
  if (signInAddressProblem(name)) return { kind: "done" };
  if (awaitsRecord(signIn)) {
    if (!check) return { kind: "check" };
    if (!check.signInAnswers) {
      return { kind: "wait", why: `Waiting for ${host} to show the sign-in page.` };
    }
  }
  return { kind: "apply", why: `open the sign-in page on ${host}` };
}

/** One step for both addresses. An update that helps one does not wait for the other. */
function bothNext(signIn: DomainNext, connect: DomainNext): DomainNext {
  const steps = [signIn, connect];
  const applies = steps.flatMap((s) => (s.kind === "apply" ? [s.why] : []));
  if (applies.length > 0) return { kind: "apply", why: applies.join(" and ") };
  if (steps.some((s) => s.kind === "check")) return { kind: "check" };
  const waits = steps.flatMap((s) => (s.kind === "wait" ? [s.why] : []));
  return waits.length > 0 ? { kind: "wait", why: waits.join(" ") } : { kind: "done" };
}

/** What the consent pages' own address awaits, once the domain is active. */
function connectNext(
  connect: ConnectAddressState | undefined,
  check: DomainCheckFacts | undefined,
): DomainNext {
  if (!connect?.host) return { kind: "done" };
  const { host, state } = connect;
  if (state === "ready") {
    return check?.connectAnswers === false
      ? { kind: "apply", why: "open the consent pages on the gateway's address" }
      : { kind: "done" };
  }
  if (awaitsRecord(connect)) {
    if (!check) return { kind: "check" };
    if (!check.connectAnswers) {
      return { kind: "wait", why: `Waiting for ${host} to point at the gateway.` };
    }
  }
  return { kind: "apply", why: `open the consent pages on ${host}` };
}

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

export function customDomainNext(opts: DomainNextFacts): DomainNext {
  const own = domainNext(opts);
  const { domain, status } = opts;
  if (own.kind === "apply" || own.kind === "check") return own;
  if (!domain || status?.name !== domain || status.status !== "active") return own;
  // An update that helps the cloud's own pages does not wait for the apps' addresses.
  const pages = bothNext(
    signInNext(status, opts.connect, opts.check),
    connectNext(opts.connect, opts.check),
  );
  return pages.kind === "apply" || own.kind === "done" ? pages : own;
}

interface DomainNextFacts {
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
  /** Where the last update left the consent and sign-in pages' own addresses, `connectAddress`. */
  connect?: ConnectAddressState;
}

/** The step of the domain itself, without the cloud's own pages. */
function domainNext(opts: DomainNextFacts): DomainNext {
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
