/**
 * `starkeep cloud domain`: the cloud's custom domain from the terminal
 * (STA-141). The commands do what Admin's Custom Domain section does, with
 * the same words and the same refusals, from the same functions:
 *
 * - `cloud domain` shows the domain, its state, the records to add, a live
 *   check, and the next command (CLOUD-SETUP-179).
 * - `cloud domain set <domain>` is Admin's "Set up" (CLOUD-SETUP-180).
 * - `cloud domain apply` is Admin's "Finish" and "Update cloud": it reruns
 *   the install once the check says the install can advance
 *   (CLOUD-SETUP-183).
 * - `cloud domain remove` is Admin's "Remove" (CLOUD-SETUP-184).
 *
 * The domain is the operator's choice in `config.json`, and the cloud data
 * server install acts on it, as in Admin. The install deploys this
 * checkout's cloud data server, so the confirmation says so when the cloud
 * runs something else (CLOUD-SETUP-185).
 */
import {
  checkCustomDomain,
  customDomainSetRefusal,
  findHostedZone,
  setUpBlockers,
  setUpBlockersRefusal,
  validateCustomDomain,
  type CustomDomainCheck,
  type CustomDomainStatus,
} from "@starkeep/admin-installer/custom-domain";
import {
  certificateSentence,
  customDomainNext,
  domainTextLines,
  pointsSentence,
  recordsToAdd,
  removeWords,
  setUpWords,
  wildcardCertificateSentence,
  wildcardPointsSentence,
  wildcardRecordSentence,
  type DomainNext,
  type DomainTextBlock,
} from "@starkeep/admin-installer/custom-domain-text";
import type { AdminCredentials } from "@starkeep/operator/admin-session";
import type { CloudApp } from "@starkeep/operator/cloud-registry";
import { patchConfig, regionFromUserPoolId } from "@starkeep/operator/config";
import { platformLine, platformNeedsDeploy } from "@starkeep/operator/deployment-state";
import { PLATFORM_RUN_OWNERS } from "@starkeep/operator/operation-runs";
import { adminCredentialsOrSignIn, cloudInstalled, readCloudApps, runCloud } from "../cloud";
import { flag, type Command } from "../command";
import { CliError, usageError } from "../errors";
import type { Io } from "../io";
import { readCloudState } from "./cloud";
import { cloudAddress, readDomainConfig, stateLine } from "./domain-state";
import { refuseBackward } from "./platform";

function requireCloud(): void {
  if (!cloudInstalled()) {
    throw new CliError("This computer has no cloud. Run `starkeep setup --cloud` first.");
  }
}

/**
 * Whether the deployment can serve apps' own addresses, from where the last
 * install left the domain and what the check found.
 */
function servesOwnAddresses(
  status: CustomDomainStatus | undefined,
  check: CustomDomainCheck | null,
): boolean {
  if (status?.status !== "active" || !status.wildcard) return false;
  return status.mode === "route53" || check?.wildcardPointsAtDistribution === true;
}

/**
 * Whether a web app has pages under `/apps/<appId>/`. A site-only app has
 * none and always answers on the shared address (SITES-039). A row that
 * predates the stored manifest reads as an app with pages.
 */
function hasPages(app: CloudApp): boolean {
  const ir = app.manifest?.infraRequirements as { compute?: { enabled?: unknown } } | undefined;
  return ir?.compute?.enabled !== false;
}

/** Web apps that should answer on their own addresses but still use the shared one. */
function appsAwaitingOwnAddress(apps: readonly CloudApp[]): number {
  return apps.filter(
    (a) => a.webApp && hasPages(a) && a.addressChoice !== "shared" && !a.ownAddress,
  ).length;
}

/** Why apps use the shared address, or null when they get their own. */
function sharedAddressReason(
  status: CustomDomainStatus | undefined,
  check: CustomDomainCheck | null,
): string | null {
  if (servesOwnAddresses(status, check)) return null;
  if (!status) return "Own addresses need a custom domain.";
  if (status.status !== "active") return "Apps get their own addresses once the domain is active.";
  if (status.wildcardRecord) return wildcardRecordSentence(status.wildcardRecord);
  if (!status.wildcard) {
    return `Apps get their own addresses once the certificate for *.${status.name} is attached.`;
  }
  return `Apps get their own addresses once *.${status.name} points at the cloud.`;
}

