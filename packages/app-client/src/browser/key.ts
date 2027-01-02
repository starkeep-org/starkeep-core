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
} from "@starkeep/protocol-primitives";
import { SESSION_UNKNOWN } from "../session-unknown.js";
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
  /**
   * The app's server answered 401 or 403, because the member's session ended,
   * or 409, because the browser's session or the key belongs to another member.
   */
  | { status: "signed-out" }
  /**
   * No answer from the app's server: a network error, none within the time
   * limit, or a server error without the code of the app's server, as a gateway
   * answers when the server behind it does not. The next round tries again.
   */
  | { status: "offline" }
  /** The app's server answered that nobody can check the session now. */
  | { status: "failed" };

/**
 * How long a registration waits for the app's server. The cloud's gateway
 * ends a request after 30 seconds, so a request still open then crossed a
 * network that dropped it. Without a limit, a hung registration holds the
 * round, and a sign-out waits on it.
 */
export const REGISTER_TIMEOUT_MS = 30_000;

/**
 * Register the key of `userId`'s copy through the app's session route. A copy
 * works with the session of its own person alone, so the request names the
 * person, and the app's server refuses it for another session. Throws for any
 * other failure, such as an answer without a key id, naming the status.
 */
export async function registerKey(
  sessionBase: string,
  userId: string,
  key: StoredBrowserKey,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = REGISTER_TIMEOUT_MS,
): Promise<Registration> {
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let body: { keyId?: unknown; error?: unknown; code?: unknown } | null;
  try {
    res = await fetchImpl(`${sessionBase}/browser-key`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ publicKey: key.publicKey, userId }),
      signal,
    });
    if ([401, 403, 409].includes(res.status)) return { status: "signed-out" };
    body = (await res.json().catch(() => null)) as typeof body;
    if (res.status >= 500) {
      return { status: body?.code === SESSION_UNKNOWN ? "failed" : "offline" };
    }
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

/**
 * The headers that sign one exchange on `channel`: the app's own id, or
 * Drive's, which also names the channel.
 */
export async function exchangeHeaders(args: {
  key: StoredBrowserKey;
  channel: string;
  appId: string;
  path: string;
  body: string;
  now?: () => number;
}): Promise<Record<string, string>> {
  if (!args.key.keyId) throw new Error("the browser key is not registered");
  const ts = (args.now ?? Date.now)();
  const message = mobileSignedMessage(
    args.channel,
    "POST",
    args.path,
    ts,
    new TextEncoder().encode(args.body),
  );
  const signature = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    args.key.privateKey,
    message as Uint8Array<ArrayBuffer>,
  );
  return {
    [BROWSER_KEY_ID_HEADER]: args.key.keyId,
    [MOBILE_TS_HEADER]: String(ts),
    [MOBILE_KEY_SIG_HEADER]: base64(signature),
    ...(args.channel !== args.appId ? { [SYNC_CHANNEL_HEADER]: args.channel } : {}),
  };
}
