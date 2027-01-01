/**
 * The dedicated worker's side of the offline copy (STA-95): the browser node
 * and the commands the page sends it. The worker entry (`worker.ts`) serves
 * it; a browser test's worker entry serves it with a test seam.
 *
 * Only a dedicated worker can hold the origin-private file system's
 * synchronous access handles, so the replica lives here. The leader tab starts
 * the worker; other tabs reach it through the leader (`client.ts`).
 *
 * The pool's directory is named for the app and the member, so another
 * member's copy on the same browser never opens beside this one (option 6A),
 * and a sign-out deletes this member's copy alone.
 *
 * ## Change notices
 *
 * While the leader tab asks for them, the worker holds the copy's notice
 * connection (STA-353): it asks the ticket route through
 * the browser branch, signed with the copy's key, subscribes to Drive's
 * channel and the app's own, and asks the leader tab for a round on each
 * notice and each catch-up. The leader runs the round, so each round still
 * refreshes the app's access and reports the copy's status. A ticket route
 * that answers 404, as a cloud without notices does, or 403, as a cloud from
 * before notices does on this branch, means no notices; the connection asks
 * again after fifteen minutes. The worker skips a notice of this copy's own
 * exchange, and damps bytes notices as a computer does (`BytesDrainScheduler`).
 */
import {
  createWasmSqliteDriver,
  loadSqliteWasm,
  openSahPool,
  type SahPool,
} from "@starkeep/storage-sqlite/browser";
import type { AppSyncableDeclaration } from "@starkeep/storage-sqlite";
import { answerFromReplica, type OfflineAnswer, type OfflineRequest } from "./handler.js";
import { writes } from "./writes.js";
import {
  deleteKey,
  exchangeHeaders,
  loadOrCreateKey,
  REGISTER_TIMEOUT_MS,
  registerKey,
  saveKeyId,
  type StoredBrowserKey,
} from "./key.js";
import {
  BytesDrainScheduler,
  DRIVE_CHANNEL_ID,
  NoticeConnection,
  PUSH_TICKET_ROUTE,
  parseAppAccess,
  type PushTicketResponse,
} from "@starkeep/protocol-primitives";
import { endSession, type SessionEnd } from "./sign-out.js";
import { markWiped, type SyncUpstream } from "./store.js";
import { createBrowserNode, mayUseCommonData, syncBothChannels, type BrowserNode } from "./node.js";
import { readFact, writeFact } from "./sql.js";

/** What the page sends the worker. */
export type WorkerCommand =
  | {
      type: "open";
      appId: string;
      userId: string;
      declaration: AppSyncableDeclaration;
      /**
       * The session probe's answer, whose `grants` and `labelKeys` are the
       * app's installed access. Without them, the copy uses the last access
       * it learned, or sends the common-record routes online.
       */
      access?: unknown;
      /** Where the copy syncs: both channels' exchanges and the key routes. */
      upstream: SyncUpstream;
      /** Test seam: keep the replica in memory. */
      memory?: boolean;
      /** Test seams of the notice connection; see `OpenOfflineDataOptions`. */
      notices?: { brokerUrl?: string; random?: number };
    }
  | { type: "request"; id: number; request: OfflineRequest }
  | { type: "sync"; id: number }
  /** A newer probe answer: later writes are checked against its access. */
  | { type: "access"; access: unknown }
  /** The tables of every version of the app that a tab has open. */
  | { type: "tables"; declaration: AppSyncableDeclaration }
  /** `leave`: end the app's session too, before the copy goes. */
  | { type: "wipe"; id: number; discardPending: boolean; leave: boolean }
  /** The app's server named another person or nobody: shared entries leave the copy. */
  | { type: "session-ended"; id: number }
  /** Hold the notice connection, or close it, as the copy's tabs show or hide. */
  | { type: "notices"; on: boolean }
  /** The round a `round-wanted` asked for ended. */
  | { type: "round-done"; id: number };