/** What `cloud domain` reports, for the terminal and for `--json`. */
export interface DomainReport {
  domain: string | null;
  status: CustomDomainStatus | null;
  check: CustomDomainCheck | null;
  records: ReturnType<typeof recordsToAdd>;
  ownAddresses: boolean;
  sharedAddressReason: string | null;
  next: DomainNext;
  /** The command for the next step, for a script; null when nothing is left to do. */
  nextCommand: string | null;
  /** Why the check after an update could not run; absent when it ran or was not needed. */
  checkError?: string;
}

/** The command that takes `next`; `apply` checks again before it updates. */
function nextCommandOf(next: DomainNext): string | null {
  switch (next.kind) {
    case "set-up":
      return "starkeep cloud domain set <domain>";
    case "apply":
    case "wait":
      return "starkeep cloud domain apply";
    case "check":
      return "starkeep cloud domain";
    case "done":
      return null;
  }
}

/**
 * Read the domain's state and check it, as the signed-in admin. A domain no
 * install has acted on needs no check and no sign-in.
 *
 * `afterUpdate` reports a finished update: a failed check then leaves the
 * report without it instead of failing the command, because the update the
 * operator asked for is done (decision log, "coordinator triage of rev-256").
 */
async function readReport(io: Io, { afterUpdate = false } = {}): Promise<DomainReport> {
  const config = readDomainConfig();
  const domain = config.customDomain ?? null;
  const status = config.customDomainStatus;
  let check: CustomDomainCheck | null = null;
  let checkError: string | undefined;
  let apps: CloudApp[] | null = null;
  if (status) {
    const admin = await adminCredentialsOrSignIn(io);
    try {
      check = await checkCustomDomain(status, admin.credentials);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!afterUpdate) throw new CliError(`Could not check ${status.name}: ${message}`);
      checkError = message;
    }
    if (servesOwnAddresses(status, check)) apps = await readCloudApps(io, { signIn: false });
  }
  const applied = !!domain && status?.name === domain;
  const next = customDomainNext({
    domain: domain ?? undefined,
    status,
    check: check ?? undefined,
    ...(apps ? { appsAwaitingOwnAddress: appsAwaitingOwnAddress(apps) } : {}),
  });
  return {
    domain,
    status: status ?? null,
    check,
    records: recordsToAdd(applied ? status : undefined),
    ownAddresses: servesOwnAddresses(status, check),
    sharedAddressReason: applied || !status ? sharedAddressReason(status, check) : null,
    next,
    nextCommand: nextCommandOf(next),
    ...(checkError !== undefined ? { checkError } : {}),
  };
}

/** The next step as one line, naming the command that takes it. */
function nextLine(next: DomainNext): string {
  switch (next.kind) {
    case "set-up":
      return "Next: run `starkeep cloud domain set <domain>` to set up a custom domain.";
    case "apply":
      return `Next: run \`starkeep cloud domain apply\` to ${next.why}.`;
    case "wait":
      // `apply` checks again first, and refuses while the wait goes on.
      return `${next.why} Then run \`starkeep cloud domain apply\`.`;
    case "check":
      return "Next: run `starkeep cloud domain` to check the domain.";
    case "done":
      return "Nothing is left to do.";
  }
}

/** The check's sentences, as "Check now" shows them. */
function checkLines(report: DomainReport): string[] {
  const { status, check } = report;
  if (!status || !check) return [];
  const lines: string[] = [];
  if (status.mode === "external" && check.certificateStatus !== undefined) {
    lines.push(certificateSentence(check.certificateStatus));
  }
  lines.push(pointsSentence(status.name, check.pointsAtDistribution));
  lines.push(wildcardPointsSentence(status.name, check.wildcardPointsAtDistribution));
  if (check.wildcardCertificateStatus) {
    lines.push(wildcardCertificateSentence(status.name, check.wildcardCertificateStatus));
  }
  return lines;
}

