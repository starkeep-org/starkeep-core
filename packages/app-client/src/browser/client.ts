/**
 * `openOfflineData`: an app page's data client, online or offline (STA-95).
 *
 * The client answers the data proxy's row routes from the member's offline
 * copy and sends every other route to the data proxy, so an app keeps one
 * code path whether the network is up or not.
 *
 * ## Tabs
 *
 * Each tab asks for the Web Lock `starkeep-offline:<appId>:<userId>`. The tab
 * that holds it starts the dedicated worker, which holds the replica. Other
 * tabs send their calls to the leader on a `BroadcastChannel` of the same
 * name. When the leader closes, the browser hands the lock to the next tab,
 * which starts its own worker. Web Locks decide leadership, because each
 * engine reports a second opener of the file system with a different error.
 *
 * ## Rounds
 *
 * The leader runs a round on open, when the network comes back, two seconds
 * after a write, and every 60 seconds while a tab is visible.
 *
 * ## Fallback
 *
 * A browser that refuses the file system, as some private windows do, or a
 * member who is not signed in, leaves the client `online-only`: every call
 * goes to the data proxy.
 */
import type { AppSyncableDeclaration } from "@starkeep/storage-sqlite";
import type { OfflineAnswer, OfflineRequest } from "./handler.js";
import type { OfflineAccess } from "./node.js";
import type { SyncOutcome, WorkerCommand, WorkerEvent } from "./worker.js";

export type OfflineStatus =
  /** The copy is open and syncing. */
  | "offline-ready"
  /** Every call goes to the data proxy: no copy on this browser. */
  | "online-only"
  /** The member's session ended; the copy stops syncing until a sign-in. */
  | "signed-out";

export interface OpenOfflineDataOptions {
  appId: string;
  /** The app's mount, such as `/apps/dice`. */
  basePath: string;
  /** The data proxy's mount under the app, such as `api/local-data`. */
  proxyPath: string;
  /** The app's tables, as its manifest's `appSpecificSyncable` declares them. */
  declaration: AppSyncableDeclaration;
  /**
   * The app's shared-record access, as its manifest's `infraRequirements`
   * declares `fileAccess` and `labelKeys`. Given, the copy answers the
   * shared-record routes; omitted, they go to the data proxy.
   */
  access?: OfflineAccess;
  /** The worker module, as `new URL("@starkeep/app-client/browser/worker", import.meta.url)`. */
  workerUrl: URL | string;
  /** Test seam: keep the copy in memory instead of the file system. */
  memory?: boolean;
  fetch?: typeof globalThis.fetch;
}

export interface OfflineData {
  /** A `fetch` for paths under the data proxy's mount, such as `app-data/db/scores`. */
  fetch(path: string, init?: RequestInit): Promise<Response>;
  readonly status: OfflineStatus;
  /** Writes made here that have not reached the cloud yet. */
  pendingChanges(): number;
  /** Whether the browser agreed to keep the copy under storage pressure. */
  readonly persisted: boolean;
  /** Run a round now. */
  sync(): Promise<SyncOutcome | "not-leader">;
  /**
   * Send waiting changes, then delete this member's copy and key. With
   * changes the cloud never received, as without a network, nothing is
   * deleted unless `discardPending` is set, and the answer names the count
   * (ACCESS-243).
   */
  signOut(options?: { discardPending?: boolean }): Promise<{ wiped: boolean; pending: number }>;
  close(): void;
  /** Called when the status or the pending count changes. */
  onChange(listener: () => void): () => void;
}

const ROUND_EVERY_MS = 60_000;
const ROUND_AFTER_WRITE_MS = 2_000;
const RELAY_TIMEOUT_MS = 5_000;

type Relay =
  | { kind: "request"; id: string; request: OfflineRequest }
  | { kind: "answer"; id: string; answer: OfflineAnswer | null }
  | { kind: "pending"; pending: number }
  | { kind: "wrote" }
  | { kind: "visible" }
  | { kind: "sign-out"; id: string; discardPending: boolean }
  | { kind: "signed-out"; id: string; wiped: boolean; pending: number };

function toResponse(answer: OfflineAnswer): Response {
  return new Response(JSON.stringify(answer.body), {
    status: answer.status,
    headers: { "content-type": "application/json" },
  });
}

