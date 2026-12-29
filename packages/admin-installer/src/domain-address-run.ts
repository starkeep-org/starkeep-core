/**
 * What the two parts of a run on the cloud's own addresses share (STA-300):
 * the consent pages at `connect.<domain>` (`connect-address.ts`) and the
 * sign-in page at `auth.<domain>` (`sign-in-address.ts`).
 *
 * Both work as the cloud data server's role under one temporary policy. A
 * policy of its own for each part would follow the other's within seconds, and
 * AWS then goes on answering by the earlier one for minutes.
 */
import { attachTempDomainAddressesPolicy, detachTempDomainAddressesPolicy } from "./iam";
import { retryingSession } from "./retry-on-access-denied";
import { roleChain, type AwsCredentials } from "./session";
import type { ValidationRecord } from "./custom-domain";

export const POLL_MS = 10_000;
/** How long a run waits for an address to answer that it has just set up. */
export const ANSWER_WAIT_MS = 5 * 60_000;
/** How long a live address may fail before the run repairs it. */
export const RECHECK_WAIT_MS = 60_000;
/**
 * How long one call to AWS may repeat, because the update waits for the run.
 * The limit is longer than the retry's own 24 attempts take when AWS answers
 * at once, so a fresh policy keeps its whole time to take effect.
 */
const CALL_WAIT_MS = 4 * 60_000;
/** How long a call waits after AWS throttled it, for a limit of some calls a second. */
const THROTTLED_WAIT_MS = 10_000;
/**
 * How long a run may take before its waits for AWS end. The longest waits of
 * both parts would add up to about 34 minutes, and an operator watches the
 * update. When the time is up, each wait ends after one more look, and the next
 * run continues. The waits for the copies of the broker always last in full.
 */
const RUN_WAIT_MS = 25 * 60_000;

/** A reason to leave the pages on AWS's address that the operator can act on. */
export class Obstacle extends Error {
  constructor(
    message: string,
    readonly record?: ValidationRecord,
  ) {
    super(message);
  }
}

/** An error's message, ended with a full stop, so another sentence can follow. */
export function sentenceOf(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err)).trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

export function isNamed(err: unknown, name: string): boolean {
  return (err as { name?: string } | null)?.name === name;
}

export function ignoring(name: string): (err: unknown) => undefined {
  return (err) => {
    if (!isNamed(err, name)) throw err;
    return undefined;
  };
}

/** The role's session and its temporary policy, for one run. */
export class DomainAddressRun {
  readonly asBroker: <T>(
    label: string,
    use: (creds: AwsCredentials) => Promise<T>,
    throttledDelayMs?: number,
  ) => Promise<T>;
  /** The host names that the attached policy covers, or null without one. */
  private granted: Set<string> | null = null;
  /** Whether the role may hold the policy. An earlier run may have left it. */
  private mayHoldPolicy = true;
  private readonly startedAt: number;

  constructor(
    private readonly input: {
      stackPrefix: string;
      region: string;
      accountId: string;
      manager: () => Promise<AwsCredentials>;
      signIn?: { userPoolId: string };
    },
    /** The run's clock. */
    private readonly now: () => number,
  ) {
    this.startedAt = now();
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
  }

  /**
   * Start the limit of a repeated look at AWS. The answer tells whether the look
   * must end, because its own limit or the run's is reached. The clock counts
   * the looks and the calls too, which can take longer than the pauses.
   */
  limit(limitMs: number): () => boolean {
    const start = this.now();
    return () => this.now() - start >= limitMs || this.now() - this.startedAt >= RUN_WAIT_MS;
  }

  /** Remove the policy that a run which stopped may have left. */
  async startClean(): Promise<void> {
    if (!this.granted && this.mayHoldPolicy) await this.detach();
  }

  /** Attach the policy for `connect.<domain>` names, beside those it covers already. */
  async grant(connectHosts: readonly string[]): Promise<void> {
    if (this.granted && connectHosts.every((h) => this.granted!.has(h))) return;
    const hosts = [...new Set([...(this.granted ?? []), ...connectHosts])];
    if (!this.granted) {
      console.log(
        "Changing the addresses of the sign-in page and the consent pages. " +
          "This can take up to 30 minutes.",
      );
    }
    // First, because an attach that threw may still have reached IAM.
    this.mayHoldPolicy = true;
    const { stackPrefix, accountId, region, signIn, manager } = this.input;
    await attachTempDomainAddressesPolicy(
      { stackPrefix, accountId, region, hosts, userPoolId: signIn?.userPoolId },
      await manager(),
    );
    this.granted = new Set(hosts);
  }

  /** The role works without the policy, so a failed detach is a warning. */
  async dropPolicy(): Promise<void> {
    if (!this.mayHoldPolicy) return;
    try {
      await this.detach();
    } catch (err) {
      console.warn(
        `Could not detach temp-domain-addresses: ${sentenceOf(err)} ` +
          "The next install, update or uninstall removes it.",
      );
    }
  }

  private async detach(): Promise<void> {
    await detachTempDomainAddressesPolicy(this.input.stackPrefix, await this.input.manager());
    this.granted = null;
    this.mayHoldPolicy = false;
  }
}
