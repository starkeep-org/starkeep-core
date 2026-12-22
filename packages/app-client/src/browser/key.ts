/**
 * The browser key an offline copy signs its sync exchanges with (STA-95).
 *
 * A non-extractable ECDSA P-256 key, kept in IndexedDB under the app and the
 * member. The worker registers the public half in the copy's first round
 * with the network, through the app's
 * `POST <basePath>/api/session/browser-key`, which forwards it to the data
 * server under the app's signature and the member's token. Every exchange then
 * carries the key's id, a timestamp and a signature over
 * `mobileSignedMessage(channel, "POST", "/sync/exchange", ts, body)`, in the
 * IEEE P1363 form WebCrypto produces. The data server admits the exchange only
 * beside the member's live session cookie.
 */
import {
  BROWSER_KEY_ID_HEADER,
  MOBILE_KEY_SIG_HEADER,
  MOBILE_TS_HEADER,
  SYNC_CHANNEL_HEADER,
  mobileSignedMessage,
  type CloudClock,
} from "@starkeep/protocol-primitives";
import { slot, withStore } from "./store.js";

/** A key as IndexedDB keeps it. */
export interface StoredBrowserKey {
  privateKey: CryptoKey;
  publicKey: string;
  /** The data server's id for the key, once registered. */
  keyId: string | null;
}

function base64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const b of view) binary += String.fromCharCode(b);
  return btoa(binary);
}

/** The member's key for the app, made and stored on first use. */
export async function loadOrCreateKey(appId: string, userId: string): Promise<StoredBrowserKey> {
  const found = await withStore<StoredBrowserKey | undefined>("readonly", (s) =>
    s.get(slot(appId, userId)),
  );
  if (found) return found;
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, [
    "sign",
    "verify",
  ]);
  const spki = await crypto.subtle.exportKey("spki", pair.publicKey);
  const key: StoredBrowserKey = {
    privateKey: pair.privateKey,
    publicKey: base64(spki),
    keyId: null,
  };
  await withStore("readwrite", (s) => s.put(key, slot(appId, userId)));
  return key;
}

/** Remember the data server's id for the key. */
export async function saveKeyId(
  appId: string,
  userId: string,
  key: StoredBrowserKey,
  keyId: string | null,
): Promise<void> {
  key.keyId = keyId;
  await withStore("readwrite", (s) => s.put(key, slot(appId, userId)));
}

/** Forget the member's key for the app, as sign-out does. */
export async function deleteKey(appId: string, userId: string): Promise<void> {
  await withStore("readwrite", (s) => s.delete(slot(appId, userId)));
}

/** What a key registration ended with. */
export type Registration =
  | { status: "registered"; keyId: string }
  /** The app's server answered 401 or 403: the member's session ended. */
  | { status: "signed-out" }
  /**
   * No answer from the app's server: a network error, none within the time
   * limit, or a server error, as a gateway answers when the server behind it
   * does not. The next round tries again.
   */
  | { status: "offline" };

/**
 * How long a registration waits for the app's server. The cloud's gateway
 * ends a request after 30 seconds, so a request still open then crossed a
 * network that dropped it. Without a limit, a hung registration holds the
 * round, and a sign-out waits on it.
 */
export const REGISTER_TIMEOUT_MS = 30_000;

/**
 * Register the key through the app's session route. Throws for any other
 * failure, such as a server error, naming the status.
 */
export async function registerKey(
  sessionBase: string,
  key: StoredBrowserKey,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = REGISTER_TIMEOUT_MS,
): Promise<Registration> {
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let body: { keyId?: unknown; error?: unknown } | null;
  try {
    res = await fetchImpl(`${sessionBase}/browser-key`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: key.publicKey }),
      signal,
    });
    if (res.status === 401 || res.status === 403) return { status: "signed-out" };
    if (res.status >= 500) return { status: "offline" };
    body = (await res.json().catch(() => null)) as typeof body;
  } catch (err) {
    // Each engine rejects a fetch its signal ended with its own error.
    if (signal.aborted || err instanceof TypeError) return { status: "offline" };
    throw err;
  }
  if (!res.ok || typeof body?.keyId !== "string") {
    throw new Error(
      `browser key registration failed: ${res.status} ${typeof body?.error === "string" ? body.error : ""}`.trim(),
    );
  }
  return { status: "registered", keyId: body.keyId };
}

/** One route the copy signs requests for, and what it signs them with. */
export interface BrowserKeySigning {
  key: StoredBrowserKey;
  appId: string;
  /** The app's own id, or Drive's. */
  channel: string;
  /** The route below `/apps/<appId>`, such as `/sync/exchange`. */
  path: string;
}

/**
 * The headers that sign one POST on a channel at `signedAtMs`. Drive's
 * channel also gets a header that names it.
 */
export async function signingHeaders(
  { key, appId, channel, path }: BrowserKeySigning,
  body: string,
  signedAtMs: number,
): Promise<Record<string, string>> {
  if (!key.keyId) throw new Error("the browser key is not registered");
  const message = mobileSignedMessage(
    channel,
    "POST",
    path,
    signedAtMs,
    new TextEncoder().encode(body),
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    key.privateKey,
    message as Uint8Array<ArrayBuffer>,
  );
  return {
    [BROWSER_KEY_ID_HEADER]: key.keyId,
    [MOBILE_TS_HEADER]: String(signedAtMs),
    [MOBILE_KEY_SIG_HEADER]: base64(signature),
    ...(channel !== appId ? { [SYNC_CHANNEL_HEADER]: channel } : {}),
  };
}

/**
 * Wrap `fetch` so every POST to the route carries the browser key's signature.
 *
 * The copy's `clock` gives the signed time. When the browser's clock is wrong,
 * the cloud refuses the first request, and the wrapper sends it once more with
 * the cloud's time (see `createCloudClock`). The routes share one clock, so
 * one refusal corrects them all.
 */
export function withBrowserKeySignature(
  fetchImpl: typeof globalThis.fetch,
  signing: BrowserKeySigning,
  clock: CloudClock,
): typeof globalThis.fetch {
  return async (input, init) => {
    const body = init?.body;
    if (input instanceof Request || typeof body !== "string") {
      throw new Error("the browser key signs a URL and a string body only");
    }
    const url = String(input);
    return clock.send(url, async (signedAtMs) => {
      const headers = new Headers(init?.headers);
      const signed = await signingHeaders(signing, body, signedAtMs);
      for (const [name, value] of Object.entries(signed)) headers.set(name, value);
      return fetchImpl(url, { ...init, headers });
    });
  };
}
