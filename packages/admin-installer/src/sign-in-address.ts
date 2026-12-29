/**
 * The sign-in page's own address, `auth.<domain>` (STA-300): a custom domain of
 * the user pool, under the certificate of the cloud's domain. AWS serves it
 * from a distribution of its own, which takes the name ahead of the cloud's
 * wildcard name, so the wildcard record `*.<domain>` leads there and the zone
 * needs no record.
 *
 * This is one part of the installer's run in `connect-address.ts`. It brings
 * AWS to the wanted state from whatever an earlier run left. The parameter
 * comes last in a setup and goes first in a removal, and the address goes only
 * once no copy of the broker names it any more, so a member can sign in at
 * every moment.
 *
 * It never throws. The page works on the AWS address in any case.
 */
import { CertificateStatus } from "@aws-sdk/client-acm";
import {
  CognitoIdentityProviderClient,
  CreateUserPoolDomainCommand,
  DeleteUserPoolDomainCommand,
  DescribeUserPoolDomainCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  connectHostOf,
  localCallbackUrls,
  MAX_SIGN_IN_HOST_LENGTH,
  parseSignInAddress,
  SIGN_IN_ADDRESS_SWITCH_WAIT_MS,
  signInAddressParameterName,
  signInAddressProblem,
  signInHostOf,
} from "@starkeep/protocol-primitives";
import { deleteSignInAddressParameter, putSignInAddressParameter } from "./app-creds";
import { showsSignInPage, type Probe } from "./connect-probe";
import {
  findForeignRecords,
  findHostedZone,
  listDeploymentCertificates,
  type ValidationRecord,
} from "./custom-domain";
import {
  ANSWER_WAIT_MS,
  type DomainAddressRun,
  ignoring,
  isNamed,
  Obstacle,
  POLL_MS,
  RECHECK_WAIT_MS,
  sentenceOf,
} from "./domain-address-run";
import type { ConnectAddressInput } from "./connect-address";

/** The run's contact with the world beside the AWS SDK. A test replaces it. */
export interface DomainAddressDeps {
  probe: Probe;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Whether public DNS leads a name to a CloudFront address. */
  leadsTo: (name: string, target: string) => Promise<boolean>;
}

export interface SignInAddressInput {
  userPoolId: string;
  /** A client of the pool that accepts the local return addresses, for the live check. */
  clientId: string;
  /** The address that AWS gave the pool, which always shows the page. */
  awsHost: string;
  /** The pool's own address now, whoever created it. */
  addressOfPool: () => Promise<string | undefined>;
  /** Whether the update withdrew the parameter before the install, and waited. */
  withdrawn?: boolean;
  /** Whether the whole cloud goes, so the pool's address goes on any domain. */
  uninstall?: boolean;
}

/** What this part reads of the run's input. */
type RunInput = Pick<
  ConnectAddressInput,
  | "stackPrefix"
  | "region"
  | "manager"
  | "domain"
  | "earlierDomains"
  | "cloudfrontDomain"
  | "bootstrapCapabilities"
  | "installedApps"
  | "continues"
>;

export interface SignInAddressOutcome {
  /**
   * `ready`: new sign-ins open `host`. `waiting`: they open the AWS address,
   * and `message` says why. `off`: no address is wanted.
   */
  state: "ready" | "waiting" | "off";
  host?: string;
  message?: string;
  /** The record to add at the domain's DNS provider when the wildcard record does not lead there. */
  record?: ValidationRecord;
  /** The earlier domains whose address the next run must still clean up. */
  leftovers: string[];
}

const SWITCH_WAIT = `${SIGN_IN_ADDRESS_SWITCH_WAIT_MS / 1000} seconds`;

/** The pool's address as AWS describes it. */
interface PoolAddress {
  userPoolId: string;
  certificateArn?: string;
  /** The name of the distribution that serves the address. */
  target?: string;
  status?: string;
}

