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
 * An app whose users keep entries together (`appSharedData`) also gets a round
 * when a person comes back to any of its tabs, because no notice tells of these
 * entries. An app that keeps such entries alone sends nothing at rest: it gets
 * no timed round and no notice connection. After a round that did not complete,
 * and while a change waits, it tries again every 60 seconds while a tab is visible.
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
 * ## Opening
 *
 * Each time the session probe names a member, the client remembers that
 * member for the app in this browser. At the next opening, the client opens the
 * remembered member's copy while the probe is under way. It shows the copy when
 * the probe names the same member. When no answer comes within one second, or the
 * probe cannot reach the network, as on a page the shell worker loaded offline,
 * the client shows the copy with the access the replica kept (SYNC-064,
 * ACCESS-252). In a browser that remembers no member, the page goes on without a
 * copy after five seconds, and its copy opens when the answer comes within a minute. A later answer that names nobody or another member closes the copy
 * of this page again. Only that member's sign-out forgets the member. The copy
 * stays readable until then.
 *
 * ## The end of a session
 *
 * The entries of other people leave the copy when the member's session ended or
 * another member signed in: after a round that says so, and when any page's probe
 * says so. The member's own rows and every entry with a waiting change stay.
 *
 * ## Fallback
 *
 * A browser that refuses the file system, as some private windows do, leaves
 * the client `storage-unavailable`. A probe that answers that no member is
 * signed in leaves it `signed-out` when the browser remembers a member, so the
 * app sends the member to sign in, and `online-only` otherwise. A probe with
 * no network in a browser that remembers no member also leaves it
 * `online-only`. Every call then goes to the data proxy. Online, a signed-out
 * answer never shows a copy, so a browser left signed out shows nothing to the
 * next person who has the network.
 */
import type { AppSyncableDeclaration } from "@starkeep/storage-sqlite";
import { offlineApp, offlineManifest, withTablesOf, type OfflineManifest } from "./manifest.js";
import { endSession, type SessionEnd } from "./sign-out.js";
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
   * The member's session ended, or another member signed in to the app in this
   * browser; rounds fail until the member signs in again.
   * A page that opens while the browser holds the remembered member's copy,
   * and the probe answers that no member is signed in, also gets it: every
   * call goes to the data proxy, and the copy stays (APP-DEV-140).
   */
  | "signed-out"
  /**
   * The cloud refused the copy's waiting changes, as it refuses a change the
   * app's access forbids. The changes stay in the copy and each round offers
   * them again; signing in again changes nothing. Missing common data alone
   * causes it only while a change to a common record waits.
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
  /**
   * The ID of the signed-in person, as `created_by` names an author, also without a
   * connection. Null while this page knows of nobody.
   */
  readonly userId: string | null;
  /** Writes made here that have not reached the cloud yet. */
  pendingChanges(): number;
  /** Whether the browser agreed to keep the copy under storage pressure. */
  readonly persisted: boolean;
  /**
   * Run a round now, after one that is under way. `complete` says that the cloud has
   * every change that waited at the call, and {@link OfflineData.onEntries} reports what
   * the round brought. For an app whose users keep entries together, the tab that holds
   * the copy runs the round for every other tab. `not-leader` says that no round ran for
   * this page: it has no copy, another tab holds the copy of an app without such entries,
   * or the other tab does not answer.
   */
  sync(): Promise<SyncOutcome | "not-leader">;
  /**
   * Send waiting changes, end the member's session with the app, then delete this
   * member's copy and key (ACCESS-243). With changes the cloud does not take,
   * nothing ends unless `discardPending` is set, and the answer names the count.
   * Without a connection, the answer says `refused`, and the member stays signed in.
   */
  signOut(options?: { discardPending?: boolean }): Promise<SignOutAnswer>;
  close(): void;
  /** Called when the status or the pending count changes. */
  onChange(listener: () => void): () => void;
  /**
   * Settles when the copy answers the page's calls, also those about entries that
   * the app's users keep together, or when no copy answers them for now. Wait for
   * it before the first call of an app that has no data proxy.
   */
  readonly ready: Promise<void>;
  /**
   * Called when an entry that the app's users keep together, a name or the list of
   * refused changes differs from before, by a sync or by any tab of the app. Read
   * the entries on the page again.
   */
  onEntries(listener: () => void): () => void;
}

/**
 * What a sign-out did. Without `wiped`, the copy stays, and the member stays signed in
 * unless the status says `signed-out`.
 */