function printReport(io: Io, report: DomainReport): void {
  const config = readDomainConfig();
  const { domain, status } = report;
  const named = domain ?? status?.name;
  if (named) io.print(`DOMAIN  ${named}`);
  if (status && status.name === named) {
    io.print(
      `DNS     ${status.mode === "route53" ? "the Route53 zone in this AWS account" : "hosted at another DNS provider"}`,
    );
  }
  io.print(`STATE   ${stateLine(report, config)}`);
  if (status) {
    io.print(
      `APPS    ${report.ownAddresses ? `own addresses by default, such as <app>.${status.name}` : "the shared address"}`,
    );
  }
  if (config.customDomainKept) {
    io.print(
      `KEPT    the certificate for ${config.customDomainKept.name} stays on the distribution, unused, until another domain replaces it`,
    );
  }
  if (report.records.length > 0) {
    io.print();
    io.print("Add these records at your DNS provider:");
    const width = Math.max(...report.records.map((r) => r.name.length));
    for (const r of report.records)
      io.print(`  ${r.type.padEnd(7)}${r.name.padEnd(width + 2)}${r.value}`);
    if (status?.mode === "external" && status.status === "active") {
      io.print("A reinstall of the cloud changes the value.");
    }
  }
  const checks = checkLines(report);
  if (checks.length > 0) {
    io.print();
    io.print("Check:");
    for (const line of checks) io.print(`  ${line}`);
  }
  if (report.sharedAddressReason && status) {
    io.print();
    io.print(report.sharedAddressReason);
  }
  io.print();
  io.print(nextLine(report.next));
}

/**
 * Show the domain's state and finish the command with it as the result.
 * `afterUpdate` marks a finished update, which a failed check does not fail.
 */
async function reportAndFinish(
  io: Io,
  extra: Record<string, unknown> = {},
  { afterUpdate = false } = {},
): Promise<void> {
  const report = await readReport(io, { afterUpdate });
  if (report.checkError !== undefined) {
    io.warn(
      `The update finished, but the check of ${report.status!.name} failed (${report.checkError.replace(/\.$/, "")}).`,
    );
  }
  if (!io.json) printReport(io, report);
  io.event({ type: "result", ok: true, data: { ...extra, ...report } });
}

/**
 * The note the confirmation adds when the install would also change the
 * cloud data server's code, or the refusal when the cloud runs commits this
 * checkout lacks (CLOUD-SETUP-185).
 */
async function deployNote(io: Io): Promise<string | null> {
  const state = await readCloudState(io, { signIn: true });
  if (!state) throw new CliError("Could not read the cloud. Run `starkeep login --admin`.");
  refuseBackward(state.platform, []);
  if (!platformNeedsDeploy(state.platform)) return null;
  return (
    "The update also deploys this checkout's cloud data server, which differs from the one " +
    `the cloud runs: ${platformLine(state.platform)}.`
  );
}

function printBlocks(io: Io, blocks: readonly DomainTextBlock[]): void {
  for (const line of domainTextLines(blocks)) io.print(line);
}

/** Run the cloud data server install, which acts on the saved domain. */
async function runInstall(io: Io, command: string): Promise<void> {
  io.event({
    type: "progress",
    message: "Updating the cloud. This takes 10 to 20 minutes.",
  });
  await runCloud(io, {
    name: "install-cloud-data-server",
    input: {},
    owner: PLATFORM_RUN_OWNERS.installCloudDataServer,
    lock: "platform",
    command,
  });
}

/** Ask, and on no finish with nothing changed. Returns whether to go on. */
async function approve(io: Io, question: string, yes: boolean): Promise<boolean> {
  if (await io.confirm(question, { yes })) return true;
  io.print("Nothing changed.");
  io.event({ type: "result", ok: true, data: { changed: false } });
  return false;
}

