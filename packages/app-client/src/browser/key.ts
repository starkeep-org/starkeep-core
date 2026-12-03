/**
 * The browser key an offline copy signs its sync exchanges with (STA-95).
 *
 * A non-extractable ECDSA P-256 key, kept in IndexedDB under the app and the
 * member. The page registers the public half once, through the app's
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

const DB_NAME = "starkeep-offline";
const STORE = "browser-keys";

/** A key as IndexedDB keeps it. */
export interface StoredBrowserKey {
  privateKey: CryptoKey;
  publicKey: string;
  /** The data server's id for the key, once registered. */
  keyId: string | null;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore<T>(
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

const slot = (appId: string, userId: string) => `${appId}:${userId}`;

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

const wipesSlot = (appId: string, userId: string) => `wipes:${slot(appId, userId)}`;

/**
 * Count a sign-out that deleted the member's copy, so a tab opened before it
 * never reopens the copy. IndexedDB, not a message, carries the count,
 * because a waiting tab may take the Web Lock before a `BroadcastChannel`
 * message reaches it, and its transactions order the count against every
 * tab's read.
 */
export async function markWiped(appId: string, userId: string): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      const store = tx.objectStore(STORE);
      const read = store.get(wipesSlot(appId, userId));
      read.onsuccess = () => {
        const count = typeof read.result === "number" ? read.result : 0;
        store.put(count + 1, wipesSlot(appId, userId));
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

/** How many sign-outs have deleted the member's copy in this browser. */
export async function wipeCount(appId: string, userId: string): Promise<number> {
  const count = await withStore<unknown>("readonly", (s) => s.get(wipesSlot(appId, userId)));
  return typeof count === "number" ? count : 0;
}

/**
 * Register the key through the app's session route. Answers the key's id, or
 * null when the member is signed out.
 */
export async function registerKey(
  sessionBase: string,
  key: StoredBrowserKey,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const res = await fetchImpl(`${sessionBase}/browser-key`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ publicKey: key.publicKey }),
  });
  if (res.status === 401 || res.status === 403) return null;
  const body = (await res.json().catch(() => null)) as { keyId?: unknown; error?: unknown } | null;
  if (!res.ok || typeof body?.keyId !== "string") {
    throw new Error(
      `browser key registration failed: ${res.status} ${typeof body?.error === "string" ? body.error : ""}`.trim(),
    );
  }
  return body.keyId;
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
