/**
 * The offline copy's IndexedDB store (STA-95): the member's browser key
 * (`key.ts`), the count of sign-outs that deleted the copy, and the member
 * whose copy a page opens when the session probe cannot reach the network.
 * The page reads the count and the member, so this module imports nothing,
 * and the page's bundle stays small.
 */

import type { OfflineManifest } from "./manifest.js";

const DB_NAME = "starkeep-offline";
const STORE = "browser-keys";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function withStore<T>(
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

/** The member's entry for the app. */
export const slot = (appId: string, userId: string) => `${appId}:${userId}`;

const wipesSlot = (appId: string, userId: string) => `wipes:${slot(appId, userId)}`;

/**
 * Where a copy syncs: `origin` takes the signed exchanges, and `sessionBase`
 * serves the key routes with the page's cookies. The client sets the page's
 * origin and the app's session routes; a later upstream, such as a computer's
 * data server, needs no change to the copy (F13b).
 */
export interface SyncUpstream {
  origin: string;
  sessionBase: string;
}

/**
 * The member whose copy a page opens when the session probe cannot reach the
 * network: the last member the probe named for the app in this browser, with
 * what a page needs to open that member's copy.
 */
export interface RememberedMember {
  userId: string;
  /** The manifest's subset the copy reads: the app's id, name, tables and offline flag. */
  manifest: OfflineManifest;
  basePath: string;
  proxyPath: string;
  /** The worker module's absolute URL. */
  workerUrl: string;
  upstream: SyncUpstream;
}

const memberSlot = (appId: string) => `member:${appId}`;

/** Remember the member the session probe named, in place of any earlier one. */
export async function rememberMember(appId: string, member: RememberedMember): Promise<void> {
  await withStore("readwrite", (s) => s.put(member, memberSlot(appId)));
}

/** The member this browser remembers for the app, or null. */
export async function rememberedMember(appId: string): Promise<RememberedMember | null> {
  const value = await withStore<unknown>("readonly", (s) => s.get(memberSlot(appId)));
  const m = value as Partial<RememberedMember> | undefined;
  return m && typeof m.userId === "string" && m.upstream ? (m as RememberedMember) : null;
}

/**
 * Count a sign-out that deleted the member's copy, so a tab opened before it
 * never reopens the copy, and forget the member when the browser remembers
 * that member for the app. IndexedDB, not a message, carries the count,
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
      // Another member's sign-out leaves the remembered member in place.
      const remembered = store.get(memberSlot(appId));
      remembered.onsuccess = () => {
        if ((remembered.result as { userId?: unknown } | undefined)?.userId === userId) {
          store.delete(memberSlot(appId));
        }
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
