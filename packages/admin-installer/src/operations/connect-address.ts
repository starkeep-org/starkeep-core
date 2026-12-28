/**
 * The operations' side of the consent pages' own address, `connect.<domain>`
 * (STA-300): run the phase of `../connect-address.ts` after an install or
 * inside an uninstall, and keep what it left in `config.json`, so the next
 * run finishes it and Admin and the terminal can show it.
 *
 * Nothing here throws. The pages work on the gateway's address in any case.
 */
import { deriveInstallerArns } from "../app-cli-config";
import { setConnectReturnAddress } from "../app-sign-in-clients";
import { reconcileConnectAddress, type ConnectAddressOutcome } from "../connect-address";
import { connectHostOf } from "@starkeep/protocol-primitives";
import type { ConnectAddressState, ValidationRecord } from "../custom-domain";
import { renewing, roleChain } from "../session";
import type { OperationContext } from "./context";
import { loadInstallerConfig, writeInstallerConfig, type InstallerFileConfig } from "./config";

/** What the operator reads while a run works, and after one that ended without a word. */
const STOPPED = "The last run stopped before the consent pages' own address was finished.";

export interface SettleConnectAddressOptions {
  region: string;
  accountId: string;
  /** The cloud's own domain once it is active, or undefined when no address is wanted. */
  domain?: string;
  /** Domains whose address may exist beside those an earlier run stored. */
  alsoEarlier?: readonly (string | undefined)[];
  bootstrapCapabilities: () => Promise<ReadonlySet<string>>;
  /** The ids of the installed cloud apps. */
  installedApps: () => Promise<readonly string[]>;
  /** What finishes an unfinished run, as a sentence. */
  continues?: string;
}

/** Bring the address to the wanted state, and store the outcome for the next run. */
export async function settleConnectAddress(
  ctx: OperationContext,
  opts: SettleConnectAddressOptions,
): Promise<ConnectAddressOutcome> {
  const { region, accountId, domain } = opts;
  let earlierDomains: string[] = [];
  let kept: { record?: ValidationRecord } = {};
  let outcome: ConnectAddressOutcome;
  try {
    const config = loadInstallerConfig(ctx.starkeepDir);
    earlierDomains = [
      ...new Set([...(config.connectAddress?.domains ?? []), ...(opts.alsoEarlier ?? [])]),
    ].filter((d): d is string => !!d && d !== domain);
    // A run that finds the address healthy does not read its record again.
    const { host, record } = config.connectAddress ?? {};
    if (domain && record && host === connectHostOf(domain) && record.name === host) {
      kept = { record };
    }
    // Before the run touches AWS, so a run that is stopped still names the
    // domains that the next one cleans up.
    if (domain || earlierDomains.length > 0) {
      store(ctx, {
        state: "waiting",
        ...(domain ? { host: connectHostOf(domain) } : {}),
        ...kept,
        message: `${STOPPED} ${opts.continues ?? "Update the platform again."}`,
        domains: [...earlierDomains, ...(domain ? [domain] : [])],
      });
    }
    const arns = deriveInstallerArns(config, accountId, region);
    let opened = false;
    const manager = renewing(async () => {
      if (opened) await ctx.adminLane(region, { renew: true });
      opened = true;
      return roleChain([arns.managerRoleArn], { region });
    });
    outcome = await (ctx.overrides?.reconcileConnectAddress ?? reconcileConnectAddress)({
      stackPrefix: config.stackPrefix,
      region,
      accountId,
      manager,
      ...(domain ? { domain } : {}),
      earlierDomains,
      gatewayHost: hostOf(config.apiGatewayUrl),
      cloudfrontDomain: config.cloudfrontDomain ?? "",
      bootstrapCapabilities: [...(await opts.bootstrapCapabilities())],
      installedApps: domain ? await opts.installedApps() : [],
      setReturnAddress: async (url) => {
        // The admin's role holds the sign-in clients, and this run may
        // outlast its first session.
        await ctx.adminLane(region, { renew: true });
        await setConnectReturnAddress(
          { stackPrefix: config.stackPrefix, region, userPoolId: config.userPoolId },
          url,
        );
      },
      ...(opts.continues ? { continues: opts.continues } : {}),
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    outcome = {
      state: "waiting",
      ...(domain ? { host: connectHostOf(domain) } : {}),
      message:
        `The consent pages' own address is not finished: ${reason} ` +
        (opts.continues ?? "The next update continues."),
      leftovers: earlierDomains,
    };
  }
  try {
    const { leftovers, ...found } = outcome;
    const shown = found.state === "ready" ? { ...kept, ...found } : found;
    const domains = [...leftovers, ...(domain ? [domain] : [])];
    store(ctx, shown.state === "off" && domains.length === 0 ? undefined : { ...shown, domains });
  } catch (err) {
    console.warn(
      `Could not store the state of the consent pages' address: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return outcome;
}

function store(ctx: OperationContext, state: ConnectAddressState | undefined): void {
  const next: InstallerFileConfig = { ...loadInstallerConfig(ctx.starkeepDir) };
  if (state) next.connectAddress = state;
  else delete next.connectAddress;
  writeInstallerConfig(ctx.starkeepDir, next);
}

function hostOf(url: string | undefined): string {
  return url ? new URL(url).host : "";
}
