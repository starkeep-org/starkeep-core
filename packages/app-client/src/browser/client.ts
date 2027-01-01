/**
 * `openOfflineData`: an app page's data client, online or offline (STA-95).
 *
 * The client answers the data proxy's row and common-record routes from the
 * member's offline copy and sends every other route to the data proxy, so an
 * app keeps one code path whether the network is up or not.
 *
 * ## Tabs
 *
 * Each tab asks for the Web Lock `starkeep-offline:<appId>:<userId>`. The tab
 * that holds it starts the dedicated worker, which holds the replica. Other
 * tabs send their calls to the leader on a `BroadcastChannel` of the same
 * name. When the leader closes, the browser hands the lock to the next tab,
 * which starts its own worker. Web Locks decide leadership, because each
 * engine reports a second opener of the file system with a different error.
 * A sign-out from any tab deletes the copy, and every open tab then sends its
 * calls to the data proxy until the page loads again. A tab relays its
 * sign-out to the leader, which acknowledges it at once and answers within its
 * worker's 30-second deadline. With no acknowledgement, no leader exists: the
 * tab takes the lock itself, opens the copy in a worker of its own, and signs
 * out there. A client that holds no copy open, as one whose member signed out
 * or that opened with no network and no member, signs out the copy of the
 * member the browser remembers the same way (ACCESS-243).
 *
 * ## Two versions of the app
 *
 * The leader's worker holds the copy with the tables that the leader's version
 * of the app declares. A tab with a newer version can open beside it, so each
 * tab sends its declared tables with its greeting, and the leader's worker adds
 * the tables and fields that it lacks. Every other tab takes note of them as
 * well. Web Locks go to the tabs in the order in which they asked, so a tab
 * that comes to lead has heard the greeting of every tab that is still open.
 *
 * ## Rounds
 *
 * The leader runs a round on open, when the network comes back, two seconds
 * after a write, and every 60 seconds while a tab is visible and the copy
 * gets no change notices.
 *
 * ## Change notices
 *
 * While a tab of the app is visible, the leader's worker holds the copy's
 * notice connection (STA-353, `serve.ts`). The worker
 * asks the leader for a round on each notice, on each catch-up after a
 * connect or a renewal, and on the trailing round after a bytes notice. While
 * the connection covers both channels, the leader runs no timed round, unless
 * the last round did not complete or a change of this copy still waits. A
 * notice that arrives during a round gets one more round after it, so no
 * change waits for the next notice. With no visible tab for a round and five
 * seconds, the leader closes the connection, as it stops its rounds, and
 * opens it again when a tab shows; the new connection's catch-up brings what
 * changed meanwhile.
 *
 * ## Common records
 *
 * The copy answers the common-record routes once it knows the app's installed
 * grants and label keys, which the session probe answers. The copy checks
 * each write against them before it queues the write, so it queues nothing
 * the cloud refuses, even when the app's bundled manifest asks for more than
 * the install granted. The replica keeps the last answer. With no answer yet,
 * the common-record routes go to the data proxy. The leader asks the probe
 * again every fifteen minutes, before a round; a narrower answer refuses later
 * writes and leaves the ones already queued.
 *
 * ## Opening with no network
 *
 * Each time the session probe names a member, the client remembers that
 * member for the app in this browser. When the probe cannot reach the network,
 * as on a page the shell worker loaded offline, the client opens the
 * remembered member's copy with the access the replica kept (SYNC-064,
 * ACCESS-252). Only that member's sign-out forgets the member. The copy stays
 * readable until then.
 *
 * ## Fallback
 *
 * A browser that refuses the file system, as some private windows do, leaves
 * the client `storage-unavailable`. A probe that answers that no member is
 * signed in leaves it `signed-out` when the browser remembers a member, so the
 * app sends the member to sign in, and `online-only` otherwise. A probe with
 * no network in a browser that remembers no member also leaves it
 * `online-only`. Every call then goes to the data proxy. Online, a signed-out
 * answer never opens a copy, so a browser left signed out shows nothing to the
 * next person who has the network.
 */
