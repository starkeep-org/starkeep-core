/**
 * The suite's view of the consent pages' own address, `connect.<domain>`
 * (STA-300): what the account holds of it, whether a member can open the
 * pages, and the cookies that a hostile app would plant. Everything here only
 * reads, on the operator's ambient credentials.
 */
import {
  ApiGatewayV2Client,
  GetApiMappingsCommand,
  GetApisCommand,
  GetDomainNamesCommand,
} from "@aws-sdk/client-apigatewayv2";
import {
  ACMClient,
  CertificateStatus,
  DescribeCertificateCommand,
  ListTagsForCertificateCommand,
  paginateListCertificates,
} from "@aws-sdk/client-acm";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import {
  connectAddressParameterName,
  parseConnectAddress,
  type ConnectAddress,
} from "@starkeep/protocol-primitives";

/** The tag that marks each resource of the address, beside the stack's prefix. */
const ADDRESS_TAG = "connect-address";

export interface ConnectResources {
  apis: { id: string; ownAddress: boolean }[];
  /** Each domain name with its record's target and the APIs mapped to it. */
  names: { host: string; target: string; apis: string[] }[];
  certificates: { domain: string; status: string }[];
  /** The two hosts that the broker reads, or null when the address is off. */
  live: ConnectAddress | null;
}

/** What a stack without the address holds. */
export const NO_CONNECT_ADDRESS: ConnectResources = {
  apis: [],
  names: [],
  certificates: [],
  live: null,
};

/** Whether the tags name this address of this stack. */
export function ownedBy(stackPrefix: string, tags: Record<string, string> | undefined): boolean {
  return tags?.["starkeep:stackPrefix"] === stackPrefix && tags["starkeep:appId"] === ADDRESS_TAG;
}

/** Everything in the account that carries the tags of the stack's address. */
export async function connectResources(
  stackPrefix: string,
  region: string,
): Promise<ConnectResources> {
  const gateway = new ApiGatewayV2Client({ region });
  const acm = new ACMClient({ region });

  const apis = (
    await everyPage((NextToken) => gateway.send(new GetApisCommand({ NextToken })))
  ).filter((a) => ownedBy(stackPrefix, a.Tags));
  const found = (
    await everyPage((NextToken) => gateway.send(new GetDomainNamesCommand({ NextToken })))
  ).filter((n) => ownedBy(stackPrefix, n.Tags));
  const names = [];
  for (const n of found) {
    const mappings = await gateway.send(new GetApiMappingsCommand({ DomainName: n.DomainName }));
    names.push({
      host: n.DomainName!,
      target: n.DomainNameConfigurations?.[0]?.ApiGatewayDomainName ?? "",
      apis: (mappings.Items ?? []).map((m) => m.ApiId!),
    });
  }

  const certificates = [];
  for await (const page of paginateListCertificates(
    { client: acm },
    { CertificateStatuses: Object.values(CertificateStatus) },
  )) {
    for (const { CertificateArn } of page.CertificateSummaryList ?? []) {
      const { Tags } = await acm.send(new ListTagsForCertificateCommand({ CertificateArn }));
      const tags = Object.fromEntries((Tags ?? []).map((t) => [t.Key!, t.Value ?? ""]));
      if (!ownedBy(stackPrefix, tags)) continue;
      const { Certificate } = await acm.send(new DescribeCertificateCommand({ CertificateArn }));
      certificates.push({
        domain: Certificate?.DomainName ?? "",
        status: Certificate?.Status ?? "",
      });
    }
  }

  return {
    // An API that AWS names itself would be a second way to the pages.
    apis: apis.map((a) => ({ id: a.ApiId!, ownAddress: a.DisableExecuteApiEndpoint !== true })),
    names,
    certificates,
    live: await liveAddress(stackPrefix, region),
  };
}

async function liveAddress(stackPrefix: string, region: string): Promise<ConnectAddress | null> {
  try {
    const read = await new SSMClient({ region }).send(
      new GetParameterCommand({ Name: connectAddressParameterName(stackPrefix) }),
    );
    const live = parseConnectAddress(read.Parameter?.Value ?? "");
    if (!live) throw new Error("the parameter of the consent pages' address names no hosts");
    return live;
  } catch (err) {
    if ((err as { name?: string }).name === "ParameterNotFound") return null;
    throw err;
  }
}

async function everyPage<T>(
  read: (token: string | undefined) => Promise<{ Items?: T[]; NextToken?: string }>,
): Promise<T[]> {
  const items: T[] = [];
  let token: string | undefined;
  do {
    const page = await read(token);
    items.push(...(page.Items ?? []));
    token = page.NextToken;
  } while (token);
  return items;
}

/** The names that the consent pages use for their cookies. */
const PAGE_COOKIES = ["sk_connect", "sk_connect_csrf", "sk_connections", "sk_oauth_authz"];

/**
 * What an app's page writes to `document.cookie` to plant each cookie of the
 * consent pages for every name under the domain. A browser refuses the
 * `__Host-` ones, because they name a domain.
 */
export function plantedCookies(domain: string): { plain: string[]; prefixed: string[] } {
  const planted = (name: string) => `${name}=planted; Domain=${domain}; Path=/; Secure`;
  return {
    plain: PAGE_COOKIES.map(planted),
    prefixed: PAGE_COOKIES.map((name) => planted(`__Host-${name}`)),
  };
}

/** The status and the target of one GET, without following a redirect. */
export type Look = (url: string) => Promise<{ status: number; location: string | null }>;

const look: Look = async (url) => {
  const res = await fetch(url, {
    redirect: "manual",
    headers: { connection: "close" },
    signal: AbortSignal.timeout(10_000),
  });
  await res.body?.cancel();
  return { status: res.status, location: res.headers.get("location") };
};

/**
 * Open the connections page from the gateway's link as a member does, and
 * return the host that shows it. The page asks a signed-out browser to sign
 * in, so a redirect to anywhere but `connect.<domain>` is the page's answer.
 */
export async function connectionsPageHost(gatewayUrl: string, open: Look = look): Promise<string> {
  const link = new URL("/connections", gatewayUrl);
  const first = await open(link.href);
  const forward = first.location ? new URL(first.location, link) : null;
  if (!forward || forward.pathname !== "/connections") {
    if (first.status >= 400) throw new Error(`${link.host} answered ${first.status}`);
    return link.host;
  }
  const second = await open(forward.href);
  if (second.status >= 400) throw new Error(`${forward.host} answered ${second.status}`);
  return forward.host;
}

/**
 * Open the connections page again and again until `stop()`, which returns each
 * failure. One failed try counts only when the next one, a moment later, fails
 * too, so a lost packet of this computer is no failure of the cloud.
 */
export function watchConnectionsPage(
  gatewayUrl: string,
  open: Look = look,
  everyMs = 5_000,
): { stop: () => Promise<{ failures: string[]; hosts: string[] }> } {
  const failures: string[] = [];
  const hosts: string[] = [];
  let stopped = false;
  const run = (async () => {
    let failed = false;
    while (!stopped) {
      try {
        const host = await connectionsPageHost(gatewayUrl, open);
        if (hosts.at(-1) !== host) hosts.push(host);
        failed = false;
      } catch (err) {
        if (failed) failures.push(`${new Date().toISOString()} ${String(err)}`);
        failed = true;
      }
      await new Promise((r) => setTimeout(r, failed ? Math.min(2_000, everyMs) : everyMs));
    }
  })();
  return {
    stop: async () => {
      stopped = true;
      await run;
      return { failures, hosts };
    },
  };
}
