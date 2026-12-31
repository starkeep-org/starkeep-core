/**
 * The suite's view of the consent pages' own address, `connect.<domain>`
 * (STA-300): what the account holds of it, whether a member can open the
 * pages, and the cookies that a hostile app would plant. Everything here only
 * reads, on the operator's ambient credentials, but `parameterStoreLateness`,
 * which writes and deletes one parameter of its own.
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
import {
  DeleteParameterCommand,
  GetParameterCommand,
  PutParameterCommand,
  SSMClient,
} from "@aws-sdk/client-ssm";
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

/**
 * `Cookie` headers with one cookie in several spellings of the readers' table
 * (`packages/app-client/__tests__/cookie-cases.ts`), as the bytes on the wire:
 * UTF-8, one Latin-1 character for each byte.
 */
export function plantedHeaders(name: string, value: string): Record<string, string> {
  const forms = {
    exact: `${name}=${value}`,
    "after U+2000": `\u2000${name}=${value}`,
    "after U+00A0": `\u00a0${name}=${value}`,
    "in quotes": `a="1; ${name}=${value}; b="`,
  };
  return Object.fromEntries(
    Object.entries(forms).map(([form, h]) => [form, Buffer.from(h, "utf8").toString("latin1")]),
  );
}

/** The status and the target of one GET, without following a redirect. */
export type Look = (url: string) => Promise<{ status: number; location: string | null }>;

/** How long a look waits before it looks up a name again that this computer did not find. */
const LOOKUP_AGAIN_MS = 1_000;

export const look: Look = async (url) => {
  const ask = () =>
    fetch(url, {
      redirect: "manual",
      headers: { connection: "close" },
      signal: AbortSignal.timeout(10_000),
    });
  const causeOf = (err: Error) => err.cause as { code?: string; message?: string } | undefined;
  const res = await ask()
    .catch(async (err: Error) => {
      // One failed lookup of this computer says nothing about a record. A
      // deleted record stays away for longer than the wait.
      if (causeOf(err)?.code !== "ENOTFOUND") throw err;
      // A passed run still shows how often it happened.
      const { host } = new URL(url);
      console.log(
        `[custom-domain] ${new Date().toISOString()} ${host} was not found; asking again`,
      );
      await wait(LOOKUP_AGAIN_MS);
      return ask();
    })
    .catch((err: Error) => {
      // Node's own message is "fetch failed" for a missing name and a dead host alike.
      const why = causeOf(err)?.code ?? causeOf(err)?.message ?? err.message;
      throw new Error(`${new URL(url).host} did not answer: ${why}`, { cause: err });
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

/** What a member met at a page during a watch. */
export interface Seen {
  /** Each look that found no page, with its time. */
  failures: string[];
  /** Each look that reached no gateway, which says nothing about the address. */
  lost: string[];
  /** The hosts that showed the page, in their order. */
  hosts: string[];
}

/**
 * Open the connections page from three loops until `stop()`. The loops go on
 * for `lingerMs` after it, because a copy of the broker may hold an earlier
 * value of the parameter for a minute.
 */
export function watchConnectionsPage(
  gatewayUrl: string,
  options: WatchOptions = {},
): { stop: () => Promise<Seen> } {
  return watchPage((open) => connectionsPageHost(gatewayUrl, open), options);
}

/** Repeat `visit`, which returns the host that showed a page, until `stop()`. */
export function watchPage(
  visit: (open: Look) => Promise<string>,
  { open = look, loops = 3, everyMs = 250, lingerMs = 90_000 }: WatchOptions = {},
): { stop: () => Promise<Seen> } {
  const seen: Seen = { failures: [], lost: [], hosts: [] };
  let stopped = false;
  const loop = async () => {
    while (!stopped) {
      const at = new Date().toISOString();
      let reached = false;
      try {
        const host = await visit(async (url) => {
          const answer = await open(url);
          reached = true;
          return answer;
        });
        if (seen.hosts.at(-1) !== host) seen.hosts.push(host);
      } catch (err) {
        (reached ? seen.failures : seen.lost).push(`${at} ${String(err)}`);
      }
      await wait(everyMs);
    }
  };
  const running = Promise.all(Array.from({ length: loops }, loop));
  return {
    stop: async () => {
      await wait(lingerMs);
      stopped = true;
      await running;
      return seen;
    },
  };
}

export interface WatchOptions {
  open?: Look;
  loops?: number;
  everyMs?: number;
  lingerMs?: number;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Write once, and read from three loops until no earlier value came back for
 * `quietMs`. Returns how long after the write's answer the last read began
 * that still got an earlier value, or 0 when every read got the new one.
 */
export async function lateness<T>(
  write: () => Promise<unknown>,
  expected: T,
  read: () => Promise<T>,
  { quietMs = 1_000, everyMs = 100, limitMs = 60_000 } = {},
): Promise<number> {
  await write();
  const written = Date.now();
  let last = 0;
  const loop = async () => {
    for (;;) {
      const since = Date.now() - written;
      if (since > last + quietMs || since > limitMs) return;
      if ((await read()) !== expected) last = Math.max(last, since, 1);
      await wait(everyMs);
    }
  };
  await Promise.all([loop(), loop(), loop()]);
  return last;
}

/**
 * How late Parameter Store answers after a first write, an overwrite and a
 * delete, in milliseconds: the longest of `rounds` tries each, on a parameter
 * of its own. The loops pause, because AWS limits an account's reads.
 */
export async function parameterStoreLateness(
  name: string,
  region: string,
  rounds: number,
): Promise<{ firstWrite: number; overwrite: number; delete: number }> {
  const ssm = new SSMClient({ region });
  const put = (Value: string) => () =>
    ssm.send(new PutParameterCommand({ Name: name, Type: "String", Value, Overwrite: true }));
  const remove = () => ssm.send(new DeleteParameterCommand({ Name: name }));
  const read = async () => {
    try {
      return (await ssm.send(new GetParameterCommand({ Name: name }))).Parameter?.Value ?? null;
    } catch (err) {
      if ((err as { name?: string }).name === "ParameterNotFound") return null;
      throw err;
    }
  };
  const longest = { firstWrite: 0, overwrite: 0, delete: 0 };
  try {
    for (let i = 0; i < rounds; i++) {
      const values = [`${i} first`, `${i} second`] as const;
      const late = {
        firstWrite: await lateness(put(values[0]), values[0], read),
        overwrite: await lateness(put(values[1]), values[1], read),
        delete: await lateness(remove, null, read),
      };
      for (const kind of Object.keys(longest) as (keyof typeof longest)[]) {
        longest[kind] = Math.max(longest[kind], late[kind]);
      }
    }
  } finally {
    await remove().catch(() => {});
  }
  return longest;
}