import type { AppSyncableDeclaration } from "@starkeep/storage-sqlite";
import { offlineApp, offlineManifest, withTablesOf, type OfflineManifest } from "./manifest.js";
import { rememberMember, rememberedMember, wipeCount, type SyncUpstream } from "./store.js";
import type { OfflineAnswer, OfflineRequest } from "./handler.js";
import { writes } from "./writes.js";
import type { SyncOutcome, WorkerCommand, WorkerEvent } from "./worker.js";

export type OfflineStatus =
  /** The copy is open and syncing. */
  | "offline-ready"
  /** Every call goes to the data proxy: no copy on this browser. */
  | "online-only"
  /**
   * Every call goes to the data proxy, because the browser refused offline
   * storage, as some private windows do. A signed-out member never gets it.
   */
  | "storage-unavailable"
  /**
   * The member's session ended; rounds fail until the member signs in again.
   * A page that opens while the browser holds the remembered member's copy,
   * and the probe answers that no member is signed in, also gets it: every
   * call goes to the data proxy, and the copy stays (APP-DEV-140).
   */
  | "signed-out"
  /**
   * The cloud refused the copy's waiting changes, as it refuses a change the
   * app's access forbids. The changes stay in the copy and each round offers
   * them again; signing in again changes nothing.
   */
  | "refused"
  /**
   * The cloud runs another sync version than this copy of the app, so rounds
   * wait. The changes stay in the copy. The app shows "Update required" with
   * "Reload": a reload loads the app's version that matches the cloud, whose
   * rounds send the changes (STA-295, SYNC-085).
   */
  | "update-required";

export interface OpenOfflineDataOptions {
  /**
   * The app's manifest, as the page bundles it. The client refuses a manifest
   * that does not set `infraRequirements.offline.replica` (APP-DEV-138), and
   * reads the app's id and tables from it.
   */
  manifest: OfflineManifest;
  /** The app's mount, such as `/apps/dice`. */
  basePath: string;
  /** The data proxy's mount under the app, such as `api/local-data`. */
  proxyPath: string;
  /** The worker module, as `new URL("@starkeep/app-client/browser/worker", import.meta.url)`. */
  workerUrl: URL | string;
  /** Test seam: keep the copy in memory instead of the file system. */
  memory?: boolean;
  /** Test seam: how often the leader asks the probe for the app's access again. */
  accessRefreshMs?: number;
  /** Test seam: how often the leader runs a round while a tab is visible. */
  roundEveryMs?: number;
  /**
   * Test seam: the notice broker's address, with `{endpoint}` for the
   * endpoint the ticket names. Defaults to `wss://{endpoint}/mqtt`.
   */
  noticeBrokerUrl?: string;
  /** Test seam: a fixed draw in [0, 1) for the notice connection's random delays. */
  noticeRandom?: number;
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
  /** Settles when the copy answers, or when this page knows that no copy opens. */
  readonly ready: Promise<void>;
  /** Called when a sync or a tab of the app changed a shared entry, a right or a name. */
  onEntries(listener: () => void): () => void;
}

const ROUND_EVERY_MS = 60_000;
/**
 * Drive's channel, as `DRIVE_CHANNEL_ID` in protocol-primitives names it. The
 * page entry imports no other package (`browser-entry-deps.test.ts`).
 */
const DRIVE_CHANNEL = "starkeep-drive";
const ROUND_AFTER_WRITE_MS = 2_000;
const RELAY_TIMEOUT_MS = 5_000;
/** How long a tab waits for the leader to acknowledge a relayed sign-out. */
const SIGN_OUT_ACK_MS = 2_000;
/** How long a tab waits for the answer once acknowledged: the worker's 30-second deadline, plus five. */
const SIGN_OUT_ANSWER_MS = 35_000;
const ACCESS_EVERY_MS = 15 * 60_000;

type Relay =
  | { kind: "request"; id: string; request: OfflineRequest }
  | { kind: "answer"; id: string; answer: OfflineAnswer | null }
  | { kind: "pending"; pending: number }
  | { kind: "status"; status: OfflineStatus }
  | { kind: "visible" }
  /** A person came back to a tab that does not lead, so the leader runs a round. */
  | { kind: "round" }
  | { kind: "entries" }
  /**
   * A tab that just opened asks the leader for its pending count and status,
   * and names the tables that its version of the app declares. An app built
   * with an earlier release of this package names none.
   */
  | { kind: "hello"; declaration?: AppSyncableDeclaration }
  | { kind: "sign-out"; id: string; discardPending: boolean }
  /** The leader heard the sign-out and answers within its worker's deadline. */
  | { kind: "sign-out-ack"; id: string }
  | { kind: "signed-out"; id: string; wiped: boolean; pending: number; signedOut?: true }
  /** The leader deleted the copy: no tab opens it again until the next page load. */
  | { kind: "wiped" };

