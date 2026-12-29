/**
 * The cloud's custom domain: setting it, and checking on it between installs.
 *
 * The domain is the operator's choice in `~/.starkeep/config.json`, and the
 * cloud data server install acts on it: the install attaches the domain, or,
 * when the domain's DNS lives outside the AWS account, requests a certificate
 * and reports the record to add (`customDomainStatus`). See
 * `packages/admin-installer/src/custom-domain.ts`.
 *
 * - PUT  — `{ domain: string | null }` sets or clears the domain. The next
 *          install acts on it.
 * - POST /check — no body; the signed-in admin's session. Reads whether ACM
 *          has issued an external-DNS domain's certificate, as admin-app, and
 *          whether the domain and its wildcard name resolve to the
 *          distribution yet (`checkCustomDomain`).
 * - POST /zone — `{ domain }`. Checks the domain as PUT does, then
 *          finds the Route53 zone in this account the install would write to,
 *          as admin-app, so "Set up" can show the records before it saves.
 *          Refuses a record in that zone the cloud did not create.
 *
 * `starkeep cloud domain` calls the same functions, so the terminal and the
 * section answer alike.
 */

import {
  checkCustomDomain,
  customDomainSetRefusal,
  findHostedZone,
  setUpBlockers,
  setUpBlockersRefusal,
  validateCustomDomain,
  type CustomDomainCheck,
  type CustomDomainConfigFields,
} from "@starkeep/admin-installer/custom-domain";
import { regionFromUserPoolId } from "../lib/cloud-config";
import { readStarkeepConfig } from "@starkeep/operator/config";
import { crossSiteRefusal, fromOwnPage } from "../lib/same-origin";
import { requireAdmin } from "../lib/admin-auth";
import * as config from "./config";

export type { CustomDomainCheck };

export async function PUT(req: Request): Promise<Response> {
  if (!fromOwnPage(req)) return crossSiteRefusal();
  let body: { domain?: unknown };
  try {
    body = (await req.json()) as { domain?: unknown };
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }
  let domain: string | null = null;
  if (typeof body.domain === "string" && body.domain.trim() !== "") {
    try {
      domain = validateCustomDomain(body.domain);
    } catch (err) {
      return Response.json(
        { error: err instanceof Error ? err.message : String(err) },
        { status: 400 },
      );
    }
    const refusal = setRefusal(domain);
    if (refusal) return Response.json({ error: refusal }, { status: 400 });
  }
  // The config route's PATCH deletes a field given null. It checks the origin
  // again, so the request carries this one's Origin and Host.
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return config.PATCH(
    new Request(req.url, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ customDomain: domain }),
    }),
  );
}

type DomainConfig = CustomDomainConfigFields & {
  stackPrefix?: string;
  userPoolId?: string;
  cloudfrontDomain?: string;
  apiGatewayUrl?: string;
  deviceUserPoolClientId?: string;
};

/**
 * Why `domain` cannot be set now, or null. `starkeep cloud domain set` asks
 * the same function, so both refuse alike.
 */
function setRefusal(domain: string): string | null {
  const config = readStarkeepConfig() as DomainConfig;
  const region = config.userPoolId ? regionFromUserPoolId(config.userPoolId) : undefined;
  return customDomainSetRefusal(config, domain, region);
}

/** The request's JSON body, or null when it is missing or malformed. */
async function jsonBody<T>(req: Request): Promise<T | null> {
  try {
    const body = (await req.json()) as unknown;
    return body && typeof body === "object" ? (body as T) : null;
  } catch {
    return null;
  }
}

const INVALID_BODY = () => Response.json({ error: "Invalid JSON body" }, { status: 400 });

export interface CustomDomainZone {
  /** The domain in the form PUT saves. */
  domain: string;
  /** The account's Route53 zone the install writes the domain's records to, or null. */
  zone: string | null;
}

export async function ZONE(req: Request): Promise<Response> {
  if (!fromOwnPage(req)) return crossSiteRefusal();
  const body = await jsonBody<{ domain?: unknown }>(req);
  if (!body) return INVALID_BODY();
  const { domain: raw } = body;
  const admin = await requireAdmin();
  if (admin instanceof Response) return admin;
  let domain: string;
  try {
    domain = validateCustomDomain(typeof raw === "string" ? raw : "");
  } catch (err) {
    return Response.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
  const refusal = setRefusal(domain);
  if (refusal) return Response.json({ error: refusal }, { status: 400 });
  try {
    const zone = await findHostedZone(domain, admin.credentials);
    if (zone) {
      // A record the cloud did not create stops the setup before anything is
      // saved (CLOUD-SETUP-186). A role from before the read grant skips the
      // check, and the install's preflight still refuses the record.
      const blockers = await setUpBlockers({
        domain,
        hostedZoneId: zone.id,
        cloudfrontDomain: (readStarkeepConfig() as DomainConfig).cloudfrontDomain,
        creds: admin.credentials,
      });
      if (blockers && blockers.length > 0) {
        return Response.json({ error: setUpBlockersRefusal(domain, blockers) }, { status: 400 });
      }
    }
    return Response.json({ domain, zone: zone?.name ?? null } satisfies CustomDomainZone);
  } catch (err) {
    return Response.json(
      {
        error: `Could not read the account's DNS zones: ${err instanceof Error ? err.message : err}`,
      },
      { status: 502 },
    );
  }
}

export async function CHECK(req: Request): Promise<Response> {
  if (!fromOwnPage(req)) return crossSiteRefusal();
  const admin = await requireAdmin();
  if (admin instanceof Response) return admin;
  const config = readStarkeepConfig() as DomainConfig;
  const status = config.customDomainStatus;
  if (!status) {
    return Response.json(
      { error: "No install has acted on a custom domain yet." },
      { status: 400 },
    );
  }
  try {
    return Response.json(await checkCustomDomain(status, admin.credentials, config));
  } catch (err) {
    return Response.json(
      { error: `Could not read the certificate: ${err instanceof Error ? err.message : err}` },
      { status: 502 },
    );
  }
}