export class SignInAddressPart {
  outcome: SignInAddressOutcome = { state: "off", leftovers: [] };
  private readonly wanted: string | undefined;
  /** A domain counts until a run saw its address gone. */
  private readonly leftovers: Set<string>;
  /** Whether new sign-ins open the wanted address. */
  private ready = false;
  /**
   * Whether every copy of the broker has forgotten the parameter. A run that
   * finds no parameter cannot know, because an earlier one may have stopped
   * right after its deletion.
   */
  private forgotten: boolean;

  constructor(
    private readonly input: RunInput,
    private readonly own: SignInAddressInput,
    private readonly deps: DomainAddressDeps,
    private readonly run: DomainAddressRun,
  ) {
    this.wanted = input.domain ? signInHostOf(input.domain) : undefined;
    this.forgotten = own.withdrawn === true;
    this.leftovers = new Set((input.earlierDomains ?? []).filter((d) => d !== input.domain));
  }

  /** Bring the address to the wanted state. */
  async settle(): Promise<void> {
    try {
      await this.settleAddress();
      this.outcome = {
        state: this.ready ? "ready" : "off",
        ...(this.wanted ? { host: this.wanted } : {}),
        leftovers: [...this.leftovers],
      };
    } catch (err) {
      this.fail(err);
    }
  }

  private continues(): string {
    return this.input.continues ?? "The next update continues.";
  }

  private fail(err: unknown): void {
    const { wanted, own } = this;
    const reason = sentenceOf(err);
    const leftovers = [...this.leftovers];
    if (!wanted && leftovers.length === 0) {
      // A cloud without its own domain has no address to report on.
      console.warn(`Could not look for an earlier address of the sign-in page: ${reason}`);
      this.outcome = { state: "off", leftovers };
      return;
    }
    const left = leftovers.map(signInHostOf).join(" and ");
    const message = !wanted
      ? `${left} is not removed completely: ${reason} ${this.continues()}`
      : err instanceof Obstacle
        ? `The sign-in page stays on ${own.awsHost}. ${reason}`
        : `The sign-in page's own address is not finished: ${reason} ${this.continues()}`;
    console.warn(message);
    this.outcome = {
      state: "waiting",
      ...(wanted ? { host: wanted } : {}),
      message,
      ...(err instanceof Obstacle && err.record ? { record: err.record } : {}),
      leftovers,
    };
  }

  private async settleAddress(): Promise<void> {
    const { input, own, wanted, leftovers } = this;
    await this.run.startClean();

    const live = await this.liveAddress();
    if (live && live !== wanted) leftovers.add(domainOf(live));
    if (!wanted && own.uninstall && input.bootstrapCapabilities.includes("auth")) {
      await this.findOwnAddress();
    }
    if (!wanted && leftovers.size === 0) return;

    const refusal = input.domain ? this.refusalOf(input.domain) : undefined;
    if (!input.bootstrapCapabilities.includes("auth")) {
      // The boundary never admitted an address, so an earlier domain left none.
      if (!live) leftovers.clear();
      if (!wanted && !live) return;
      // Manager deletes the parameter, and needs no right of the boundary.
      if (live) await this.withdraw(live);
      throw (
        refusal ??
        new Obstacle(
          "The deployment's bootstrap predates auth.<domain>. Run " +
            "`starkeep update --platform --bootstrap` with the AWS account owner's credentials, " +
            "then update the platform again.",
        )
      );
    }

    // AWS allows a pool one address of its own.
    const held = await own.addressOfPool();
    if (!refusal && live === wanted && held === wanted && (await this.answers(RECHECK_WAIT_MS))) {
      this.ready = true;
      leftovers.clear();
      return;
    }

    if (live) await this.withdraw(live);
    if (held && held !== wanted && leftovers.has(domainOf(held))) await this.deleteAddress(held);
    const unknown = held && held !== wanted && !leftovers.has(domainOf(held)) ? held : undefined;
    leftovers.clear();
    if (refusal) throw refusal;
    if (!wanted) {
      console.log(`The sign-in page answers on ${own.awsHost} alone.`);
      return;
    }
    if (unknown) {
      throw new Obstacle(
        `The user pool already has the address ${unknown}, which the cloud did not create. ` +
          "Delete it, then update the platform again.",
      );
    }
    await this.setUp(wanted, input.domain!);
  }