/**
 * The paths the copy may answer: the row API and the common-record API. The
 * worker still answers null for a path here that it does not serve. A call to
 * any other path, such as a file upload, goes to the data proxy with its body
 * unread.
 */
const COPY_PATHS = /^\/*(app-data\/db\/[^/?#]+|app-data\/sets|data\/(records|labels))([/?#]|$)/;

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

/** How long the session probe waits before the client counts the cloud unreachable. */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * What the session probe learned. `member`: the member signed in to the app,
 * with the answer the worker reads the app's installed grants and label keys
 * from. `signed-out`: the app's server answered that no member is signed in.
 * `unreachable`: no answer the client can read, as with no network, a server
 * error, or the edge's plain-text 404 on an address the app left.
 */
export type Probe =
  | { kind: "member"; userId: string; access: unknown }
  | { kind: "signed-out" }
  | { kind: "unreachable" };

/** Ask the app's session probe, for at most five seconds. */
export async function probeSession(
  basePath: string,
  fetchImpl: typeof fetch,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<Probe> {
  try {
    const res = await fetchImpl(`${basePath}/api/session?include=access`, {
      credentials: "same-origin",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.status === 401) return { kind: "signed-out" };
    if (res.status !== 200) return { kind: "unreachable" };
    const body = (await res.json()) as { signedIn?: unknown; userId?: unknown } | null;
    if (body?.signedIn === false) return { kind: "signed-out" };
    if (body?.signedIn === true && typeof body.userId === "string") {
      return { kind: "member", userId: body.userId, access: body };
    }
    return { kind: "unreachable" };
  } catch {
    return { kind: "unreachable" };
  }
}

/**
 * A sign-out's answer. `signedOut`: the changes stayed because the cloud no
 * longer knows the member's session, so signing in again lets them move.
 */
type SignOutResult = { wiped: boolean; pending: number; signedOut?: true };

/** The public `signOut`'s answer, which keeps its documented shape. */
const bare = ({ wiped, pending }: SignOutResult) => ({ wiped, pending });

/** The copy a tab signs out of when no leader holds it open. */
interface CopyRef {
  appId: string;
  userId: string;
  declaration: unknown;
  upstream: SyncUpstream;
  workerUrl: URL | string;
  memory?: boolean;
}

const lockName = (appId: string, userId: string) => `starkeep-offline:${appId}:${userId}`;

/**
 * Relay a sign-out to the copy's leader. `no-leader`: nobody acknowledged it
 * within two seconds. `no-answer`: the leader acknowledged it and did not
 * answer within its deadline.
 */
function relaySignOut(
  name: string,
  discardPending: boolean,
): Promise<SignOutResult | "no-leader" | "no-answer"> {
  const channel = new BroadcastChannel(name);
  const id = crypto.randomUUID();
  return new Promise((resolve) => {
    let answerTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (result: SignOutResult | "no-leader" | "no-answer") => {
      clearTimeout(ackTimer);
      clearTimeout(answerTimer);
      channel.close();
      resolve(result);
    };
    const ackTimer = setTimeout(() => finish("no-leader"), SIGN_OUT_ACK_MS);
    channel.onmessage = (event: MessageEvent<Relay>) => {
      const msg = event.data;
      if (msg.kind === "sign-out-ack" && msg.id === id) {
        clearTimeout(ackTimer);
        answerTimer = setTimeout(() => finish("no-answer"), SIGN_OUT_ANSWER_MS);
      } else if (msg.kind === "signed-out" && msg.id === id) {
        finish({
          wiped: msg.wiped,
          pending: msg.pending,
          ...(msg.signedOut ? { signedOut: true as const } : {}),
        });
      } else if (msg.kind === "wiped") {
        // A sign-out that crossed this one deleted the copy.
        finish({ wiped: true, pending: 0 });
      }
    };
    channel.postMessage({ kind: "sign-out", id, discardPending } satisfies Relay);
  });
}

/**
 * Sign out of the copy in a worker of this tab's own, under the copy's lock.
 * Null when another tab holds the lock, as a leader that is still opening.
 */
async function signOutAlone(ref: CopyRef, discardPending: boolean): Promise<SignOutResult | null> {
  const name = lockName(ref.appId, ref.userId);
  return navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
    if (!lock) return null;
    const worker = new Worker(ref.workerUrl, { type: "module" });
    const next = (...types: WorkerEvent["type"][]) =>
      new Promise<WorkerEvent>((resolve) => {
        worker.onmessage = (event: MessageEvent<WorkerEvent>) => {
          if (types.includes(event.data.type)) resolve(event.data);
        };
      });
    try {
      const opening = next("opened", "failed");
      worker.postMessage({
        type: "open",
        appId: ref.appId,
        userId: ref.userId,
        declaration: ref.declaration as AppSyncableDeclaration,
        upstream: ref.upstream,
        ...(ref.memory ? { memory: true } : {}),
      } satisfies WorkerCommand);
      const opened = await opening;
      // A browser that refuses the file system holds no copy to delete.
      if (opened.type === "failed") return { wiped: opened.reason === "storage", pending: 0 };
      const wiping = next("wiped");
      worker.postMessage({ type: "wipe", id: 1, discardPending } satisfies WorkerCommand);
      const done = await wiping;
      if (done.type !== "wiped" || done.failed) {
        return { wiped: false, pending: done.type === "wiped" ? done.pending : 0 };
      }
      if (!done.wiped && done.outcome === "signed-out") {
        return { wiped: false, pending: done.pending, signedOut: true };
      }
      if (done.wiped) {
        // Every open tab stops using the copy, as after a leader's sign-out.
        const channel = new BroadcastChannel(name);
        channel.postMessage({ kind: "wiped" } satisfies Relay);
        channel.close();
      }
      return { wiped: done.wiped, pending: done.pending };
    } finally {
      worker.terminate();
    }
  });
}