export interface SignOutAnswer {
  wiped: boolean;
  /**
   * The changes that the cloud does not have. The number includes the changes that the
   * cloud refused during this sign-out. They stand on the list of refused changes, and
   * the next sign-out does not count them.
   */
  pending: number;
  /** The app's server did not answer, so nobody was signed out. */
  refused?: "no-connection";
  /** The platform's sign-out page. Visit it, so that the next sign-in asks for the password. */
  signOutUrl?: string;
}

const ROUND_EVERY_MS = 60_000;
/**
 * Drive's channel, as `DRIVE_CHANNEL_ID` in protocol-primitives names it. The
 * page entry imports no other package (`browser-entry-deps.test.ts`).
 */
const DRIVE_CHANNEL = "starkeep-drive";
const ROUND_AFTER_WRITE_MS = 2_000;
const RELAY_TIMEOUT_MS = 5_000;
/** How long a tab waits for the leader to acknowledge a relayed sign-out or round. */
const ACK_MS = 2_000;
/**
 * How long a tab waits for the answer to an acknowledged sign-out: the worker's
 * 30 seconds for the rounds, 10 for the app's server, and five more.
 */
const SIGN_OUT_ANSWER_MS = 45_000;
/** How long a tab waits for the end of an acknowledged round. */
const SYNC_ANSWER_MS = 60_000;
const ACCESS_EVERY_MS = 15 * 60_000;
/** How long a page waits for the session's answer before it shows the remembered member's copy. */
const SHOW_AFTER_MS = 1_000;
/** How long a page takes an answer for the session that comes after it went on without one. */
const ANSWER_WITHIN_MS = 60_000;
/** How long the end of a session waits for the tab that holds the copy. */
const END_WAIT_MS = 5_000;
/** A browser reports one return to a page twice, as shown and as focused. */
const ONE_RETURN_MS = 1_000;

type Relay =
  | { kind: "request"; id: string; request: OfflineRequest }
  | { kind: "answer"; id: string; answer: OfflineAnswer | null }
  | { kind: "pending"; pending: number }
  | { kind: "status"; status: OfflineStatus }
  | { kind: "visible" }
  /** The copy answers every call now, as {@link OfflineData.ready} says. */
  | { kind: "ready" }
  /** A person came back to a tab that does not lead. */
  | { kind: "returned" }
  /** The page of a tab that does not lead called `sync`. */
  | { kind: "sync-wanted"; id: string }
  /** The leader heard the call, and answers when a round that started after it ended. */
  | { kind: "sync-ack"; id: string }
  | { kind: "sync-ended"; id: string; outcome: SyncOutcome | "not-leader" }
  /** The leader's worker reports changed entries. */
  | { kind: "entries" }
  /** A page's probe named nobody or another member. */
  | { kind: "session-ended" }
  /**
   * A tab that just opened asks the leader for its pending count and status,
   * and names the tables that its version of the app declares. An app built
   * with an earlier release of this package names none.
   */
  | { kind: "hello"; declaration?: AppSyncableDeclaration }
  /** `leave`: end the app's session too. A leader of an earlier release knows no `leave`. */
  | { kind: "sign-out"; id: string; discardPending: boolean; leave?: boolean }
  /** The leader heard the sign-out and answers within its worker's deadline. */
  | { kind: "sign-out-ack"; id: string }
  | ({ kind: "signed-out"; id: string } & SignOutResult)
  /** The leader deleted the copy: no tab opens it again until the next page load. */
  | { kind: "wiped" };

/**
 * The paths the copy may answer: the row API, the entries that the app's users
 * keep together, and the common-record API. The
 * worker still answers null for a path here that it does not serve. A call to
 * any other path, such as a file upload, goes to the data proxy with its body
 * unread.
 */
const COPY_PATHS = /^\/*(app-data\/db\/[^/?#]+|app-data\/sets|data\/(records|labels))([/?#]|$)/;

/** A group of app shared data, or its people. A change there leaves the copy's list old. */
const GROUP_LISTS = /^\/*app-data\/sets\/[^/?#]+(\/members\/[^/?#]+)?$/;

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
 * What became of a copy at a sign-out. `signedOut`: the changes stayed because the
 * cloud no longer knows the member's session, so signing in again lets them move.
 * `left`: the app's session ended.
 */