  /**
   * In an uninstall, the pool's address on a domain that this computer never
   * learned. The certificate's tags tell it from one that the operator created.
   */
  private async findOwnAddress(): Promise<void> {
    const held = await this.own.addressOfPool();
    if (!held || held !== signInHostOf(domainOf(held)) || this.leftovers.has(domainOf(held)))
      return;
    const address = await this.cognito(`look up ${held}`, (client) => describe(client, held));
    const { stackPrefix } = this.input;
    const certificates = await this.run.asBroker("list the domain's certificates", (creds) =>
      listDeploymentCertificates({ stackPrefix, domains: [domainOf(held)], creds }),
    );
    if (certificates.some((c) => c.arn === address?.certificateArn)) {
      this.leftovers.add(domainOf(held));
    }
  }

  /** What keeps this domain from carrying the address, whatever AWS says. */
  private refusalOf(domain: string): Obstacle | undefined {
    const host = signInHostOf(domain);
    switch (signInAddressProblem(domain)) {
      case "too-long":
        return new Obstacle(
          `${host} is longer than the ${MAX_SIGN_IN_HOST_LENGTH} characters that AWS allows.`,
        );
      case "ending":
        return new Obstacle(`Older phone apps could not open a sign-in page on ${host}.`);
      case "too-many-parts":
        return new Obstacle(
          `${domain} has too many parts between its dots, so each sign-in would need too many ` +
            "redirects.",
        );
    }
    if (this.input.installedApps.includes("auth")) {
      return new Obstacle(
        `The installed app "auth" holds ${host}. Uninstall it, then update the platform again.`,
      );
    }
    return undefined;
  }

  // ── The switch ───────────────────────────────────────────────────────────

  private liveAddress(): Promise<string | null> {
    const { region, stackPrefix } = this.input;
    return this.run.asBroker("read the sign-in page's address", async (credentials) => {
      const read = await new SSMClient({ region, credentials })
        .send(new GetParameterCommand({ Name: signInAddressParameterName(stackPrefix) }))
        .catch(ignoring("ParameterNotFound"));
      return parseSignInAddress(read?.Parameter?.Value ?? "");
    });
  }

  /** Send new sign-ins to the AWS address. The page stays on both for now. */
  private async withdraw(live: string): Promise<void> {
    const { region, stackPrefix, manager } = this.input;
    console.log(`Returning the sign-in page from ${live} to ${this.own.awsHost}…`);
    await deleteSignInAddressParameter({ stackPrefix, region, awsCreds: await manager() });
  }

  // ── AWS's side ───────────────────────────────────────────────────────────

  private async cognito<T>(
    label: string,
    use: (client: CognitoIdentityProviderClient) => Promise<T>,
  ): Promise<T> {
    await this.grant();
    const { region } = this.input;
    return this.run.asBroker(label, (credentials) =>
      use(new CognitoIdentityProviderClient({ region, credentials })),
    );
  }

  /** The policy covers the consent pages' names too, because they need it next. */
  private async grant(): Promise<void> {
    const { domain } = this.input;
    await this.run.grant([...(domain ? [domain] : []), ...this.leftovers].map(connectHostOf));
  }

  private async deleteAddress(host: string): Promise<void> {
    if (!this.forgotten) {
      console.log(`Waiting ${SWITCH_WAIT}, until no sign-in leads to ${host} any more…`);
      await this.deps.sleep(SIGN_IN_ADDRESS_SWITCH_WAIT_MS);
      this.forgotten = true;
    }
    const { userPoolId } = this.own;
    await this.cognito(`delete ${host}`, async (client) => {
      // Looked up inside the retried call, because a lost answer repeats it.
      if ((await describe(client, host))?.userPoolId !== userPoolId) return;
      console.log(`Deleting ${host}…`);
      await client.send(new DeleteUserPoolDomainCommand({ Domain: host, UserPoolId: userPoolId }));
    });
  }