async function toOfflineRequest(path: string, init: RequestInit = {}): Promise<OfflineRequest> {
  const url = new URL(path.replace(/^\/+/, ""), "https://offline.invalid/");
  const body =
    init.body === undefined || init.body === null
      ? ""
      : typeof init.body === "string"
        ? init.body
        : await new Response(init.body).text();
  return {
    method: (init.method ?? "GET").toUpperCase(),
    path: url.pathname.slice(1),
    search: url.search.replace(/^\?/, ""),
    body,
  };
}

/** The member signed in to the app, or null. */
async function signedInUser(basePath: string, fetchImpl: typeof fetch): Promise<string | null> {
  try {
    const res = await fetchImpl(`${basePath}/api/session`, { credentials: "same-origin" });
    const body = (await res.json()) as { signedIn?: boolean; userId?: unknown };
    return body.signedIn && typeof body.userId === "string" ? body.userId : null;
  } catch {
    return null;
  }
}

export async function openOfflineData(options: OpenOfflineDataOptions): Promise<OfflineData> {
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const proxyBase = `${options.basePath}/${options.proxyPath.replace(/^\/+|\/+$/g, "")}`;
  const online = (path: string, init?: RequestInit) =>
    fetchImpl(`${proxyBase}/${path.replace(/^\/+/, "")}`, { credentials: "same-origin", ...init });

  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((l) => l());
  let status: OfflineStatus = "online-only";
  let pending = 0;
  let persisted = false;

  const onlineOnly: OfflineData = {
    fetch: online,
    get status() {
      return status;
    },
    pendingChanges: () => pending,
    get persisted() {
      return persisted;
    },
    sync: async () => "not-leader",
    signOut: async () => ({ wiped: true, pending: 0 }),
    close: () => {},
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };

  const userId = await signedInUser(options.basePath, fetchImpl);
  if (!userId || typeof navigator === "undefined" || !navigator.locks) return onlineOnly;

  const name = `starkeep-offline:${options.appId}:${userId}`;
  const channel = new BroadcastChannel(name);
  let worker: Worker | null = null;
  let leader = false;
  let closed = false;
  let release: (() => void) | null = null;
  let nextId = 1;
  const waiting = new Map<number, (event: WorkerEvent) => void>();
  const relayed = new Map<string, (answer: OfflineAnswer | null) => void>();
  const signOuts = new Map<string, (result: { wiped: boolean; pending: number }) => void>();
  let lastVisible = Date.now();
  let roundTimer: ReturnType<typeof setTimeout> | null = null;
  let tick: ReturnType<typeof setInterval> | null = null;

  const setStatus = (next: OfflineStatus) => {
    if (next !== status) {
      status = next;
      changed();
    }
  };
  const setPending = (next: number) => {
    if (next !== pending) {
      pending = next;
      changed();
    }
  };

  function ask(cmd: WorkerCommand & { id: number }): Promise<WorkerEvent> {
    return new Promise((resolve) => {
      waiting.set(cmd.id, resolve);
      worker!.postMessage(cmd);
    });
  }

  async function round(): Promise<SyncOutcome | "not-leader"> {
    if (!leader || !worker) return "not-leader";
    const event = await ask({ type: "sync", id: nextId++ });
    const outcome = event.type === "synced" ? event.outcome : "failed";
    if (outcome === "signed-out") setStatus("signed-out");
    return outcome;
  }

  function soon(): void {
    if (roundTimer) clearTimeout(roundTimer);
    roundTimer = setTimeout(() => void round(), ROUND_AFTER_WRITE_MS);
  }

  function visible(): boolean {
    return typeof document === "undefined" || document.visibilityState === "visible";
  }

  async function lead(): Promise<void> {
    worker = new Worker(options.workerUrl, { type: "module" });
    const opened = new Promise<WorkerEvent>((resolve) => {
      worker!.onmessage = (event: MessageEvent<WorkerEvent>) => {
        const data = event.data;
        if (data.type === "opened" || data.type === "failed") resolve(data);
        else if (data.type === "pending") {
          setPending(data.pending);
          channel.postMessage({ kind: "pending", pending: data.pending } satisfies Relay);
        } else if ("id" in data) {
          waiting.get(data.id)?.(data);
          waiting.delete(data.id);
        }
      };
    });
    worker.postMessage({
      type: "open",
      appId: options.appId,
      userId: userId!,
      declaration: options.declaration,
      ...(options.access ? { access: options.access } : {}),
      cloudOrigin: location.origin,
      sessionBase: `${options.basePath}/api/session`,
      ...(options.memory ? { memory: true } : {}),
    } satisfies WorkerCommand);
    const result = await opened;
    if (result.type === "failed") {
      worker.terminate();
      worker = null;
      setStatus(result.error === "signed-out" ? "signed-out" : "online-only");
      return;
    }
    leader = true;
    setStatus("offline-ready");
    void round();
    tick = setInterval(() => {
      if (visible()) lastVisible = Date.now();
      if (Date.now() - lastVisible <= ROUND_EVERY_MS + 5_000) void round();
    }, ROUND_EVERY_MS);
  }

  async function localAnswer(request: OfflineRequest): Promise<OfflineAnswer | null> {
    if (leader && worker) {
      const event = await ask({ type: "request", id: nextId++, request });
      const answer = event.type === "answer" ? event.answer : null;
      if (answer && request.method !== "GET" && answer.status < 300) soon();
      return answer;
    }
    if (status !== "offline-ready") return null;
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        relayed.delete(id);
        resolve(null);
      }, RELAY_TIMEOUT_MS);
      relayed.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      channel.postMessage({ kind: "request", id, request } satisfies Relay);
    });
  }

  channel.onmessage = async (event: MessageEvent<Relay>) => {
    const msg = event.data;
    if (msg.kind === "request" && leader) {
      const answer = await localAnswer(msg.request);
      channel.postMessage({ kind: "answer", id: msg.id, answer } satisfies Relay);
    } else if (msg.kind === "answer") {
      relayed.get(msg.id)?.(msg.answer);
      relayed.delete(msg.id);
    } else if (msg.kind === "pending") {
      setPending(msg.pending);
      // A follower that hears the leader knows the copy is open.
      if (!leader) setStatus("offline-ready");
    } else if (msg.kind === "visible") {
      lastVisible = Date.now();
    } else if (msg.kind === "sign-out" && leader) {
      const result = await wipe(msg.discardPending);
      channel.postMessage({ kind: "signed-out", id: msg.id, ...result } satisfies Relay);
    } else if (msg.kind === "signed-out") {
      signOuts.get(msg.id)?.({ wiped: msg.wiped, pending: msg.pending });
      signOuts.delete(msg.id);
    }
  };

  async function wipe(discardPending: boolean): Promise<{ wiped: boolean; pending: number }> {
    if (!worker) return { wiped: true, pending: 0 };
    const event = await ask({ type: "wipe", id: nextId++, discardPending });
    if (event.type !== "wiped") return { wiped: false, pending };
    if (event.wiped) {
      worker.terminate();
      worker = null;
      leader = false;
      setStatus("online-only");
    }
    return { wiped: event.wiped, pending: event.pending };
  }

  const onOnline = () => void round();
  const onVisibility = () => {
    if (visible()) {
      lastVisible = Date.now();
      channel.postMessage({ kind: "visible" } satisfies Relay);
    }
  };
  if (typeof window !== "undefined") window.addEventListener("online", onOnline);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);

  // The lock's callback runs when this tab becomes the leader, now or after
  // the current leader closes, and holds the lock until close.
  void navigator.locks.request(name, async () => {
    if (closed) return;
    await lead();
    if (!leader) return;
    await new Promise<void>((resolve) => (release = resolve));
  });
  // Asked in the background: Firefox asks the person before it answers, and
  // the copy works either way.
  void Promise.resolve()
    .then(() => navigator.storage?.persist?.())
    .then(
      (granted) => {
        persisted = granted === true;
        changed();
      },
      () => {},
    );
  // A follower learns the copy is open from the leader's first message; until
  // then its calls go online.

  return {
    async fetch(path, init) {
      const request = await toOfflineRequest(path, init);
      const answer = await localAnswer(request);
      return answer ? toResponse(answer) : online(path, init);
    },
    get status() {
      return status;
    },
    pendingChanges: () => pending,
    get persisted() {
      return persisted;
    },
    sync: round,
    async signOut(opts = {}) {
      const discardPending = opts.discardPending === true;
      if (leader) return wipe(discardPending);
      if (status !== "offline-ready") return { wiped: true, pending: 0 };
      const id = crypto.randomUUID();
      return new Promise((resolve) => {
        signOuts.set(id, resolve);
        channel.postMessage({ kind: "sign-out", id, discardPending } satisfies Relay);
      });
    },
    close() {
      closed = true;
      if (roundTimer) clearTimeout(roundTimer);
      if (tick) clearInterval(tick);
      if (typeof window !== "undefined") window.removeEventListener("online", onOnline);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      worker?.terminate();
      worker = null;
      leader = false;
      status = "online-only";
      channel.close();
      release?.();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
