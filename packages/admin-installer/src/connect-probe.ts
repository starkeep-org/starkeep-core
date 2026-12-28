/**
 * The question "does this name lead to this cloud's gateway?", which the
 * installer's phase (`connect-address.ts`) and the operator's check of the
 * custom domain (`custom-domain.ts`) both ask (STA-300).
 */
import { request as httpsRequest } from "node:https";
import { CONNECT_JWKS_ROUTE } from "@starkeep/protocol-primitives";

/** One answer of an address, without following a redirect. */
export interface ProbeAnswer {
  status: number;
  body: string;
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
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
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

/** The public keys of a key document, in one comparable form, or null. */
function keysOf(body: string): string | null {
  try {
    const { keys } = JSON.parse(body) as { keys?: unknown };
    return Array.isArray(keys) && keys.length > 0 ? JSON.stringify(keys) : null;
  } catch {
    return null;
  }
}