/**
 * Sign out of a copy this tab does not lead: relay to the leader, or, with no
 * leader, sign out alone. A leader still opening holds the lock, so the tab
 * relays once more before it answers that nothing was deleted.
 */
async function signOutCopy(
  ref: CopyRef,
  discardPending: boolean,
  pending: number,
): Promise<SignOutResult> {
  const name = lockName(ref.appId, ref.userId);
  const relayed = await relaySignOut(name, discardPending);
  if (typeof relayed === "object") return relayed;
  if (relayed === "no-answer") return { wiped: false, pending };
  const alone = await signOutAlone(ref, discardPending);
  if (alone) return alone;
  const again = await relaySignOut(name, discardPending);
  return typeof again === "object" ? again : { wiped: false, pending };
}

/**
 * Move the remembered member's copy off a retired address (F4): run the
 * sign-out path, rounds first, so the waiting changes reach the cloud, then
 * delete the copy and its key. Null when the browser remembers no member for
 * the app. The moving page (`src/shell/moving.ts`) calls it without the
 * session probe, because the edge's address route already said the app moved.
 */
export async function drainRememberedCopy(
  appId: string,
  discardPending: boolean,
): Promise<SignOutResult | null> {
  const remembered = await rememberedMember(appId).catch(() => null);
  if (!remembered || typeof navigator === "undefined" || !navigator.locks) return null;
  const { declaration } = offlineApp(remembered.manifest);
  return signOutCopy(
    {
      appId,
      userId: remembered.userId,
      declaration,
      upstream: remembered.upstream,
      workerUrl: remembered.workerUrl,
    },
    discardPending,
    0,
  );
}