type SignOutResult = {
  wiped: boolean;
  pending: number;
  signedOut?: true;
  left?: SessionEnd;
  refused?: "no-connection";
};

/**
 * The public `signOut`'s answer. A page without a copy, and one whose copy another
 * sign-out deleted, end the session themselves.
 */
async function signOutAnswer(
  options: OpenOfflineDataOptions,
  userId: string | undefined,
  { wiped, pending, left, refused }: SignOutResult,
): Promise<SignOutAnswer> {
  if (refused || !wiped) return { wiped: false, pending, ...(refused ? { refused } : {}) };
  const end =
    left ?? (await endSession(`${options.basePath}/api/session`, userId, fetchOf(options)));
  return end ? { wiped, pending, ...end } : { wiped: false, pending, refused: "no-connection" };
}

/** What the worker's answer to a sign-out tells the page. */
const resultOf = (event: Extract<WorkerEvent, { type: "wiped" }>): SignOutResult => ({
  wiped: event.wiped,
  pending: event.pending,
  ...(event.left ? { left: event.left } : {}),
  ...(event.refused ? { refused: event.refused } : {}),
  ...(!event.wiped && event.outcome === "signed-out" ? { signedOut: true as const } : {}),
});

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
  leave: boolean,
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
    const ackTimer = setTimeout(() => finish("no-leader"), ACK_MS);
    channel.onmessage = (event: MessageEvent<Relay>) => {
      const msg = event.data;
      if (msg.kind === "sign-out-ack" && msg.id === id) {
        clearTimeout(ackTimer);
        answerTimer = setTimeout(() => finish("no-answer"), SIGN_OUT_ANSWER_MS);
      } else if (msg.kind === "signed-out" && msg.id === id) {
        const { kind: _, id: __, ...result } = msg;
        finish(result);
      } else if (msg.kind === "wiped") {
        // A sign-out that crossed this one deleted the copy.
        finish({ wiped: true, pending: 0 });
      }
    };
    channel.postMessage({ kind: "sign-out", id, discardPending, leave } satisfies Relay);
  });
}

/**
 * Sign out of the copy in a worker of this tab's own, under the copy's lock.
 * Null when another tab holds the lock, as a leader that is still opening.
 */
async function signOutAlone(
  ref: CopyRef,
  discardPending: boolean,
  leave: boolean,
): Promise<SignOutResult | null> {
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
      worker.postMessage({ type: "wipe", id: 1, discardPending, leave } satisfies WorkerCommand);
      const done = await wiping;
      if (done.type !== "wiped") return { wiped: false, pending: 0 };
      if (done.wiped) {
        // Every open tab stops using the copy, as after a leader's sign-out.
        const channel = new BroadcastChannel(name);
        channel.postMessage({ kind: "wiped" } satisfies Relay);
        channel.close();
      }
      return resultOf(done);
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
  leave: boolean,
): Promise<SignOutResult> {
  const name = lockName(ref.appId, ref.userId);
  const relayed = await relaySignOut(name, discardPending, leave);
  if (typeof relayed === "object") return relayed;
  if (relayed === "no-answer") {
    return { wiped: false, pending, ...(leave ? { refused: "no-connection" } : {}) };
  }
  const alone = await signOutAlone(ref, discardPending, leave);
  if (alone) return alone;
  const again = await relaySignOut(name, discardPending, leave);
  return typeof again === "object" ? again : { wiped: false, pending };
}

