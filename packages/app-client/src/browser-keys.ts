/**
 * Browser keys (STA-95): the key a browser's offline copy of your app signs
 * its sync exchanges with.
 *
 * The browser makes a non-extractable ECDSA P-256 key and sends the public
 * half to your app's server, which forwards it here under your app's
 * signature and the signed-in member's token. The platform binds the key to
 * that member and your app. The session routes do this for you at
 * `POST /api/session/browser-key`; call {@link registerBrowserKey} only from
 * a server route of your own.
 *
 * A browser key works only beside the member's live session cookie, so
 * signing out stops it at once. A key no exchange used for 30 days stops
 * working, and the browser registers a new one.
 */
import type { AppAccess } from "@starkeep/protocol-primitives";
import { loadAppCredentials, type AppCredentials } from "./credentials";
import { signedFetch, USER_TOKEN_HEADER } from "./sign";

/** MUST match BROWSER_KEYS_ROUTE in protocol-primitives' device-session/browser-key.ts. */
const BROWSER_KEYS_ROUTE = "/browser/keys";

/** How a registration ended. */
export type BrowserKeyResult =
  | { ok: true; keyId: string }
  | { ok: false; status: number; error: string };

/**
 * Register `publicKey`, a base64 SubjectPublicKeyInfo as WebCrypto's
 * `exportKey("spki", …)` produces, for the member behind `userToken`.
 */
export async function registerBrowserKey(
  appId: string,
  args: { userToken: string; publicKey: string; creds?: AppCredentials },
): Promise<BrowserKeyResult> {
  const creds = args.creds ?? (await loadAppCredentials(appId));
  if (!creds) return { ok: false, status: 503, error: `${appId} is not installed on this surface` };
  const res = await signedFetch(creds, BROWSER_KEYS_ROUTE, {
    method: "POST",
    headers: { [USER_TOKEN_HEADER]: args.userToken, "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey: args.publicKey }),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (res.ok && typeof body?.keyId === "string") return { ok: true, keyId: body.keyId };
  return {
    ok: false,
    status: res.ok ? 502 : res.status,
    error: typeof body?.error === "string" ? body.error : `The platform answered ${res.status}`,
  };
}

/** MUST match APP_ACCESS_ROUTE in protocol-primitives' access/grants.ts. */
const APP_ACCESS_ROUTE = "/data/access";

/**
 * The app's installed grants and label keys, as the platform enforces them,
 * read under the app's signature and the member's token. Null when the
 * platform does not answer them, or answers all access, which only Drive has.
 */
export async function readAppAccess(
  appId: string,
  args: { userToken: string; creds?: AppCredentials },
): Promise<AppAccess | null> {
  const creds = args.creds ?? (await loadAppCredentials(appId));
  if (!creds) return null;
  try {
    const res = await signedFetch(creds, APP_ACCESS_ROUTE, {
      method: "GET",
      headers: { [USER_TOKEN_HEADER]: args.userToken },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as Partial<Record<keyof AppAccess | "allAccess", unknown>>;
    if (body?.allAccess !== false) return null;
    if (!Array.isArray(body.grants) || !Array.isArray(body.labelKeys)) return null;
    // The browser's copy checks each row's shape (`parseAppAccess`).
    return { grants: body.grants, labelKeys: body.labelKeys } as AppAccess;
  } catch {
    return null;
  }
}
