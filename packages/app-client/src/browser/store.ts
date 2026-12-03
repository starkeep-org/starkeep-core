/**
 * The offline copy's IndexedDB store (STA-95): the member's browser key
 * (`key.ts`) and the count of sign-outs that deleted the copy. The page reads
 * the count, so this module imports nothing, and the page's bundle stays
 * small.
 */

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