/**
 * Move the remembered member's copy off a retired address (F4): run the
 * sign-out path, rounds first, so the waiting changes reach the cloud, then
 * delete the copy and its key. The session stays. Null when the browser
 * remembers no member for the app. The moving page (`src/shell/moving.ts`)
 * calls it without the session probe, because the edge's address route already
 * said the app moved.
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
    false,
  );
}

export async function openOfflineData(options: OpenOfflineDataOptions): Promise<OfflineData> {
  // Refuses a manifest that asks for no copy, before the client touches any storage.
  const { appId } = offlineApp(options.manifest);
  const asking = probeSession(options.basePath, fetchOf(options), ANSWER_WITHIN_MS);
  const remembered = await rememberedMember(appId).catch(() => null);
  const keepsCopies = typeof navigator !== "undefined" && !!navigator.locks;
  const upstream = { origin: location.origin, sessionBase: `${options.basePath}/api/session` };
  const remember = (userId: string) =>
    rememberMember(appId, {
      userId,
      manifest: offlineManifest(options.manifest),
      basePath: options.basePath,
      proxyPath: options.proxyPath,
      workerUrl: new URL(options.workerUrl, location.href).href,
      upstream,
    }).catch(() => {});

  const copy = remembered && keepsCopies ? await openCopy(options, remembered) : null;
  const first = await Promise.race([asking, later(copy ? SHOW_AFTER_MS : PROBE_TIMEOUT_MS)]);
  const own = (probe: Probe) => probe.kind === "member" && probe.userId === remembered?.userId;
  const openFor = async ({ userId, access }: Extract<Probe, { kind: "member" }>) => {
    await remember(userId);
    const fresh = await openCopy(options, { userId, upstream, access });
    fresh.show();
    return fresh.data;
  };
  if (!copy && !first && keepsCopies) {
    // A cloud whose functions just started can take longer than the page waits.
    const waiting = replaceable(withoutCopy(options, null, false));
    void asking.then(async (probe) => {
      if (probe.kind === "member") waiting.become(await openFor(probe));
    });
    return waiting.data;
  }
  if (copy && (!first || first.kind === "unreachable")) {
    copy.show();
    void asking.then(async (probe) => {
      if (probe.kind === "unreachable") return;
      if (probe.kind !== "member" || !own(probe)) {
        await copy.end();
        // The next opening shows the copy of the person who is signed in now.
        if (probe.kind === "member") await remember(probe.userId);
        return;
      }
      copy.show(probe.access);
      await remember(probe.userId);
    });
    return copy.data;
  }
  if (!first || first.kind !== "member") {
    void copy?.end();
    return withoutCopy(options, first, remembered !== null);
  }
  if (!keepsCopies) return withoutCopy(options, first, false);
  const { userId, access } = first;
  if (copy && own(first)) {
    await remember(userId);
    copy.show(access);
    return copy.data;
  }
  // The browser forgets the other member only after the entries of other people
  // left that member's copy.
  await copy?.end();
  return openFor(first);
}

/** A client whose page can get a copy later. The page hears of it as of any other change. */
function replaceable(first: OfflineData): { data: OfflineData; become(next: OfflineData): void } {
  let current = first;
  let closed = false;
  const listeners = new Set<() => void>();
  const entryListeners = new Set<() => void>();
  const changed = () => listeners.forEach((l) => l());
  const entriesChanged = () => entryListeners.forEach((l) => l());
  first.onChange(changed);
  return {
    data: {
      fetch: (path, init) => current.fetch(path, init),
      get status() {
        return current.status;
      },
      get userId() {
        return current.userId;
      },
      pendingChanges: () => current.pendingChanges(),
      get persisted() {
        return current.persisted;
      },
      sync: () => current.sync(),
      signOut: (opts) => current.signOut(opts),
      close() {
        closed = true;
        current.close();
      },
      onChange(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      ready: first.ready,
      onEntries(listener) {
        entryListeners.add(listener);
        return () => entryListeners.delete(listener);
      },
    },
    become(next) {
      if (closed) return next.close();
      current = next;
      next.onChange(changed);
      next.onEntries(entriesChanged);
      changed();
      void next.ready.then(entriesChanged);
    },
  };
}

const later = (ms: number) => new Promise<null>((resolve) => setTimeout(() => resolve(null), ms));

const fetchOf = (options: OpenOfflineDataOptions) =>
  options.fetch ?? globalThis.fetch.bind(globalThis);

/** The list of refused changes. The copy alone keeps one, and the cloud has no such address. */
const REFUSED_PATH = /^\/*app-data\/sets\/[^/]+\/refused$/;

/** A call to the app's data proxy. */
function onlineOf(options: OpenOfflineDataOptions) {
  const fetchImpl = fetchOf(options);
  const proxyBase = `${options.basePath}/${options.proxyPath.replace(/^\/+|\/+$/g, "")}`;
  return async (path: string, init?: RequestInit) =>
    REFUSED_PATH.test(path)
      ? Response.json({ refused: [] })
      : fetchImpl(`${proxyBase}/${path.replace(/^\/+/, "")}`, {
          credentials: "same-origin",
          ...init,
        });
}

/** The client of a page that shows no copy: every call goes to the data proxy. */
function withoutCopy(
  options: OpenOfflineDataOptions,
  first: Probe | null,
  remembers: boolean,
): OfflineData {
  const { appId, declaration } = offlineApp(options.manifest);
  const listeners = new Set<() => void>();
  let status: OfflineStatus =
    first?.kind === "signed-out" && remembers ? "signed-out" : "online-only";
  return {
    fetch: onlineOf(options),
    get status() {
      return status;
    },
    userId: first?.kind === "member" ? first.userId : null,
    pendingChanges: () => 0,
    persisted: false,
    sync: async () => "not-leader",
    async signOut(opts = {}) {
      const remembered = await rememberedMember(appId).catch(() => null);
      const userId = first?.kind === "member" ? first.userId : remembered?.userId;
      if (!remembered || typeof navigator === "undefined" || !navigator.locks) {
        return signOutAnswer(options, userId, { wiped: true, pending: 0 });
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
        true,
      );
      if (result.wiped && status !== "online-only") {
        status = "online-only";
        listeners.forEach((listener) => listener());
      }
      return signOutAnswer(options, userId, result);
    },
    close: () => {},
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ready: Promise.resolve(),
    onEntries: () => () => {},
  };
}

/** One member's copy in this tab. */
interface OpenCopy {
  readonly data: OfflineData;
  /**
   * The page shows the copy from now on, and its rounds begin. `access` is the
   * answer of the session probe, which the copy checks common records against.
   */
  show(access?: unknown): void;
  /**
   * The session belongs to nobody or to another member. This tab shows nothing of
   * the copy any more, and the entries of other people leave it.
   */
  end(): Promise<void>;
}

/** A promise that the code around it settles. A second call changes nothing. */
function signal(): { readonly settled: Promise<void>; settle(): void } {
  let settle = () => {};
  const settled = new Promise<void>((resolve) => (settle = resolve));
  return { settled, settle: () => settle() };
}

/** Open a member's copy, or follow the tab that holds it open. */
async function openCopy(
  options: OpenOfflineDataOptions,
  { userId, upstream, access: first }: { userId: string; upstream: SyncUpstream; access?: unknown },
): Promise<OpenCopy> {
  const { appId, declaration } = offlineApp(options.manifest);
  const fetchImpl = fetchOf(options);
  const online = onlineOf(options);
  const listeners = new Set<() => void>();
  const changed = () => listeners.forEach((l) => l());
  const entryListeners = new Set<() => void>();
  const entriesChanged = () => entryListeners.forEach((l) => l());
  let status: OfflineStatus = "online-only";
  let pending = 0;
  let persisted = false;
  /** The probe's latest answer, which a new worker opens with; none opens with the replica's. */
  let access = first;
  /** Whether the page shows the copy. Until then it makes no round. */
  let shown = false;
  /** Set when the session ended: the tab asks the copy nothing and never leads again. */
  let ending = false;
  let ended = false;
  /** Settles when this tab knows whether a tab holds the copy open. */
  const opened = signal();
  const ready = signal();
  /** Whether the app's users keep entries together, in the tables that this tab knows. */
  const keepsShared = () => (tables.shared?.length ?? 0) > 0;
  /** Whether the copy holds such entries and nothing else, as its worker says. */
  let sharedAlone = false;
  /** When a person last came back, or opened the page. */
  let returnedAt = 0;
  /** Whether this tab leads and has said that the copy answers every call. */
  let answersAll = false;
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
  /** The rounds that this tab asked the leader for. Null: the leader heard of one and runs it. */
  const syncs = new Map<string, (outcome: SyncOutcome | "not-leader" | null) => void>();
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
  let againWaiters: Array<(outcome: SyncOutcome | "not-leader") => void> = [];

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
   * so a copy that stays open learns a changed install. Shared entries alone
   * need no such access.
   */
  async function refreshAccess(): Promise<void> {
    if (sharedAlone) return;
    if (Date.now() - accessAskedAt < (options.accessRefreshMs ?? ACCESS_EVERY_MS)) return;
    accessAskedAt = Date.now();
    const fresh = await probeSession(options.basePath, fetchImpl);
    if (fresh.kind === "member" && fresh.userId === userId && worker) {
      access = fresh.access;
      worker.postMessage({ type: "access", access } satisfies WorkerCommand);
    }
  }

  async function round(): Promise<SyncOutcome | "not-leader"> {
    if (!leader || !worker || !shown) return "not-leader";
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
      // An app that waits for entries learns that none came.
      nowReady();
      if (roundsRunning === 0 && roundAgain) {
        // A notice arrived during the round, which may have missed its change.
        roundAgain = false;
        const waiters = againWaiters;
        againWaiters = [];
        void round()
          .catch(() => "failed" as const)
          .then((outcome) => waiters.forEach((resolve) => resolve(outcome)));
      }
    }
  }

  /**
   * A round that starts after this call, as a notice or the app needs it. The
   * worker answers a sync request during a round with that round, which may have
   * missed the latest change, so a call during a round runs one more after it.
   * Answers how the new round ended.
   */
  function freshRound(): Promise<SyncOutcome | "not-leader"> {
    if (roundsRunning === 0) return round();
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
    if (!leader || !worker || !shown) return;
    on &&= !sharedAlone;
    if (on === noticesOn) return;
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
    void freshRound();
  }

  /** One sync for everything that a person does within two seconds. */
  function soon(sync: () => Promise<unknown> = round): void {
    if (roundTimer) clearTimeout(roundTimer);
    roundTimer = setTimeout(() => void sync(), ROUND_AFTER_WRITE_MS);
  }

  /** A sync in the tab that holds the copy, this one or another. */
  async function syncAnywhere(): Promise<SyncOutcome | "not-leader"> {
    if (leader) return freshRound();
    // Own rows and common records need no answer here: the leader's timed rounds send them.
    if (!keepsShared() || !shown || closed || ending || !copyOpen()) return "not-leader";
    return relaySync();
  }

  /** Whether a tab holds the copy open, as far as this tab knows. */
  function copyOpen(): boolean {
    return status !== "online-only" && status !== "storage-unavailable";
  }

  function visible(): boolean {
    return typeof document === "undefined" || document.visibilityState === "visible";
  }

  /**
   * Asked in the background: Firefox asks the person before it answers, and
   * the copy works either way.
   */
  function askToPersist(): void {
    void Promise.resolve()
      .then(() => navigator.storage?.persist?.())
      .then(
        (granted) => {
          persisted = granted === true;
          changed();
        },
        () => {},
      );
  }

  /** The copy answers now, in this tab and in every other. */
  function nowReady(): void {
    ready.settle();
    answersAll = true;
    if (leader && !closed) channel.postMessage({ kind: "ready" } satisfies Relay);
  }

  async function lead(): Promise<void> {
    await openWorker();
    opened.settle();
    if (!leader) ready.settle();
  }

  async function openWorker(): Promise<void> {
    worker = new Worker(options.workerUrl, { type: "module" });
    const openedWith = tables;
    const openedAccess = access;
    const opening = new Promise<WorkerEvent>((resolve) => {
      // A close() during the open ends the wait, or the lock stays held.
      abandonOpen = () => resolve({ type: "failed", error: "closed" });
      worker!.onmessage = (event: MessageEvent<WorkerEvent>) => {
        const data = event.data;
        if (data.type === "opened" || data.type === "failed") resolve(data);
        else if (data.type === "round-wanted") {
          const id = data.id;
          void freshRound().finally(() =>
            worker?.postMessage({ type: "round-done", id } satisfies WorkerCommand),
          );
        } else if (data.type === "notice-coverage") {
          covered =
            noticesOn && data.channels.includes(appId) && data.channels.includes(DRIVE_CHANNEL);
        } else if (data.type === "entries-changed") {
          if (data.loaded) nowReady();
          entriesChanged();
          channel.postMessage({ kind: "entries" } satisfies Relay);
        } else if (data.type === "shared-alone") {
          sharedAlone = data.alone;
          wantNotices(copyShown());
        } else if (data.type === "removed") {
          // The worker deleted the copy, so a new one loads what the cloud holds.
          setPending(0);
          channel.postMessage({ kind: "pending", pending: 0 } satisfies Relay);
          void reopen();
        } else if (data.type === "pending") {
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
      appId,
      userId,
      declaration: openedWith,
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
    const result = await opening;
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
      return;
    }
    if (tables !== openedWith) {
      // A tab greeted while the worker opened.
      worker.postMessage({ type: "tables", declaration: tables } satisfies WorkerCommand);
    }
    if (access !== openedAccess) tellAccess();
    leader = true;
    setStatus("offline-ready");
    if (result.type === "opened") {
      sharedAlone = result.sharedAlone;
      if (result.loaded) nowReady();
    }
    if (shown) begin();
  }

  function tellAccess(): void {
    worker?.postMessage({ type: "access", access } satisfies WorkerCommand);
  }

  /** The leader's rounds begin. */
  function begin(): void {
    returnedAt = Date.now();
    void round();
    wantNotices(copyShown());
    if (tick) clearInterval(tick);
    tick = setInterval(() => {
      // A copy with no visible tab makes no exchange and holds no connection.
      const inView = copyShown();
      wantNotices(inView);
      // The cloud sends no second notice for a change that a failed round
      // missed, and none for a change this copy has not sent.
      if (inView && ((!covered && !sharedAlone) || !settled || pending > 0)) void round();
    }, roundEveryMs);
  }

  /** A person came back to this page or to another tab of the app. */
  function returned(): void {
    if (!keepsShared() || Date.now() - returnedAt < ONE_RETURN_MS) return;
    returnedAt = Date.now();
    if (leader) void freshRound();
    else if (shown && !closed) channel.postMessage({ kind: "returned" } satisfies Relay);
  }

  /** The entries of other people leave the copy that this tab's worker holds. */
  async function closeShared(): Promise<void> {
    if (leader && worker) await ask({ type: "session-ended", id: nextId++ });
  }

  async function localAnswer(request: OfflineRequest): Promise<OfflineAnswer | null> {
    if (ending) return null;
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

  /** Ask the tab that holds the copy for a round, and wait for its end. */
  function relaySync(): Promise<SyncOutcome | "not-leader"> {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (outcome: SyncOutcome | "not-leader") => {
        clearTimeout(timer);
        syncs.delete(id);
        resolve(outcome);
      };
      // A suspended tab never answers.
      let timer = setTimeout(() => finish("not-leader"), ACK_MS);
      syncs.set(id, (outcome) => {
        if (outcome !== null) return finish(outcome);
        clearTimeout(timer);
        timer = setTimeout(() => finish("not-leader"), SYNC_ANSWER_MS);
      });
      channel.postMessage({ kind: "sync-wanted", id } satisfies Relay);
    });
  }

  channel.onmessage = async (event: MessageEvent<Relay>) => {
    const msg = event.data;
    const fromLeader = ["pending", "status", "ready"].includes(msg.kind);
    if (!leader && fromLeader) opened.settle();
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
      if (!leader && status === "online-only" && !ending) setStatus("offline-ready");
      // A leader of an earlier release says nothing else.
      if (!leader && !keepsShared()) ready.settle();
    } else if (msg.kind === "status" && !leader) {
      if (!ending) setStatus(msg.status);
    } else if (msg.kind === "ready") {
      ready.settle();
    } else if (msg.kind === "entries") {
      entriesChanged();
    } else if (msg.kind === "returned") {
      if (leader) returned();
    } else if (msg.kind === "sync-wanted") {
      if (!leader) return;
      channel.postMessage({ kind: "sync-ack", id: msg.id } satisfies Relay);
      const outcome = await freshRound();
      if (closed) return;
      channel.postMessage({ kind: "sync-ended", id: msg.id, outcome } satisfies Relay);
    } else if (msg.kind === "sync-ack") {
      syncs.get(msg.id)?.(null);
    } else if (msg.kind === "sync-ended") {
      syncs.get(msg.id)?.(msg.outcome);
    } else if (msg.kind === "session-ended") {
      if (!leader || !keepsShared()) return;
      await closeShared();
      if (!closed) setStatus("signed-out");
    } else if (msg.kind === "wiped") {
      wiped = true;
      ready.settle();
      setStatus("online-only");
    } else if (msg.kind === "visible") {
      lastVisible = Date.now();
      wantNotices(true);
    } else if (msg.kind === "hello") {
      if (msg.declaration) learnTables(msg.declaration);
      if (!leader) return;
      channel.postMessage({ kind: "pending", pending } satisfies Relay);
      channel.postMessage({ kind: "status", status } satisfies Relay);
      if (answersAll) channel.postMessage({ kind: "ready" } satisfies Relay);
    } else if (msg.kind === "sign-out" && leader) {
      channel.postMessage({ kind: "sign-out-ack", id: msg.id } satisfies Relay);
      const result = await wipe(msg.discardPending, msg.leave === true);
      if (closed) return;
      channel.postMessage({ kind: "signed-out", id: msg.id, ...result } satisfies Relay);
    }
  };

  async function wipe(discardPending: boolean, leave: boolean): Promise<SignOutResult> {
    if (!worker) return { wiped: true, pending: 0 };
    const event = await ask({ type: "wipe", id: nextId++, discardPending, leave });
    // Another tab's sign-out, which this leader ran first, deleted the copy.
    if (wiped) return { wiped: true, pending: 0 };
    if (event.type !== "wiped") return { wiped: false, pending };
    if (event.failed) {
      // The deletion failed partway. A new worker opens what is left, so the
      // copy answers again and the app may ask for the sign-out again.
      await reopen();
      if (event.left) {
        await closeShared();
        setStatus("signed-out");
      }
      return resultOf(event);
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
    if (!event.wiped && event.outcome === "signed-out") setStatus("signed-out");
    return resultOf(event);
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
      returned();
    }
  };
  if (typeof window !== "undefined") {
    window.addEventListener("online", onOnline);
    window.addEventListener("focus", returned);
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
    if (closed || wiped || ended) return;
    // A sign-out since this tab opened deleted the copy; the next page load
    // opens it again.
    const wipes = await wipeCount(appId, userId).catch(() => wipesAtOpen);
    if (wipes > wipesAtOpen) {
      wiped = true;
      opened.settle();
      ready.settle();
      setStatus("online-only");
      return;
    }
    if (closed || ended) return;
    const released = new Promise<void>((resolve) => (release = resolve));
    await lead();
    if (leader) await released;
  });
  // A follower learns the copy is open from the leader's answer; until then
  // its calls go online.
  channel.postMessage({ kind: "hello", declaration } satisfies Relay);
  // A tab that holds the copy may say nothing, as one that the browser suspended
  // or one with an earlier release of this package.
  void later(RELAY_TIMEOUT_MS).then(() => {
    if (!leader) ready.settle();
  });

  const data: OfflineData = {
    async fetch(path, init) {
      if (!COPY_PATHS.test(path)) return online(path, init);
      const request = await toOfflineRequest(path, init);
      const answer = await localAnswer(request);
      if (answer) return toResponse(answer);
      const response = await online(path, init);
      // Several changes of a group in a row share one sync.
      if (response.ok && writes(request) && GROUP_LISTS.test(path) && keepsShared()) {
        soon(syncAnywhere);
      }
      return response;
    },
    get status() {
      return status;
    },
    get userId() {
      return ending ? null : userId;
    },
    pendingChanges: () => pending,
    get persisted() {
      return persisted;
    },
    sync: syncAnywhere,
    async signOut(opts = {}) {
      const discardPending = opts.discardPending === true;
      if (leader) return signOutAnswer(options, userId, await wipe(discardPending, true));
      if (wiped || status === "storage-unavailable") {
        return signOutAnswer(options, userId, { wiped: true, pending: 0 });
      }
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
        true,
      );
      if (result.wiped) {
        wiped = true;
        setStatus("online-only");
      }
      return signOutAnswer(options, userId, result);
    },
    close() {
      closed = true;
      if (roundTimer) clearTimeout(roundTimer);
      if (tick) clearInterval(tick);
      clearInterval(beat);
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onOnline);
        window.removeEventListener("focus", returned);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
      dropWorker("closed");
      abandonOpen?.();
      leader = false;
      status = "online-only";
      opened.settle();
      ready.settle();
      channel.close();
      release?.();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    ready: ready.settled,
    onEntries(listener) {
      entryListeners.add(listener);
      return () => entryListeners.delete(listener);
    },
  };

  return {
    data,
    show(answer) {
      if (answer !== undefined) {
        access = answer;
        accessAskedAt = Date.now();
        // A worker that is still opening hears of it after that.
        if (leader) tellAccess();
      }
      if (shown || closed) return;
      shown = true;
      askToPersist();
      if (leader) begin();
      // The tab that holds the copy brings what others changed, as on a return.
      else channel.postMessage({ kind: "returned" } satisfies Relay);
    },
    async end() {
      if (ending || closed) return;
      ending = true;
      if (keepsShared()) {
        channel.postMessage({ kind: "session-ended" } satisfies Relay);
        await Promise.race([opened.settled, later(END_WAIT_MS)]);
        await closeShared();
      }
      ended = true;
      if (closed) return;
      dropWorker("session ended");
      abandonOpen?.();
      leader = false;
      if (roundTimer) clearTimeout(roundTimer);
      if (tick) clearInterval(tick);
      clearInterval(beat);
      pending = 0;
      setStatus("signed-out");
      opened.settle();
      ready.settle();
      release?.();
      entriesChanged();
    },
  };
}
