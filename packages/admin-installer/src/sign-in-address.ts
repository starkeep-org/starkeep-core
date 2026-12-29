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
import { ACMClient, CertificateStatus, DeleteCertificateCommand } from "@aws-sdk/client-acm";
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
  CERTIFICATE_REGION,
  CERTIFICATE_RELEASE_WAIT_MS,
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
import type { AwsCredentials } from "./session";

/** The run's contact with the world beside the AWS SDK. A test replaces it. */
export interface DomainAddressDeps {
  probe: Probe;
  sleep: (ms: number) => Promise<void>;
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
  /**
   * After an install, the domains whose certificates stay: the one that the
   * install worked on, also while it is not active, and the one whose
   * certificate the distribution keeps with no alias. Absent in an uninstall,
   * whose own sweep deletes every certificate once the distribution is gone.
   */
  keepCertificatesOf?: readonly string[];
}

/** What this part reads of the run's input. */
interface RunInput {
  stackPrefix: string;
  region: string;
  manager: () => Promise<AwsCredentials>;
  domain?: string;
  earlierDomains?: readonly string[];
  cloudfrontDomain: string;
  bootstrapCapabilities: readonly string[];
  installedApps: readonly string[];
  continues?: string;
}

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
  /** The earlier domains whose address or certificate the next run must still clean up. */
  leftovers: string[];
}

const SWITCH_WAIT = `${SIGN_IN_ADDRESS_SWITCH_WAIT_MS / 1000} seconds`;

/** The pool's address as AWS describes it. */
interface PoolAddress {
  userPoolId: string;
  certificateArn?: string;
  /** The name of the distribution that serves the address. */
  target?: string;
}

export class SignInAddressPart {
  outcome: SignInAddressOutcome = { state: "off", leftovers: [] };
  private readonly wanted: string | undefined;
  /** A domain counts until a run saw its address and its certificate gone. */
  private readonly leftovers: Set<string>;
  /** Whether new sign-ins open the wanted address. */
  private ready = false;
  /** Whether AWS holds no address of an earlier domain. */
  private onlyWanted = false;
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

  /** Bring the address to the wanted state, except for the certificates of earlier ones. */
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

  /** Delete the certificates of earlier domains, which AWS releases some minutes late. */
  async removeOldCertificates(): Promise<void> {
    if (!this.onlyWanted || this.leftovers.size === 0) return;
    try {
      const kept = this.own.keepCertificatesOf;
      if (kept) await this.deleteCertificates([...this.leftovers].filter((d) => !kept.includes(d)));
      this.leftovers.clear();
      this.outcome = { ...this.outcome, leftovers: [] };
    } catch (err) {
      const reason = isNamed(err, "ResourceInUseException")
        ? "AWS still holds it."
        : sentenceOf(err);
      const left =
        `The certificate of ${[...this.leftovers].join(" and ")} is not deleted yet: ${reason} ` +
        this.continues();
      console.warn(left);
      this.outcome = {
        ...this.outcome,
        message: [this.outcome.message, left].filter(Boolean).join(" "),
      };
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
    if (!wanted && !own.keepCertificatesOf && input.bootstrapCapabilities.includes("auth")) {
      await this.findOwnAddress();
    }
    if (!wanted && leftovers.size === 0) return;

    const refusal = input.domain ? this.refusalOf(input.domain) : undefined;
    if (!input.bootstrapCapabilities.includes("auth")) {
      // The boundary never admitted an address, so an earlier domain left none.
      if (!live) leftovers.clear();
      if (!wanted && !live) return;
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
      this.onlyWanted = true;
      return;
    }

    if (live) await this.withdraw(live);
    if (held && held !== wanted && leftovers.has(domainOf(held))) await this.deleteAddress(held);
    this.onlyWanted = true;
    if (refusal) throw refusal;
    if (!wanted) {
      console.log(`The sign-in page answers on ${own.awsHost} alone.`);
      return;
    }
    if (held && held !== wanted && !leftovers.has(domainOf(held))) {
      throw new Obstacle(
        `The user pool already has the address ${held}, which the cloud did not create. ` +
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
    this.forgotten = false;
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
    if (address && !certificates.includes(address.certificateArn ?? "")) {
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
    for (let waited = 0; ; waited += POLL_MS) {
      try {
        return await this.cognito(`create ${host}`, async (client) => {
          const held = await describe(client, host);
          if (held?.userPoolId === userPoolId) return held;
          const created = await client.send(
            new CreateUserPoolDomainCommand({
              Domain: host,
              UserPoolId: userPoolId,
              // The page that the AWS address shows, with Starkeep's style.
              ManagedLoginVersion: 2,
              CustomDomainConfig: { CertificateArn: certificateArn },
            }),
          );
          return { userPoolId, certificateArn, target: created.CloudFrontDomain };
        });
      } catch (err) {
        if (!isNamed(err, "InvalidParameterException") && !isNamed(err, "LimitExceededException")) {
          throw err;
        }
        if (this.run.isOver(waited, ANSWER_WAIT_MS) || !isPassingRefusal(err)) {
          throw new Obstacle(
            `AWS refused to create ${host}: ${sentenceOf(err)} Update the platform again once ` +
              "the cause is gone.",
          );
        }
      }
      await this.deps.sleep(POLL_MS);
    }
  }

  private async deleteCertificates(domains: readonly string[]): Promise<void> {
    const { stackPrefix } = this.input;
    if (domains.length === 0) return;
    await this.grant();
    const listed = await this.run.asBroker("list the earlier certificates", (creds) =>
      listDeploymentCertificates({ stackPrefix, domains, creds }),
    );
    let waited = 0;
    for (const { arn, domain } of listed) {
      console.log(`Deleting the certificate ${arn} for ${domain}…`);
      for (;;) {
        try {
          await this.run.asBroker("delete the certificate", (credentials) =>
            new ACMClient({ region: CERTIFICATE_REGION, credentials })
              .send(new DeleteCertificateCommand({ CertificateArn: arn }))
              .catch(ignoring("ResourceNotFoundException")),
          );
          break;
        } catch (err) {
          if (
            !isNamed(err, "ResourceInUseException") ||
            this.run.isOver(waited, CERTIFICATE_RELEASE_WAIT_MS)
          )
            throw err;
        }
        await this.deps.sleep(POLL_MS);
        waited += POLL_MS;
      }
    }
  }

  // ── The live check ───────────────────────────────────────────────────────

  /** Whether `auth.<domain>` shows this cloud's page, repeated until `budgetMs` has passed. */
  private async answers(budgetMs: number): Promise<boolean> {
    const client = { id: this.own.clientId, returnTo: localCallbackUrls()[0]! };
    for (let waited = 0; ; waited += POLL_MS) {
      if (await showsSignInPage(this.wanted!, client, this.deps.probe)) return true;
      if (this.run.isOver(waited, budgetMs)) return false;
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
  };
}

/** A refusal that ends by itself: old DNS, a policy under way, or an address that just went. */
function isPassingRefusal(err: unknown): boolean {
  const text = err instanceof Error ? err.message : "";
  return /DNS A record|Insufficient permissions|already (has|have|been|associated)/i.test(text);
}

const domainOf = (signInHost: string) => signInHost.replace(/^auth\./, "");