/** What the worker answers. */
export type WorkerEvent =
  /**
   * `loaded`: the copy answers every table, also those that the app's users keep
   * together. `sharedAlone`: as in the event of this name.
   */
  | {
      type: "opened";
      storage: "persistent" | "memory";
      loaded: boolean;
      sharedAlone: boolean;
    }
  /**
   * The open failed. `storage`: the browser refused the file system on every
   * try, as some private windows do.
   */
  | { type: "failed"; error: string; reason?: "storage" }
  | { type: "answer"; id: number; answer: OfflineAnswer | null }
  | { type: "synced"; id: number; outcome: SyncOutcome }
  | { type: "session-ended"; id: number }
  /**
   * `failed`: the deletion itself failed, as when the browser refuses to
   * delete the pool, and the copy may be partly deleted. The worker holds no
   * copy afterwards; the page starts a new worker, which opens what is left.
   */
  | {
      type: "wiped";
      id: number;
      wiped: boolean;
      pending: number;
      failed?: string;
      /** The app's session ended. */
      left?: SessionEnd;
      /** Nothing was deleted, because the app's session could not end. */
      refused?: "no-connection";
      /** How the last round before the answer ended, when one ran. */
      outcome?: SyncOutcome;
    }
  | { type: "pending"; pending: number }
  /** A shared entry, a right, a name or the list of refused changes differs from before. */
  | { type: "entries-changed"; loaded: boolean }
  /** Whether the copy holds entries that the app's users keep together, and nothing else. */
  | { type: "shared-alone"; alone: boolean }
  /** Entries that had to leave could not, so the worker deleted the copy and holds none. */
  | { type: "removed" }
  /** A notice or a catch-up asks the leader for a round; the leader answers `round-done`. */
  | { type: "round-wanted"; id: number }
  /** The channels the notice connection covers now; empty when it covers none. */
  | { type: "notice-coverage"; channels: string[] };

/**
 * How a round ended. `signed-out`: the cloud no longer knows the member's
 * session (401), or the browser's session belongs to another member (409).
 * `refused`: the cloud knows the member and refused the copy's
 * changes (403), as it refuses a push that the app's access forbids; signing
 * in again changes nothing.
 */
export type SyncOutcome =
  | "complete"
  | "partial"
  | "offline"
  | "signed-out"
  | "refused"
  /** The cloud runs another sync version than this copy of the app (SYNC-085). */
  | "update-required"
  | "failed";

const PENDING_KEY = "pending_writes";

interface Open {
  node: BrowserNode;
  appId: string;
  userId: string;
  key: StoredBrowserKey;
  sessionBase: string;
  /** The origin the copy syncs with, which also answers the ticket route. */
  origin: string;
  remove: (() => Promise<void>) | null;
  notices: Extract<WorkerCommand, { type: "open" }>["notices"];
}

/** Opens the member's pool in the origin-private file system. */
export type PoolOpener = (directory: string) => Promise<Pick<SahPool, "driver" | "remove">>;

export interface OfflineCopySeams {
  /** Test seam: open the pool another way, as with a removal that fails. */
  openPool?: PoolOpener;
  /** Test seam: how long an exchange may wait for the cloud's answer. */
  exchangeTimeoutMs?: number;
  /** Test seam: how long a key registration may wait for the app's server. */
  registerTimeoutMs?: number;
  /** Test seam: how long a sign-out's rounds may run before the sign-out answers. */
  wipeDeadlineMs?: number;
}

/**
 * How long an exchange waits for the cloud. The cloud's gateway and CDN end a
 * request after 30 seconds, so a request still open after a minute crossed a
 * network that dropped it without a word. Without a limit, such a request
 * holds every later round, and a sign-out waits on it.
 */
const EXCHANGE_TIMEOUT_MS = 60_000;

/**
 * How long a sign-out's rounds may run before the sign-out answers. The answer
 * is final: a sign-out that answers `wiped: false` deletes nothing later, even
 * when its rounds finish afterwards, so no tab hears that a copy stayed that
 * then disappears.
 */
const WIPE_DEADLINE_MS = 30_000;

/** The browser refused the origin-private file system on every try. */
class StorageRefused extends Error {}

let open: Open | null = null;
let syncing: Promise<SyncOutcome> | null = null;
let openPool: PoolOpener = openSahPool;
let exchangeTimeoutMs = EXCHANGE_TIMEOUT_MS;
let registerTimeoutMs = REGISTER_TIMEOUT_MS;
let wipeDeadlineMs = WIPE_DEADLINE_MS;
/** The sign-outs under way, one after another: a second one waits for the first. */
let wipes: Promise<unknown> = Promise.resolve();
/** Settles when the app's server answered a sign-out and the copy went or stays. */
let leaving: Promise<void> | null = null;