const YES_FLAG = {
  yes: { type: "boolean" as const, short: "y", description: "Approve without asking." },
};

export const cloudDomainCommand: Command = {
  name: "cloud domain",
  summary: "Show the cloud's custom domain, what it awaits, and a live check",
  usage: "",
  lane: "admin",
  flags: {},
  details:
    "Shows the custom domain, where its DNS lives, its state, the records to add at your DNS\n" +
    "provider, and a live check: whether the certificate is issued, and whether the domain and\n" +
    "every name under it point at the cloud. Ends with the command for the next step.\n" +
    "Changes nothing. The subcommands set, apply and remove change the domain.",
  async run(io, args) {
    if (args.positionals.length > 0) {
      throw usageError(
        `Unknown command "cloud domain ${args.positionals[0]}". The subcommands are set, apply and remove.`,
      );
    }
    requireCloud();
    await reportAndFinish(io);
  },
};

export const cloudDomainSetCommand: Command = {
  name: "cloud domain set",
  summary: "Set up a custom domain for the cloud, or change to another one",
  usage: "<domain> [--yes]",
  lane: "admin",
  flags: YES_FLAG,
  details:
    "Shows the records the update adds to the domain's Route53 zone in this AWS account, or\n" +
    "the steps at your DNS provider for a domain hosted elsewhere, and asks first. Then saves\n" +
    "the domain and updates the cloud, which takes 10 to 20 minutes. A domain hosted elsewhere\n" +
    "takes a second update, `starkeep cloud domain apply`, once its records are in place.\n" +
    "The update deploys this checkout's cloud data server.",
  async run(io, args) {
    requireCloud();
    const [raw, ...extra] = args.positionals;
    if (!raw || extra.length > 0) throw usageError("Name one domain, such as photos.example.com.");
    let domain: string;
    try {
      domain = validateCustomDomain(raw);
    } catch (err) {
      throw usageError(err instanceof Error ? err.message : String(err));
    }
    const config = readDomainConfig();
    const status = config.customDomainStatus;
    if (config.customDomain === domain && status?.name === domain) {
      io.print(`${domain} is already the cloud's custom domain.`);
      await reportAndFinish(io, { changed: false });
      return;
    }
    const region = config.userPoolId ? regionFromUserPoolId(config.userPoolId) : undefined;
    const refusal = customDomainSetRefusal(config, domain, region);
    if (refusal) throw new CliError(refusal, 1, "REFUSED");

    const admin: AdminCredentials = await adminCredentialsOrSignIn(io);
    let zone: { id: string; name: string } | null;
    try {
      zone = await findHostedZone(domain, admin.credentials);
    } catch (err) {
      throw new CliError(
        `Could not read the account's DNS zones: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (zone) {
      const blockers = await setUpBlockers({
        domain,
        hostedZoneId: zone.id,
        cloudfrontDomain: config.cloudfrontDomain,
        creds: admin.credentials,
      });
      if (blockers === null) {
        io.warn(
          "This sign-in cannot read the zone's records yet, so the update checks them instead. " +
            "The bootstrap update in `starkeep update --all --bootstrap` adds the read.",
        );
      } else if (blockers.length > 0) {
        throw new CliError(setUpBlockersRefusal(domain, blockers), 1, "REFUSED");
      }
    }
    const note = await deployNote(io);

    // A change from another domain removes that one in the same update.
    if (status && status.name !== domain) {
      io.print(`Changing from ${status.name} to ${domain}.`);
      io.print();
      printBlocks(io, removeWords(status.name, status));
      io.print();
    }
    printBlocks(io, setUpWords(domain, zone?.name ?? null, "cli"));
    if (note) {
      io.print();
      io.print(note);
    }
    io.print();
    if (!(await approve(io, `Set up ${domain}?`, flag(args, "yes")))) return;

    patchConfig({ customDomain: domain });
    await runInstall(io, "starkeep cloud domain set");
    io.print();
    await reportAndFinish(io, { changed: true }, { afterUpdate: true });
  },
};

export const cloudDomainApplyCommand: Command = {
  name: "cloud domain apply",
  summary: "Update the cloud for the step the custom domain awaits",
  usage: "[--yes]",
  lane: "admin",
  flags: YES_FLAG,
  details:
    "Checks the domain first, and updates the cloud only when the update can advance it: to\n" +
    "attach a domain hosted elsewhere once its certificate is issued and it points at the\n" +
    "cloud, to attach a new certificate for the domain's wildcard name, to give apps their own\n" +
    "addresses once a record in the way is gone, or to finish a removal. Exits with status 1\n" +
    "when the domain still waits on its records. The update deploys this checkout's cloud\n" +
    "data server.",
  async run(io, args) {
    requireCloud();
    const report = await readReport(io);
    const { next } = report;
    if (next.kind === "set-up") {
      io.print("The cloud has no custom domain, so nothing is left to apply.");
      io.print(nextLine(next));
      io.event({ type: "result", ok: true, data: { applied: false, ...report } });
      return;
    }
    if (next.kind === "done") {
      if (!io.json) printReport(io, report);
      io.event({ type: "result", ok: true, data: { applied: false, ...report } });
      return;
    }
    if (next.kind !== "apply") {
      if (!io.json) printReport(io, report);
      throw new CliError(
        `Nothing applied. ${next.kind === "wait" ? next.why : "The domain needs a check first."}`,
        1,
        "NOT_READY",
        undefined,
        report,
      );
    }
    const note = await deployNote(io);
    io.print(`The update will ${next.why}.`);
    if (note) io.print(note);
    if (!(await approve(io, "Update the cloud?", flag(args, "yes")))) return;
    await runInstall(io, "starkeep cloud domain apply");
    io.print();
    await reportAndFinish(io, { applied: true }, { afterUpdate: true });
  },
};

export const cloudDomainRemoveCommand: Command = {
  name: "cloud domain remove",
  summary: "Remove the cloud's custom domain",
  usage: "[--yes]",
  lane: "admin",
  flags: YES_FLAG,
  details:
    "Shows which links stop working, which records the update deletes or you delete at your DNS\n" +
    "provider, and what stays, and asks first. Then clears the domain and updates the cloud.\n" +
    "A saved domain that no update applied is cleared without an update. The update deploys\n" +
    "this checkout's cloud data server.",
  async run(io, args) {
    requireCloud();
    const config = readDomainConfig();
    const domain = config.customDomain;
    const status = config.customDomainStatus;
    if (!domain && !status) {
      io.print("The cloud has no custom domain.");
      io.event({ type: "result", ok: true, data: { changed: false } });
      return;
    }
    if (domain && !status) {
      // No update acted on it, so the cloud never answered on it (CLOUD-SETUP-115).
      patchConfig({ customDomain: null });
      io.print(`Removed ${domain}, which no update had applied. Nothing in the cloud changed.`);
      io.event({ type: "result", ok: true, data: { changed: true, updated: false } });
      return;
    }
    // The domain the cloud acted on last, which the update removes.
    const target = status!.name;
    const note = await deployNote(io);
    if (domain && domain !== target) {
      io.print(`${domain} was saved, but no update applied it. Removing it removes ${target} too.`);
      io.print();
    }
    printBlocks(io, removeWords(target, status));
    if (note) {
      io.print();
      io.print(note);
    }
    io.print();
    if (!(await approve(io, `Remove ${target}?`, flag(args, "yes")))) return;
    patchConfig({ customDomain: null });
    await runInstall(io, "starkeep cloud domain remove");
    io.print();
    io.print(`The cloud answers on ${cloudAddress(readDomainConfig())}.`);
    io.event({
      type: "result",
      ok: true,
      data: { changed: true, updated: true, address: cloudAddress(readDomainConfig()) },
    });
  },
};

export const DOMAIN_COMMANDS: Command[] = [
  cloudDomainCommand,
  cloudDomainSetCommand,
  cloudDomainApplyCommand,
  cloudDomainRemoveCommand,
];