  private async setUp(host: string, domain: string): Promise<void> {
    const { cloudfrontDomain } = this.input;
    let address = await this.cognito(`look up ${host}`, (client) => describe(client, host));
    if (address && address.userPoolId !== this.own.userPoolId) {
      throw new Obstacle(`Another user pool in AWS already has the address ${host}.`);
    }

    const { asBroker } = this.run;
    const zone = await asBroker("find the domain's zone", (creds) => findHostedZone(domain, creds));
    /** Whether the cloud's own wildcard record leads every free name to CloudFront. */
    let wildcard = false;
    if (zone) {
      const recordsAt = (name: string, ownedAliasTargets: string[]) =>
        asBroker("read the zone's records", (creds) =>
          findForeignRecords({
            name,
            hostedZoneId: zone.id,
            ownedAliasTargets,
            expectedCname: address?.target,
            creds,
          }),
        );
      const foreign = await recordsAt(host, address?.target ? [address.target] : []);
      if (foreign.length > 0) {
        throw new Obstacle(
          `Route53 already has ${foreign.join(" and ")}, which the cloud did not create. ` +
            "Delete it, then update the platform again.",
        );
      }
      wildcard = (await recordsAt(`*.${domain}`, [cloudfrontDomain])).length === 0;
    }

    const certificates = await this.usableCertificates(domain);
    if (certificates.length === 0) {
      throw new Obstacle(
        `The domain's certificate does not cover ${host} yet. Update the platform again once ` +
          `AWS has issued the certificate for *.${domain}.`,
      );
    }
    const usable = (a: PoolAddress) =>
      a.status !== "FAILED" && certificates.includes(a.certificateArn ?? "");
    if (address && !usable(address)) {
      await this.deleteAddress(host);
      address = undefined;
    }
    address ??= await this.create(host, certificates[0]!);

    const { target } = address;
    const leads = async () =>
      (await this.deps.leadsTo(host, cloudfrontDomain)) ||
      (target !== undefined && (await this.deps.leadsTo(host, target)));
    // Without a record that leads to CloudFront, a wait helps nobody.
    if (await this.answers(wildcard || (await leads()) ? ANSWER_WAIT_MS : 0)) {
      await this.name(host);
      return;
    }
    const record = !wildcard && target ? { name: host, type: "CNAME", value: target } : undefined;
    throw new Obstacle(
      `${host} does not show the sign-in page yet. ` +
        (record
          ? `Add the record CNAME ${host} → ${target} at the domain's DNS provider, then update ` +
            "the platform again."
          : "Update again in a few minutes."),
      record,
    );
  }

  private async name(host: string): Promise<void> {
    const { region, stackPrefix, manager } = this.input;
    await putSignInAddressParameter({
      stackPrefix,
      signInHost: host,
      region,
      awsCreds: await manager(),
    });
    this.ready = true;
    console.log(`The sign-in page answers on ${host}.`);
  }

  /** The domain's issued certificates that name `*.<domain>`, which covers the address. */
  private async usableCertificates(domain: string): Promise<string[]> {
    const { stackPrefix } = this.input;
    const listed = await this.run.asBroker("list the domain's certificates", (creds) =>
      listDeploymentCertificates({ stackPrefix, domains: [domain], creds }),
    );
    return listed
      .filter((c) => c.wildcard && c.status === CertificateStatus.ISSUED)
      .map((c) => c.arn);
  }

