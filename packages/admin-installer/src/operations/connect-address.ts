/**
 * The operations' side of the cloud's own addresses, `connect.<domain>` for the
 * consent pages and `auth.<domain>` for the sign-in page (STA-300): run the
 * phase of `../connect-address.ts` after an install or inside an uninstall, and
 * keep what it left in `config.json`, so the next run finishes it and Admin and
 * the terminal can show it.
 *
 * Nothing here throws. The pages work on AWS's addresses in any case.
 */
import { deriveInstallerArns } from "../app-cli-config";
import { deleteSignInAddressParameter } from "../app-creds";
import { setConnectReturnAddress, signInAddressOfPool } from "../app-sign-in-clients";
import { reconcileConnectAddress, type ConnectAddressOutcome } from "../connect-address";
import { sentenceOf } from "../domain-address-run";
import {
  connectHostOf,
  SIGN_IN_ADDRESS_SWITCH_WAIT_MS,
  signInHostOf,
} from "@starkeep/protocol-primitives";
import type { ConnectAddressState, SignInAddressState, ValidationRecord } from "../custom-domain";
import type { SignInAddressInput, SignInAddressOutcome } from "../sign-in-address";
import { renewing, roleChain } from "../session";
import type { OperationContext } from "./context";
import { loadInstallerConfig, writeInstallerConfig, type InstallerFileConfig } from "./config";

/** What the operator reads while a run works, and after one that ended without a word. */
const STOPPED = "The last run stopped before the consent pages' own address was finished.";
const SIGN_IN_STOPPED = "The last run stopped before the sign-in page's own address was finished.";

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
  /** Domains to keep for the next install, which deletes their certificates. */
  certificatesLeft?: readonly string[];
  /** What finishes an unfinished run, as a sentence. */
  continues?: string;
  /** What an install knows about the sign-in page's address (`../sign-in-address.ts`). */
  signIn?: Pick<SignInAddressInput, "withdrawn" | "uninstall">;
}

/**
 * Before an install that changes or removes the domain: send new sign-ins to
 * the AWS address, and wait until the whole cloud does. The install deletes the
 * records of the earlier domain, and the page on `auth.<domain>` goes with
 * them, long before the phase after the install could switch (CLOUD-SETUP-850).
 * Whether the address was withdrawn.
 */
export async function withdrawSignInAddress(
  ctx: OperationContext,
  opts: { region: string; accountId: string },
): Promise<boolean> {
  const { region, accountId } = opts;
  try {
    const config = loadInstallerConfig(ctx.starkeepDir);
    const earlier = config.customDomainStatus?.name;
    if (!earlier || earlier === config.customDomain) return false;
    const { managerRoleArn } = deriveInstallerArns(config, accountId, region);
    const withdrawn = await (ctx.overrides?.deleteSignInAddress?.() ??
      deleteSignInAddressParameter({
        stackPrefix: config.stackPrefix,
        region,
        awsCreds: await roleChain([managerRoleArn], { region }),
      }));
    if (!withdrawn) return false;
    console.log(
      `New sign-ins open the AWS address while the domain changes. Waiting ` +
        `${SIGN_IN_ADDRESS_SWITCH_WAIT_MS / 1000} seconds, until the whole cloud knows…`,
    );
    await (ctx.overrides?.sleep ?? sleep)(SIGN_IN_ADDRESS_SWITCH_WAIT_MS);
    return true;
  } catch (err) {
    console.warn(
      `Could not return the sign-in page to the AWS address before the update: ${sentenceOf(err)} ` +
        "Sign-ins on the earlier domain may fail until the update has finished.",
    );
    return false;
  }
}

/** Bring the address to the wanted state, and store the outcome for the next run. */
export async function settleConnectAddress(
  ctx: OperationContext,
  opts: SettleConnectAddressOptions,
): Promise<ConnectAddressOutcome> {
  const { region, accountId, domain } = opts;
  let earlierDomains: string[] = [];
  let kept: { record?: ValidationRecord } = {};
  let signInRecord: ValidationRecord | undefined;
  let outcome: ConnectAddressOutcome;
  try {
    const config = loadInstallerConfig(ctx.starkeepDir);
    earlierDomains = [
      ...new Set([...(config.connectAddress?.domains ?? []), ...(opts.alsoEarlier ?? [])]),
    ].filter((d): d is string => !!d && d !== domain);
    // Only the run that sets an address up reads its record, and the operator
    // must keep that record in every state.
    const { host, record } = config.connectAddress ?? {};
    if (domain && record && host === connectHostOf(domain) && record.name === host) {
      kept = { record };
    }
    const earlierSignIn = config.connectAddress?.signIn;
    if (domain && earlierSignIn?.host === signInHostOf(domain)) signInRecord = earlierSignIn.record;
    // Before the run touches AWS, so a run that is stopped still names the
    // domains that the next one cleans up.
    if (domain || earlierDomains.length > 0) {
      store(ctx, {
        state: "waiting",
        ...(domain ? { host: connectHostOf(domain) } : {}),
        ...kept,
        message: `${STOPPED} ${opts.continues ?? "Update the platform again."}`,
        domains: [...earlierDomains, ...(domain ? [domain] : [])],
        ...(domain
          ? {
              signIn: {
                state: "waiting",
                host: signInHostOf(domain),
                message: `${SIGN_IN_STOPPED} ${opts.continues ?? "Update the platform again."}`,
                ...(signInRecord ? { record: signInRecord } : {}),
              },
            }
          : {}),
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
      ...(config.userPoolId && config.deviceUserPoolClientId && config.cognitoDomain
        ? {
            signIn: {
              userPoolId: config.userPoolId,
              clientId: config.deviceUserPoolClientId,
              awsHost: config.cognitoDomain,
              addressOfPool: async () => {
                await ctx.adminLane(region, { renew: true });
                return signInAddressOfPool({ region, userPoolId: config.userPoolId });
              },
              ...opts.signIn,
            },
          }
        : {}),
    });
  } catch (err) {
    outcome = {
      state: "waiting",
      ...(domain ? { host: connectHostOf(domain) } : {}),
      message:
        `The consent pages' own address is not finished: ${sentenceOf(err)} ` +
        (opts.continues ?? "The next update continues."),
      leftovers: earlierDomains,
    };
  }
  try {
    const { leftovers, signIn, ...found } = outcome;
    const shown = found.state === "off" ? found : { ...kept, ...found };
    const domains = [
      ...new Set([
        ...leftovers,
        ...(signIn?.leftovers ?? []),
        ...(opts.certificatesLeft ?? []),
        ...(domain ? [domain] : []),
      ]),
    ];
    const signInState = signIn && signInStateOf(signIn, signInRecord);
    store(
      ctx,
      shown.state === "off" && domains.length === 0
        ? undefined
        : { ...shown, domains, ...(signInState ? { signIn: signInState } : {}) },
    );
  } catch (err) {
    console.warn(
      `Could not store the state of the consent pages' address: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return outcome;
}

/** What the config keeps of the sign-in page's part, with the CNAME that a live page may need. */
function signInStateOf(
  { state, host, message, record }: SignInAddressOutcome,
  earlierRecord: ValidationRecord | undefined,
): SignInAddressState | undefined {
  if (state === "off") return undefined;
  const kept = record ?? earlierRecord;
  return {
    state,
    ...(host ? { host } : {}),
    ...(message ? { message } : {}),
    ...(kept ? { record: kept } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