function post(event: WorkerEvent): void {
  (self as unknown as Worker).postMessage(event);
}

/** The waiting changes of own rows and common records. */
function ownPending(node: BrowserNode): number {
  return Number(readFact(node.adapter.getRawDatabase(), PENDING_KEY) ?? "0");
}

/** Every waiting change. A shared entry counts once, however often it changed. */
function pending(node: BrowserNode): number {
  return ownPending(node) + (node.shared?.waiting() ?? 0);
}

function setOwnPending(node: BrowserNode, value: number): void {
  writeFact(node.adapter.getRawDatabase(), PENDING_KEY, String(value));
  post({ type: "pending", pending: pending(node) });
}

async function openNode(cmd: Extract<WorkerCommand, { type: "open" }>): Promise<void> {
  const directory = `/starkeep/${cmd.appId}/${cmd.userId}`;
  let driver;
  let remove: Open["remove"] = null;
  let storage: "persistent" | "memory" = "persistent";
  if (cmd.memory) {
    driver = createWasmSqliteDriver(await loadSqliteWasm());
    storage = "memory";
  } else {
    // The previous leader's worker releases its handles as it ends, which
    // takes the browser a moment (81 to 162 ms in the spike), so a new leader
    // retries for a few seconds before it gives up on the file system.
    let pool;
    for (let attempt = 1; ; attempt++) {
      try {
        pool = await openPool(directory);
        break;
      } catch (err) {
        if (attempt >= 30) {
          throw new StorageRefused(err instanceof Error ? err.message : String(err));
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    driver = pool.driver;
    remove = () => pool.remove();
  }
  const path = storage === "memory" ? ":memory:" : "/replica.sqlite3";
  // The first round registers the key, so a copy opens with no network.
  const key = await loadOrCreateKey(cmd.appId, cmd.userId);
  const access = parseAppAccess(cmd.access);
  const node = await createBrowserNode({
    driver,
    path,
    appId: cmd.appId,
    declaration: cmd.declaration,
    userId: cmd.userId,
    cloudOrigin: cmd.upstream.origin,
    fetch: async (input, init) => {
      const signal = AbortSignal.timeout(exchangeTimeoutMs);
      try {
        return await fetch(input, { ...init, signal });
      } catch (err) {
        // Each engine rejects a fetch its signal ended with its own error,
        // and WebKit's is no TimeoutError, so the timeout names itself.
        if (!signal.aborted) throw err;
        throw new DOMException("The cloud did not answer the exchange in time.", "TimeoutError");
      }
    },
    ...(access ? { access } : {}),
    onSharedChange: () => {
      if (!open) return;
      post({ type: "entries-changed", loaded: loaded(open.node) });
      post({ type: "pending", pending: pending(open.node) });
    },
    sign: (channel, signedPath, body) =>
      exchangeHeaders({ key, channel, appId: cmd.appId, path: signedPath, body }),
  });
  open = {
    node,
    appId: cmd.appId,
    userId: cmd.userId,
    key,
    sessionBase: cmd.upstream.sessionBase,
    origin: cmd.upstream.origin,
    remove,
    notices: cmd.notices,
  };
  post({ type: "opened", storage, loaded: loaded(node), sharedAlone: sharedAlone(node) });
  post({ type: "pending", pending: pending(node) });
}

const loaded = ({ shared }: BrowserNode) => shared?.loaded() ?? true;

const sharedAlone = (node: BrowserNode) =>
  node.shared !== null && node.view === null && !mayUseCommonData(node);

function outcomeOf(err: unknown): SyncOutcome {
  if ((err as { name?: unknown } | null)?.name === "SyncVersionMismatchError") {
    return "update-required";
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/ 401 /.test(message)) return "signed-out";
  if (/ 403 /.test(message)) return "refused";
  // A network error, or an exchange the cloud did not answer in time.
  if (
    err instanceof TypeError ||
    (err as { name?: unknown } | null)?.name === "TimeoutError" ||
    /Failed to fetch|NetworkError|Load failed/i.test(message)
  ) {
    return "offline";
  }
  return "failed";
}

/** The key registration under way, which a round and a ticket request share. */
let registering: Promise<"registered" | "signed-out" | "offline"> | null = null;

/**
 * Register the key, and remember its id. A signed-out member's registration
 * is refused; one with no answer within the limit counts as offline, so a
 * hung registration never reads as a sign-out. A round and a ticket request
 * that need the key at the same time share one registration.
 */
function register(current: Open): Promise<"registered" | "signed-out" | "offline"> {
  registering ??= (async () => {
    try {
      const result = await registerKey(
        current.sessionBase,
        current.userId,
        current.key,
        fetch,
        registerTimeoutMs,
      );
      if (result.status !== "registered") return result.status;
      await saveKeyId(current.appId, current.userId, current.key, result.keyId);
      return "registered";
    } finally {
      registering = null;
    }
  })();
  return registering;
}

/** One round on both channels, after the key's registration when it has none. */
async function syncOnce(): Promise<SyncOutcome> {
  if (!open) return "failed";
  const current = open;
  const { node } = current;
  if (syncing) return syncing;
  const hadKey = Boolean(current.key.keyId);
  /** Whether the app's server confirmed the session in this sync, by a registration. */
  let confirmed = false;
  const round = async (): Promise<SyncOutcome> => {
    try {
      // A key with no id registers first, as on the first round of a copy
      // opened with no network.
      if (!current.key.keyId) {
        const registered = await register(current);
        if (registered !== "registered") return registered;
        confirmed = true;
      }
      const round = await syncBothChannels(node, ownPending(node));
      const { sent, complete, driveError, sharedError } = round;
      // Writes made during the round stay counted.
      if (sent > 0) setOwnPending(node, Math.max(0, ownPending(node) - sent));
      if (driveError !== undefined) return outcomeOf(driveError);
      if (sharedError !== undefined) return outcomeOf(sharedError);
      return complete ? "complete" : "partial";
    } catch (err) {
      return outcomeOf(err);
    }
  };
  syncing = (async () => {
    try {
      let outcome = await round();
      // The cloud forgets a key no exchange used for 30 days (ACCESS-245), and
      // answers 401; registering it again renews it. A key this round just
      // registered, or failed to, needs no second try.
      if (outcome === "signed-out" && hadKey) {
        const again = await register(current).catch(outcomeOf);
        if (again === "registered") {
          confirmed = true;
          outcome = await round();
        } else outcome = again;
      }
      // Only the app's server says that a session ended. It has just confirmed this one,
      // so a 401 has another reason, such as a server of the cloud that cannot read the
      // sign-in service's keys, and the next sync asks again (ACCESS-1248).
      if (outcome === "signed-out" && confirmed) outcome = "failed";
      return await ended(current, outcome);
    } finally {
      syncing = null;
      // An answer can end a waiting change without another difference.
      if (open === current) post({ type: "pending", pending: pending(node) });
    }
  })();
  return syncing;
}

/**
 * What a round's end means for the shared entries. Without a session of this
 * copy's person, the entries of other people leave. When entries that had to leave
 * could not, as on a full disk, the whole copy goes, and the next one loads what
 * the cloud holds.
 */
async function ended(current: Open, outcome: SyncOutcome): Promise<SyncOutcome> {
  if (outcome === "signed-out") closeShared(current);
  if (open === current && current.node.shared?.removalFailed) {
    await removeCopy(current);
    post({ type: "removed" });
  }
  return outcome;
}

function closeShared({ node }: Open): void {
  try {
    node.shared?.close();
  } catch (err) {
    console.error("[offline] the shared entries could not leave the copy:", err);
  }
}

/** Close the copy and delete its files. The key stays. */
async function removeCopy(current: Open): Promise<void> {
  dropNotices();
  open = null;
  await current.node.close();
  if (current.remove) await current.remove();
}

/**
 * A notice ticket through the browser branch, signed as an exchange is, for
 * the path `/push/ticket`. Null when the cloud offers no notices: a 404 from a
 * cloud without them, or a 403 from a cloud from before them, whose browser
 * branch admits the exchange alone. Throws on any other
 * failure, so the connection backs off.
 */
async function requestTicket(
  current: Open,
  channels: string[],
): Promise<PushTicketResponse | null> {
  if (!current.key.keyId) {
    const registered = await register(current);
    if (registered !== "registered")
      throw new Error(`the copy's key is not registered: ${registered}`);
  }
  const body = JSON.stringify({ channels });
  const headers = await exchangeHeaders({
    key: current.key,
    channel: current.appId,
    appId: current.appId,
    path: PUSH_TICKET_ROUTE,
    body,
  });
  const res = await fetch(`${current.origin}/apps/${current.appId}${PUSH_TICKET_ROUTE}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
    signal: AbortSignal.timeout(exchangeTimeoutMs),
  });
  if (res.status === 403 || res.status === 404) return null;
  if (!res.ok) throw new Error(`the ticket route answered ${res.status}`);
  return (await res.json()) as PushTicketResponse;
}

let notices: NoticeConnection | null = null;
let bytesRounds: BytesDrainScheduler | null = null;
let noticesOn = false;
let nextRound = 1;
/** The rounds this worker asked the leader for, until the leader answers. */
const roundsWanted = new Map<number, () => void>();

/** Ask the leader for a round; resolves when that round ended. */
function wantRound(): Promise<void> {
  const id = nextRound++;
  return new Promise((resolve) => {
    roundsWanted.set(id, resolve);
    post({ type: "round-wanted", id });
  });
}

/** Open or close the notice connection of the open copy. */
function setNotices(on: boolean): void {
  noticesOn = on && open !== null;
  if (!noticesOn) {
    notices?.stop();
    bytesRounds?.stop();
    for (const resolve of roundsWanted.values()) resolve();
    roundsWanted.clear();
    return;
  }
  const current = open!;
  if (!notices) {
    const seams = current.notices ?? {};
    bytesRounds = new BytesDrainScheduler({
      drain: wantRound,
      active: () => noticesOn && open === current,
    });
    notices = new NoticeConnection({
      requestTicket: (channels) => requestTicket(current, channels),
      channels: () => [DRIVE_CHANNEL_ID, current.appId],
      onNotice: (_channel, notice) => {
        // This copy's own exchange made the change, so the copy holds it.
        if (notice.origin !== null && notice.origin === current.node.nodeId) return;
        if (notice.kind === "bytes") bytesRounds?.onBytesNotice();
        else void wantRound();
      },
      onCatchUp: () => void wantRound(),
      onCoverage: (channels) => post({ type: "notice-coverage", channels }),
      ...(seams.brokerUrl !== undefined
        ? { brokerUrl: (endpoint: string) => seams.brokerUrl!.replace("{endpoint}", endpoint) }
        : {}),
      ...(seams.random !== undefined ? { random: () => seams.random! } : {}),
    });
  }
  notices.start();
}

/** Close the notice connection for good, as before the copy closes. */
function dropNotices(): void {
  setNotices(false);
  notices = null;
  bytesRounds = null;
}

type WipeResult = Omit<Extract<WorkerEvent, { type: "wiped" }>, "type" | "id">;

async function wipe(discardPending: boolean, leave: boolean): Promise<WipeResult> {
  const current = open;
  if (!current) return { wiped: true, pending: 0 };
  let waiting = 0;
  let left: SessionEnd | null = null;
  let stay = () => {};
  let last: SyncOutcome | undefined;
  const refusals = () => current.node.shared?.refusals() ?? [];
  try {
    const known = new Set(refusals());
    const rounds = (async () => {
      last = await syncOnce();
      // A write that landed during the round, as from another tab, missed its
      // push and stays counted; one more round sends it.
      if (last === "complete" && pending(current.node) > 0) last = await syncOnce();
    })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // At the deadline the rounds keep running, and their outcome no longer
    // matters to this sign-out. A copy with no waiting change goes anyway,
    // because the cloud holds everything in it.
    await Promise.race([rounds, new Promise((r) => (timer = setTimeout(r, wipeDeadlineMs)))]);
    clearTimeout(timer);
    waiting = pending(current.node);
    // A change that these rounds lost stands only on the copy's list, and the person has
    // not read it there. An address move asks nobody, so it counts the waiting changes alone.
    const unread = leave ? refusals().filter((id) => !known.has(id)).length : 0;
    if (waiting + unread > 0 && !discardPending) {
      return {
        wiped: false,
        pending: waiting + unread,
        ...(leave && last === "offline" ? { refused: "no-connection" as const } : {}),
        ...(last ? { outcome: last } : {}),
      };
    }
    // A sync without an answer does not decide here: while the sign-in service is silent,
    // the app's server can still end the session.
    if (leave) {
      // A change that came now would go with the copy after the page showed it as done.
      leaving = new Promise((resolve) => (stay = resolve));
      left = await endSession(current.sessionBase, current.userId);
      if (!left) {
        return {
          wiped: false,
          pending: waiting,
          refused: "no-connection",
          ...(last ? { outcome: last } : {}),
        };
      }
    }
    await removeCopy(current);
    await deleteKey(current.appId, current.userId);
    await markWiped(current.appId, current.userId);
    return { wiped: true, pending: waiting, ...(left ? { left } : {}) };
  } catch (err) {
    // Answer, or the page's sign-out never returns.
    dropNotices();
    open = null;
    return {
      wiped: false,
      pending: waiting,
      failed: err instanceof Error ? err.message : String(err),
      ...(left ? { left } : {}),
    };
  } finally {
    leaving = null;
    stay();
  }
}

/** Answers the page's commands in this worker. Call once, from the worker's entry. */
export function serveOfflineCopy(seams: OfflineCopySeams = {}): void {
  openPool = seams.openPool ?? openSahPool;
  exchangeTimeoutMs = seams.exchangeTimeoutMs ?? EXCHANGE_TIMEOUT_MS;
  registerTimeoutMs = seams.registerTimeoutMs ?? REGISTER_TIMEOUT_MS;
  wipeDeadlineMs = seams.wipeDeadlineMs ?? WIPE_DEADLINE_MS;
  self.onmessage = onCommand;
}

async function onCommand(event: MessageEvent<WorkerCommand>): Promise<void> {
  const cmd = event.data;
  try {
    switch (cmd.type) {
      case "open":
        await openNode(cmd);
        return;
      case "request": {
        if (leaving && writes(cmd.request)) await leaving;
        if (!open) return post({ type: "answer", id: cmd.id, answer: null });
        const shared = await open.node.shared?.answer(cmd.request);
        if (shared) return post({ type: "answer", id: cmd.id, answer: shared });
        const answer = await answerFromReplica(
          open.node.view,
          cmd.request,
          open.node.commonRecords,
        );
        if (answer && writes(cmd.request) && answer.status < 300) {
          setOwnPending(open.node, ownPending(open.node) + 1);
        }
        return post({ type: "answer", id: cmd.id, answer });
      }
      case "sync":
        return post({ type: "synced", id: cmd.id, outcome: await syncOnce() });
      case "session-ended":
        if (open) await ended(open, "signed-out");
        return post({ type: "session-ended", id: cmd.id });
      case "access": {
        const access = parseAppAccess(cmd.access);
        if (open && access) {
          open.node.setAccess(access);
          post({ type: "shared-alone", alone: sharedAlone(open.node) });
        }
        return;
      }
      case "tables":
        await open?.node.addTables(cmd.declaration);
        if (open) post({ type: "shared-alone", alone: sharedAlone(open.node) });
        return;
      case "notices":
        setNotices(cmd.on);
        return;
      case "round-done":
        roundsWanted.get(cmd.id)?.();
        roundsWanted.delete(cmd.id);
        return;
      case "wipe": {
        // Two tabs' sign-outs never delete the copy twice; the second finds it gone.
        const run = wipes.then(() => wipe(cmd.discardPending, cmd.leave));
        wipes = run.catch(() => {});
        return post({ type: "wiped", id: cmd.id, ...(await run) });
      }
    }
  } catch (err) {
    if (cmd.type === "open") {
      return post({
        type: "failed",
        error: err instanceof Error ? err.message : String(err),
        ...(err instanceof StorageRefused ? { reason: "storage" as const } : {}),
      });
    }
    // Every command with an id gets its answer, or the page waits forever.
    if (cmd.type === "request") return post({ type: "answer", id: cmd.id, answer: null });
    if (cmd.type === "sync") return post({ type: "synced", id: cmd.id, outcome: "failed" });
    throw err;
  }
}
