/**
 * The questions "does this name lead to this cloud's gateway?" and "does this
 * name show this cloud's sign-in page?" (STA-300). The installer's phase asks
 * both (`connect-address.ts`, `sign-in-address.ts`), and the operator's check
 * of the custom domain (`custom-domain.ts`) and the admin's sign-in one each.
 */
import { request as httpsRequest } from "node:https";
import { CONNECT_JWKS_ROUTE } from "@starkeep/protocol-primitives";

/** One answer of an address, without following a redirect. */
export interface ProbeAnswer {
  status: number;
  body: string;
  /** Where a redirect leads. */
  location?: string;
}

/** GET `path` from `host`, over a connection to `connectTo` when it is given. */
export type Probe = (host: string, path: string, connectTo?: string) => Promise<ProbeAnswer>;

const PROBE_TIMEOUT_MS = 10_000;

/** One HTTPS GET. A browser under this name sends the same name in TLS and in Host. */
export const probeHttps: Probe = (host, path, connectTo = host) =>
  new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        host: connectTo,
        servername: host,
        path,
        headers: { host },
        agent: false,
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body, location: res.headers.location }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });

/**
 * Whether `host` leads straight to the gateway. The broker refuses this path
 * through CloudFront, so the same keys prove both this cloud and the direct way.
 */
export async function leadsToGateway(
  host: string,
  gatewayHost: string,
  probe: Probe = probeHttps,
): Promise<boolean> {
  const [here, there] = await Promise.all(
    [host, gatewayHost].map((h) =>
      probe(h, CONNECT_JWKS_ROUTE).then(
        (answer) => (answer.status === 200 ? keysOf(answer.body) : null),
        () => null,
      ),
    ),
  );
  return here !== null && here === there;
}

/**
 * Whether `host` shows this cloud's sign-in page. AWS sends a sign-in for one
 * of the pool's clients on to its own `/login`, and one for an unknown client
 * to an error page. CloudFront's wildcard name answers neither way.
 */
export async function showsSignInPage(
  host: string,
  client: { id: string; returnTo: string },
  probe: Probe = probeHttps,
): Promise<boolean> {
  const query = new URLSearchParams({
    response_type: "code",
    client_id: client.id,
    redirect_uri: client.returnTo,
    scope: "openid email",
  });
  try {
    const { status, location } = await probe(host, `/oauth2/authorize?${query}`);
    if (status < 300 || status > 399 || !location) return false;
    const to = new URL(location, `https://${host}`);
    return to.protocol === "https:" && to.host === host && to.pathname === "/login";
  } catch {
    return false;
  }
}

/** The public keys of a key document, in one comparable form, or null. */
function keysOf(body: string): string | null {
  try {
    const { keys } = JSON.parse(body) as { keys?: unknown };
    return Array.isArray(keys) && keys.length > 0 ? JSON.stringify(keys) : null;
  } catch {
    return null;
  }
}