export async function openOfflineData(options: OpenOfflineDataOptions): Promise<OfflineData> {
  const { appId, declaration, sharedTables } = offlineApp(options.manifest);
  // An app that keeps shared entries alone is at rest without a request: a round
  // runs on open, after a write, on a return to the page and with the network.
  const sharedAlone = sharedTables.length > 0 && declaration.tables.length === 0;
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const proxyBase = `${options.basePath}/${options.proxyPath.replace(/^\/+|\/+$/g, "")}`;
  const online = (path: string, init?: RequestInit) =>
    fetchImpl(`${proxyBase}/${path.replace(/^\/+/, "")}`, { credentials: "same-origin", ...init });

  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((l) => l());
  const entryListeners = new Set<() => void>();
  const entriesChanged = () => entryListeners.forEach((l) => l());
  let settleReady = () => {};
  const ready = new Promise<void>((resolve) => (settleReady = resolve));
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
    async signOut(opts = {}) {
      if (status === "storage-unavailable") return { wiped: true, pending: 0 };
      const remembered = await rememberedMember(appId).catch(() => null);
      if (!remembered || typeof navigator === "undefined" || !navigator.locks) {
        return { wiped: true, pending: 0 };
      }
      const result = await signOutCopy(
        {
          appId,
          userId: remembered.userId,
          declaration,
          upstream: remembered.upstream,
          workerUrl: options.workerUrl,
          ...(options.memory ? { memory: true } : {}),
        },
        opts.discardPending === true,
        0,
      );
      if (result.wiped && status !== "online-only") {
        status = "online-only";
        changed();
      }
      return bare(result);
    },
    close: () => {},
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ready: Promise.resolve(),
    onEntries: () => () => {},
  };

  const probe = await probeSession(options.basePath, fetchImpl);
  if (probe.kind === "signed-out") {
    if (await rememberedMember(appId).catch(() => null)) status = "signed-out";
    return onlineOnly;
  }
  if (typeof navigator === "undefined" || !navigator.locks) return onlineOnly;
  let userId: string;
  /** The probe's latest answer, which a new worker opens with; none opens with the replica's. */
  let access: unknown;
  let upstream: SyncUpstream;
  if (probe.kind === "member") {
    ({ userId, access } = probe);
    upstream = { origin: location.origin, sessionBase: `${options.basePath}/api/session` };
    await rememberMember(appId, {
      userId,
      manifest: offlineManifest(options.manifest),
      basePath: options.basePath,
      proxyPath: options.proxyPath,
      workerUrl: new URL(options.workerUrl, location.href).href,
      upstream,
    }).catch(() => {});
  } else {
    const remembered = await rememberedMember(appId).catch(() => null);
    if (!remembered) return onlineOnly;
    ({ userId, upstream } = remembered);
  }
  /** The tables of this tab's version of the app, and of each tab that opened after it. */
  let tables: AppSyncableDeclaration = declaration;
  let accessAskedAt = Date.now();
  const wipesAtOpen = await wipeCount(appId, userId).catch(() => 0);

  const name = lockName(appId, userId);
  const channel = new BroadcastChannel(name);
  let worker: Worker | null = null;
  let leader = false;
  let closed = false;
  /** Set once the copy is deleted, so this tab never leads again. */
  let wiped = false;
  let release: (() => void) | null = null;
  /** Ends the wait for a worker's open, while one is under way. */
  let abandonOpen: (() => void) | null = null;
  let nextId = 1;
  const waiting = new Map<number, (event: WorkerEvent) => void>();
  const relayed = new Map<string, (answer: OfflineAnswer | null) => void>();
  const roundEveryMs = options.roundEveryMs ?? ROUND_EVERY_MS;
  let lastVisible = Date.now();
  let roundTimer: ReturnType<typeof setTimeout> | null = null;
  let tick: ReturnType<typeof setInterval> | null = null;
  /** Whether this leader asked its worker for the notice connection. */
  let noticesOn = false;
  /** Whether the notice connection covers both channels, so no timed round runs. */
  let covered = false;
  /** Whether the last round brought and sent everything, so only a notice starts the next one. */
  let settled = false;
  /** Rounds under way, and whether a notice during one asked for another after it. */
  let roundsRunning = 0;
  let roundAgain = false;
  let againWaiters: Array<() => void> = [];

  const setStatus = (next: OfflineStatus) => {
    if (next !== status) {
      status = next;
      // Every tab shows what the leader's rounds learn.
      if (leader) channel.postMessage({ kind: "status", status } satisfies Relay);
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

  /**
   * End the worker. It answers nothing more, so each call still waiting on
   * it ends too, and a waiting row or common-record call goes online.
   */
  function dropWorker(error: string): void {
    worker?.terminate();
    worker = null;
    // The worker held the notice connection, which ends with it.
    noticesOn = false;
    covered = false;
    for (const resolve of waiting.values()) resolve({ type: "failed", error });
    waiting.clear();
  }

  /**
   * Ask the probe for the app's access again, at most every fifteen minutes,
   * so a copy that stays open learns a changed install.
   */
  async function refreshAccess(): Promise<void> {
    if (Date.now() - accessAskedAt < (options.accessRefreshMs ?? ACCESS_EVERY_MS)) return;
    accessAskedAt = Date.now();
    const fresh = await probeSession(options.basePath, fetchImpl);
    if (fresh.kind === "member" && fresh.userId === userId && worker) {
      access = fresh.access;
      worker.postMessage({ type: "access", access } satisfies WorkerCommand);
    }
  }

  async function round(): Promise<SyncOutcome | "not-leader"> {
    if (!leader || !worker) return "not-leader";
    roundsRunning++;
    try {
      await refreshAccess();
      const event = await ask({ type: "sync", id: nextId++ });
      const outcome = event.type === "synced" ? event.outcome : "failed";
      settled = outcome === "complete";
      if (outcome === "complete" || outcome === "partial") setStatus("offline-ready");
      else if (outcome === "signed-out" || outcome === "refused" || outcome === "update-required") {
        setStatus(outcome);
      }
      return outcome;
    } finally {
      roundsRunning--;
      if (roundsRunning === 0 && roundAgain) {
        // A notice arrived during the round, which may have missed its change.
        roundAgain = false;
        const waiters = againWaiters;
        againWaiters = [];
        void round().finally(() => waiters.forEach((resolve) => resolve()));
      }
    }
  }

  /**
   * A round a notice asked for. The worker answers a sync request during a
   * round with that round, which may have missed the notice's change, so a
   * notice during a round runs one more after it. Resolves when the notice's
   * round ended.
   */
  function noticeRound(): Promise<void> {
    if (roundsRunning === 0) return round().then(() => undefined);
    roundAgain = true;
    return new Promise((resolve) => againWaiters.push(resolve));
  }

  /** Whether a tab of the app, this one included, showed within a round and five seconds. */
  function copyShown(): boolean {
    if (visible()) lastVisible = Date.now();
    return Date.now() - lastVisible <= roundEveryMs + 5_000;
  }

  /** Ask the leader's worker to hold the notice connection, or to close it. */
  function wantNotices(on: boolean): void {
    if (sharedAlone || !leader || !worker || on === noticesOn) return;
    noticesOn = on;
    if (!on) covered = false;
    worker.postMessage({ type: "notices", on } satisfies WorkerCommand);
  }

  /** Take note of the tables that another tab's version of the app declares. */
  function learnTables(theirs: AppSyncableDeclaration): void {
    const all = withTablesOf(tables, theirs);
    if (all === tables) return;
    tables = all;
    if (!leader || !worker) return;
    worker.postMessage({ type: "tables", declaration: tables } satisfies WorkerCommand);
    // Rows with a value for a new field waited in the cloud until now, also for
    // a round that is under way.
    void noticeRound();
  }

  function soon(): void {
    if (roundTimer) clearTimeout(roundTimer);
    roundTimer = setTimeout(() => void round(), ROUND_AFTER_WRITE_MS);
  }

  /** Whether a tab holds the copy open, as far as this tab knows. */
  function copyOpen(): boolean {
    return status !== "online-only" && status !== "storage-unavailable";
  }

  function visible(): boolean {
    return typeof document === "undefined" || document.visibilityState === "visible";
  }

  async function lead(): Promise<void> {
    worker = new Worker(options.workerUrl, { type: "module" });
    const openedWith = tables;
    const opened = new Promise<WorkerEvent>((resolve) => {
      // A close() during the open ends the wait, or the lock stays held.
      abandonOpen = () => resolve({ type: "failed", error: "closed" });
      worker!.onmessage = (event: MessageEvent<WorkerEvent>) => {
        const data = event.data;
        if (data.type === "opened" || data.type === "failed") resolve(data);
        else if (data.type === "round-wanted") {
          const id = data.id;
          void noticeRound().finally(() =>
            worker?.postMessage({ type: "round-done", id } satisfies WorkerCommand),
          );
        } else if (data.type === "notice-coverage") {
          covered =
            noticesOn && data.channels.includes(appId) && data.channels.includes(DRIVE_CHANNEL);
        } else if (data.type === "pending") {
          setPending(data.pending);
          channel.postMessage({ kind: "pending", pending: data.pending } satisfies Relay);
        } else if (data.type === "entries-changed") {
          entriesChanged();
          channel.postMessage({ kind: "entries" } satisfies Relay);
        } else if ("id" in data) {
          waiting.get(data.id)?.(data);
          waiting.delete(data.id);
        }
      };
    });
    worker.postMessage({
      type: "open",
      appId,
      userId,
      declaration: openedWith,
      ...(sharedTables.length > 0 ? { sharedTables } : {}),
      access,
      upstream,
      ...(options.memory ? { memory: true } : {}),
      ...(options.noticeBrokerUrl !== undefined || options.noticeRandom !== undefined
        ? {
            notices: {
              ...(options.noticeBrokerUrl !== undefined
                ? { brokerUrl: options.noticeBrokerUrl }
                : {}),
              ...(options.noticeRandom !== undefined ? { random: options.noticeRandom } : {}),
            },
          }
        : {}),
    } satisfies WorkerCommand);
    const result = await opened;
    abandonOpen = null;
    if (closed || result.type === "failed") {
      worker?.terminate();
      worker = null;
      if (!closed) {
        setStatus(
          result.type === "failed" && result.reason === "storage"
            ? "storage-unavailable"
            : "online-only",
        );
      }
      settleReady();
      return;
    }
    if (tables !== openedWith) {
      // A tab greeted while the worker opened.
      worker.postMessage({ type: "tables", declaration: tables } satisfies WorkerCommand);
    }
    leader = true;
    setStatus("offline-ready");
    settleReady();
    // A tab that opened with this one learns that its calls have an answer now.
    channel.postMessage({ kind: "pending", pending } satisfies Relay);
    void round();
    wantNotices(copyShown());
    tick = setInterval(() => {
      // A copy with no visible tab makes no exchange and holds no connection.
      const shown = copyShown();
      wantNotices(shown);
      // The cloud sends no second notice for a change that a failed round
      // missed, and none for a change this copy has not sent.
      if (shown && ((!covered && !sharedAlone) || !settled || pending > 0)) void round();
    }, roundEveryMs);
  }

  async function localAnswer(request: OfflineRequest): Promise<OfflineAnswer | null> {
    if (leader && worker) {
      const event = await ask({ type: "request", id: nextId++, request });
      const answer = event.type === "answer" ? event.answer : null;
      if (answer && writes(request) && answer.status < 300) soon();
      return answer;
    }
    // A follower relays while a leader holds the copy, whatever its rounds
    // last learned.
    if (!copyOpen()) return null;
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
      // A close() while the worker held the call closed the channel, and a
      // post would throw; the other tab's call goes online after its timeout.
      if (closed) return;
      channel.postMessage({ kind: "answer", id: msg.id, answer } satisfies Relay);
    } else if (msg.kind === "answer") {
      relayed.get(msg.id)?.(msg.answer);
      relayed.delete(msg.id);
    } else if (msg.kind === "pending") {
      setPending(msg.pending);
      // A follower that hears the leader knows the copy is open.
      if (!leader && status === "online-only") setStatus("offline-ready");
      settleReady();
    } else if (msg.kind === "status" && !leader) {
      setStatus(msg.status);
    } else if (msg.kind === "wiped") {
      wiped = true;
      setStatus("online-only");
    } else if (msg.kind === "entries") {
      entriesChanged();
    } else if (msg.kind === "round") {
      if (leader) void noticeRound();
    } else if (msg.kind === "visible") {
      lastVisible = Date.now();
      wantNotices(true);
    } else if (msg.kind === "hello") {
      if (msg.declaration) learnTables(msg.declaration);
      if (!leader) return;
      channel.postMessage({ kind: "pending", pending } satisfies Relay);
      channel.postMessage({ kind: "status", status } satisfies Relay);
    } else if (msg.kind === "sign-out" && leader) {
      channel.postMessage({ kind: "sign-out-ack", id: msg.id } satisfies Relay);
      const result = await wipe(msg.discardPending);
      if (closed) return;
      channel.postMessage({ kind: "signed-out", id: msg.id, ...result } satisfies Relay);
    }
  };

  async function wipe(discardPending: boolean): Promise<SignOutResult> {
    if (!worker) return { wiped: true, pending: 0 };
    const event = await ask({ type: "wipe", id: nextId++, discardPending });
    // Another tab's sign-out, which this leader ran first, deleted the copy.
    if (wiped) return { wiped: true, pending: 0 };
    if (event.type !== "wiped") return { wiped: false, pending };
    if (event.failed) {
      // The deletion failed partway. A new worker opens what is left, so the
      // copy answers again and the app may ask for the sign-out again.
      await reopen();
      return { wiped: false, pending: event.pending };
    }
    if (event.wiped) {
      dropWorker("wiped");
      leader = false;
      wiped = true;
      if (roundTimer) clearTimeout(roundTimer);
      if (tick) clearInterval(tick);
      // Every tab stops leading, so none reopens the copy while the app
      // finishes the sign-out; the lock then passes to the next page load.
      channel.postMessage({ kind: "wiped" } satisfies Relay);
      setStatus("online-only");
      release?.();
    }
    return {
      wiped: event.wiped,
      pending: event.pending,
      ...(!event.wiped && event.outcome === "signed-out" ? { signedOut: true as const } : {}),
    };
  }

  /** Replace the leader's worker with a new one on the same copy, under the lock this tab holds. */
  async function reopen(): Promise<void> {
    dropWorker("replaced");
    leader = false;
    if (roundTimer) clearTimeout(roundTimer);
    if (tick) clearInterval(tick);
    await lead();
    // With no copy, the lock passes on, as when the first open fails.
    if (!leader) release?.();
  }

  const onOnline = () => void round();
  const onVisibility = () => {
    if (visible()) {
      lastVisible = Date.now();
      wantNotices(true);
      channel.postMessage({ kind: "visible" } satisfies Relay);
      onReturn();
    }
  };
  /** When the last return asked for a round, because a browser reports one return twice. */
  let returnedAt = 0;
  function onReturn(): void {
    if (!sharedAlone || Date.now() - returnedAt < 1_000) return;
    returnedAt = Date.now();
    if (leader) void noticeRound();
    else channel.postMessage({ kind: "round" } satisfies Relay);
  }
  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", onReturn);
  }
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisibility);
  // A visible follower tells the leader so twice a round, so a leader whose
  // own tab is hidden keeps its rounds going. A tab that opens in front fires
  // no visibility change.
  const beat = setInterval(() => {
    if (!leader && visible()) channel.postMessage({ kind: "visible" } satisfies Relay);
  }, roundEveryMs / 2);

  // The lock's callback runs when this tab becomes the leader, now or after
  // the current leader closes, and holds the lock until close.
  void navigator.locks.request(name, async () => {
    if (closed || wiped) return;
    // A sign-out since this tab opened deleted the copy; the next page load
    // opens it again.
    const wipes = await wipeCount(appId, userId).catch(() => wipesAtOpen);
    if (wipes > wipesAtOpen) {
      wiped = true;
      setStatus("online-only");
      return;
    }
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
  // A follower learns the copy is open from the leader's answer; until then
  // its calls go online.
  channel.postMessage({ kind: "hello", declaration } satisfies Relay);

  return {
    async fetch(path, init) {
      if (!COPY_PATHS.test(path)) return online(path, init);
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
      if (leader) return bare(await wipe(discardPending));
      if (wiped || status === "storage-unavailable") return { wiped: true, pending: 0 };
      const result = await signOutCopy(
        {
          appId,
          userId,
          declaration,
          upstream,
          workerUrl: options.workerUrl,
          ...(options.memory ? { memory: true } : {}),
        },
        discardPending,
        pending,
      );
      if (result.wiped) {
        wiped = true;
        setStatus("online-only");
      }
      return bare(result);
    },
    close() {
      closed = true;
      if (roundTimer) clearTimeout(roundTimer);
      if (tick) clearInterval(tick);
      clearInterval(beat);
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("focus", onReturn);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      dropWorker("closed");
      abandonOpen?.();
      leader = false;
      status = "online-only";
      channel.close();
      release?.();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ready,
    onEntries(listener) {
      entryListeners.add(listener);
      return () => entryListeners.delete(listener);
    },
  };
}