  /**
   * Create the address. AWS refuses it for minutes while its own view of the
   * domain's record, of the role's rights or of an address that just went is
   * old, so a refusal counts only when it lasts.
   */
  private async create(host: string, certificateArn: string): Promise<PoolAddress> {
    const { userPoolId } = this.own;
    console.log(`Creating ${host}…`);
    const isOver = this.run.limit(ANSWER_WAIT_MS);
    for (let first = true; ; first = false) {
      try {
        return await this.cognito(`create ${host}`, async (client) => {
          const held = await describe(client, host);
          if (held?.userPoolId === userPoolId) return held;
          const created = await client
            .send(
              new CreateUserPoolDomainCommand({
                Domain: host,
                UserPoolId: userPoolId,
                // The page that the AWS address shows, with Starkeep's style.
                ManagedLoginVersion: 2,
                CustomDomainConfig: { CertificateArn: certificateArn },
              }),
            )
            .catch(asDenial);
          return { userPoolId, certificateArn, target: created.CloudFrontDomain };
        });
      } catch (err) {
        const denied = isMissingRight(err);
        const refused =
          isNamed(err, "InvalidParameterException") || isNamed(err, "LimitExceededException");
        if (!denied && !refused) throw err;
        // The call itself repeated a denial for minutes.
        if (denied || isOver() || !isPassingRefusal(err)) {
          throw new Obstacle(
            `AWS refused to create ${host}: ${sentenceOf(err)} Update the platform again once ` +
              "the cause is gone.",
          );
        }
      }
      if (first) {
        console.log(
          `AWS does not accept ${host} yet. Trying for up to ${minutes(ANSWER_WAIT_MS)}…`,
        );
      }
      await this.deps.sleep(POLL_MS);
    }
  }

  // ── The live check ───────────────────────────────────────────────────────

  /** Whether `auth.<domain>` shows this cloud's page, repeated until `budgetMs` has passed. */
  private async answers(budgetMs: number): Promise<boolean> {
    const client = { id: this.own.clientId, returnTo: localCallbackUrls()[0]! };
    const isOver = this.run.limit(budgetMs);
    for (let first = true; ; first = false) {
      if (await showsSignInPage(this.wanted!, client, this.deps.probe)) return true;
      if (isOver()) return false;
      if (first) {
        console.log(
          `${this.wanted} does not show the sign-in page yet. ` +
            `Waiting for up to ${minutes(budgetMs)}…`,
        );
      }
      await this.deps.sleep(POLL_MS);
    }
  }
}

async function describe(
  client: CognitoIdentityProviderClient,
  host: string,
): Promise<PoolAddress | undefined> {
  const { DomainDescription: found } =
    (await client
      .send(new DescribeUserPoolDomainCommand({ Domain: host }))
      .catch(ignoring("ResourceNotFoundException"))) ?? {};
  if (!found?.UserPoolId) return undefined;
  return {
    userPoolId: found.UserPoolId,
    certificateArn: found.CustomDomainConfig?.CertificateArn,
    target: found.CloudFrontDistribution,
    status: found.Status,
  };
}

/** A refusal that ends by itself: old DNS, or an address that just went. */
function isPassingRefusal(err: unknown): boolean {
  const text = err instanceof Error ? err.message : "";
  return /DNS A record|already (has|have|been|associated)/i.test(text);
}

/** CloudFront's denial inside Cognito's answer: the policy is under way, or lacks the right. */
function isMissingRight(err: unknown): boolean {
  return err instanceof Error && /Insufficient permissions/i.test(err.message);
}

/**
 * Cognito reports {@link isMissingRight} as a wrong parameter. As a denial, it
 * makes the retry open a new session, because one that met a denial right after
 * a grant can go on meeting it (`retryingSession`).
 */
function asDenial(err: unknown): never {
  if (!isMissingRight(err)) throw err;
  throw Object.assign(new Error((err as Error).message), { name: "AccessDeniedException" });
}

const minutes = (ms: number) => (ms === 60_000 ? "1 minute" : `${ms / 60_000} minutes`);

const domainOf = (signInHost: string) => signInHost.replace(/^auth\./, "");
