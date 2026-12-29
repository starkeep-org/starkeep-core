/**
 * The custom domain's state in words, from `config.json` alone, for
 * `starkeep cloud domain` and the `CUSTOM DOMAIN` line of `starkeep cloud
 * status` (STA-141, CLOUD-SETUP-187).
 */
import type {
  CustomDomainConfigFields,
  CustomDomainStatus,
} from "@starkeep/admin-installer/custom-domain";
import { customDomainNext } from "@starkeep/admin-installer/custom-domain-text";
import { readConfig } from "@starkeep/operator/config";

export type DomainConfig = CustomDomainConfigFields & {
  stackPrefix?: string;
  userPoolId?: string;
  cloudfrontDomain?: string;
  publicBaseUrl?: string;
  apiGatewayUrl?: string;
  deviceUserPoolClientId?: string;
  cognitoDomain?: string;
};

export const readDomainConfig = (): DomainConfig => (readConfig() ?? {}) as DomainConfig;

/** The cloud's address now: the canonical host the last install recorded. */
export function cloudAddress(config: DomainConfig): string {
  return (
    config.publicBaseUrl ??
    (config.cloudfrontDomain ? `https://${config.cloudfrontDomain}` : "its cloudfront.net address")
  );
}

/**
 * Where new sign-ins open on a cloud that answers on its own domain, or null.
 * Without a domain the page has one address, which nobody chose.
 */
export function signInPageHost(config: DomainConfig): string | null {
  if (config.customDomainStatus?.status !== "active") return null;
  const own = config.connectAddress?.signIn;
  return (own?.state === "ready" ? own.host : config.cognitoDomain) ?? null;
}

/** The state line for the domain, as Admin's section words it. */
export function stateLine(
  { domain, status }: { domain: string | null; status: CustomDomainStatus | null | undefined },
  config: DomainConfig,
): string {
  if (!domain && !status) return `no custom domain; the cloud answers on ${cloudAddress(config)}`;
  if (!domain && status) {
    if (status.status === "pending-validation") {
      return `removed, but the cloud has not deleted the certificate requested for ${status.name} yet`;
    }
    if (status.status === "awaiting-dns") {
      return `removed, but the cloud still accepts ${status.name}, though no link uses it`;
    }
    return `removed, but the cloud still answers on ${status.name}`;
  }
  if (status?.name !== domain) return "saved, but no update has acted on it yet";
  if (status.status === "pending-validation") return "the certificate awaits validation";
  if (status.status === "awaiting-dns") {
    return "attached, but the domain does not point at the cloud yet, so links keep the cloud's cloudfront.net address";
  }
  return `active; the cloud answers on ${domain}`;
}

/**
 * The custom domain as `starkeep cloud status` names it, from `config.json`
 * alone, so the status needs no check (CLOUD-SETUP-187).
 */
export function domainStatusLine(): string {
  const config = readDomainConfig();
  const domain = config.customDomain ?? null;
  const status = config.customDomainStatus;
  if (!domain && !status) return "none";
  const state = stateLine({ domain, status }, config);
  const named = domain ?? status!.name;
  const next = customDomainNext({
    domain: domain ?? undefined,
    status,
    connect: config.connectAddress,
  });
  if (next.kind === "apply")
    return `${named}, ${state}; run \`starkeep cloud domain apply\` to ${next.why}`;
  if (next.kind === "check") return `${named}, ${state}; run \`starkeep cloud domain\` to check it`;
  return `${named}, ${state}`;
}
