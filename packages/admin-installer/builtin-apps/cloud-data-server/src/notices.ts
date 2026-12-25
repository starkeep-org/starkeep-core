/**
 * The change notice publisher (STA-353, plan section "D7. The publisher").
 *
 * A request collects its notices in a {@link NoticeBatch} while it runs. The
 * batch folds them to one notice per library, channel and kind, so an
 * exchange that applied a thousand rows sends one notice (R6). `handler` in
 * `api-handler.ts` publishes the batch after the route has its answer and
 * before the function returns, because a Lambda freezes after its response
 * (R10). Every write a notice announces has committed by then (R5).
 *
 * A publish that fails or takes longer than {@link PUBLISH_TIMEOUT_MS} logs
 * one `push-publish-failed` line and leaves the answer as it is: a lost
 * notice delays a change until the device's next catch-up exchange, at most
 * fifteen minutes later (R10, R12).
 *
 * A notice carries the four fields of `buildChangeNotice` and nothing else
 * (R1, ACCESS-418).
 *
 * ## Which writers send a notice (R9)
 *
 * - An exchange that applied rows sends a rows notice for its channel (R6).
 *   The archive triggers and the stamping of originals run inside that
 *   exchange, so its notice covers them.
 * - A successful write through `/data/*` or `/app-data/*` sends a rows notice
 *   for its channel (R7), on every branch. A scheduled job's run writes
 *   through the delegated branch, so it sends one too.
 * - An object that lands in the files bucket sends a bytes notice for its
 *   channel (R8), at most once every {@link BYTES_NOTICE_INTERVAL_MS} per
 *   library and channel on one instance. A device runs one more exchange a
 *   few seconds after a bytes notice's exchange, which fetches what the
 *   throttle held back.
 * - Deletions, storage class transitions and restores of objects send none:
 *   the exchange reports no change a device acts on at once, and the next
 *   catch-up brings them.
 * - Manager's data operations (delete-data, the old-layout move, migrations)
 *   and the daily availability reconcile send none. They run rarely and under
 *   the operator's eye, and a connected device sees their changes at its next
 *   catch-up exchange, within fifteen minutes.
 * - Public shares send none, because no exchange returns them.
 */
import { IoTDataPlaneClient, PublishCommand } from "@aws-sdk/client-iot-data-plane";
import {
  COMMON_DATA_KEY_PREFIX,
  DRIVE_CHANNEL_ID,
  buildChangeNotice,
  compareHLC,
  encodeChangeNotice,
  isNoticeChannelId,
  noticeTopic,
  serializeHLC,
  type ChangeNoticeKind,
  type HLCTimestamp,
} from "@starkeep/protocol-primitives";
import type { AppSyncableApplier } from "@starkeep/sync-engine";
import { LIBRARY_VIEWS_ROUTE } from "./library-views.js";
import { libraryOfStoredKey, type LibraryId } from "./request-scope.js";

/** The longest a request waits for its publishes (plan decision "Publisher uses the IoT data-plane SDK client with a 500 ms bound"). */
export const PUBLISH_TIMEOUT_MS = 500;

/** One folded notice: what the batch publishes for a library, channel and kind. */
export interface PendingNotice {
  libraryId: string;
  channelId: string;
  kind: ChangeNoticeKind;
  /** The highest stamp the request applied or wrote, or null. */
  hlc: HLCTimestamp | null;
  /** The node every folded change came from, or null when they differ or none named one. */
  origin: string | null;
}

/**
 * The notices one request collects. Adding the same library, channel and
 * kind twice keeps one notice with the higher stamp, and an origin only when
 * both name the same node.
 */
export class NoticeBatch {
  private readonly pending = new Map<string, PendingNotice>();

  /** Records a change: `hlc` and `origin` as {@link PendingNotice} states them. */
  add(
    libraryId: LibraryId,
    channelId: string,
    kind: ChangeNoticeKind,
    hlc: HLCTimestamp | null,
    origin: string | null,
  ): void {
    const key = `${libraryId}\u0000${channelId}\u0000${kind}`;
    const held = this.pending.get(key);
    if (!held) {
      this.pending.set(key, { libraryId, channelId, kind, hlc, origin });
      return;
    }
    if (hlc !== null && (held.hlc === null || compareHLC(hlc, held.hlc) > 0)) held.hlc = hlc;
    if (held.origin !== origin) held.origin = null;
  }

  /**
   * Records one row that an exchange applied. The row's author is the
   * notice's origin: that node already holds the row, so it may skip the
   * notice.
   */
  rowApplied(libraryId: LibraryId, channelId: string, stamp: HLCTimestamp): void {
    this.add(libraryId, channelId, "rows", stamp, stamp.nodeId);
  }

  private write: { libraryId: LibraryId; channelId: string; stamp: () => HLCTimestamp } | null =
    null;

  /**
   * Notes that the request may write on `channelId` of `libraryId`. The
   * notice joins the batch only when {@link settle} sees a 2xx answer, so a
   * refused write sends none. `stamp` gives the cloud clock's stamp after the
   * write.
   */
  expectWrite(libraryId: LibraryId, channelId: string, stamp: () => HLCTimestamp): void {
    this.write = { libraryId, channelId, stamp };
  }

  /** Adds the expected write's notice when the answer's status says it succeeded. */
  settle(statusCode: number): void {
    const write = this.write;
    this.write = null;
    if (!write || statusCode < 200 || statusCode >= 300) return;
    this.add(write.libraryId, write.channelId, "rows", write.stamp(), null);
  }

  get size(): number {
    return this.pending.size;
  }

  notices(): PendingNotice[] {
    return [...this.pending.values()];
  }
}

/** POST routes under `/data` and `/app-data` that write nothing. */
const POSTS_THAT_READ = new Set([
  "/data/records/changes",
  "/data/records/file-urls",
  "/app-data/file-urls",
  // Presigns an upload; the bytes' arrival sends its own notice, and the
  // index row arrives through the `/record` route.
  "/app-data/files/presign",
]);

/**
 * The channel whose rows notice a successful request sends, or null. One hook
 * asks this for all write routes. Every method but
 * GET and HEAD under `/data/` writes common records, labels or their
 * metadata, so it names Drive's channel; under `/app-data/` it writes the
 * app's own rows, so it names `appId`. A new write route under either prefix
 * sends its notice with no change here, and a spurious notice costs one
 * exchange.
 *
 * Public shares send none, because no exchange returns them, and the POST
 * routes that only read send none, because each page view calls them. The
 * requests below `/data/library-views` start and end views, or read through one,
 * and change no record.
 */
export function writeNoticeChannel(method: string, subPath: string, appId: string): string | null {
  if (method === "GET" || method === "HEAD" || POSTS_THAT_READ.has(subPath)) return null;
  if (subPath === "/data/public-shares" || subPath.startsWith("/data/public-shares/")) return null;
  if (subPath === LIBRARY_VIEWS_ROUTE || subPath.startsWith(`${LIBRARY_VIEWS_ROUTE}/`)) return null;
  if (subPath.startsWith("/data/")) return DRIVE_CHANNEL_ID;
  if (subPath.startsWith("/app-data/")) return appId;
  return null;
}

/**
 * `applier` with every other method as it is, calling `onChanged` with the HLC
 * of each row that an apply stored. A merged row has an HLC of the cloud, so
 * the device that sent the change does not skip the notice. An exchange on an
 * app's channel counts its applied rows this way, because the transport reports
 * no app rows to `onApplied`. An applier that reports no outcome counts every
 * row: a needless notice costs one exchange, a missing one a change's delay.
 */
export function countingApplier<T extends AppSyncableApplier>(
  applier: T,
  onChanged: (stamp: HLCTimestamp) => void,
): T {
  const apply: AppSyncableApplier["apply"] = async (entry, conditions, merge) => {
    const outcome = await applier.apply(entry, conditions, merge);
    if (!outcome || outcome.changes > 0) onChanged(outcome?.timestamp ?? entry.timestamp);
    return outcome;
  };
  return new Proxy(applier, {
    get(target, property) {
      if (property === "apply") return apply;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function"
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  });
}

/** The shortest time between two bytes notices for one library and channel on one instance. */
export const BYTES_NOTICE_INTERVAL_MS = 5_000;

/**
 * Admits at most one bytes notice per library and channel every
 * {@link BYTES_NOTICE_INTERVAL_MS} (plan decision "Bytes notices: a 5-second
 * cloud throttle and one trailing drain"). A bulk import lands one file per
 * S3 event, so a notice per file would cost one IoT message per file and
 * device.
 */
export class BytesNoticeThrottle {
  private readonly lastAdmittedMs = new Map<string, number>();

  admit(libraryId: string, channelId: string, nowMs: number): boolean {
    const key = `${libraryId}\u0000${channelId}`;
    const last = this.lastAdmittedMs.get(key);
    if (last !== undefined && nowMs - last < BYTES_NOTICE_INTERVAL_MS) return false;
    this.lastAdmittedMs.set(key, nowMs);
    // The map holds only open windows, so a long-lived instance stays small.
    if (this.lastAdmittedMs.size > 1_000) {
      for (const [k, at] of this.lastAdmittedMs) {
        if (nowMs - at >= BYTES_NOTICE_INTERVAL_MS) this.lastAdmittedMs.delete(k);
      }
    }
    return true;
  }
}

/**
 * The library and channel whose bytes notice an object's key names: Drive's
 * channel for `common-data/<user>/...`, the app's channel for
 * `apps/<appId>/<user>/syncable/...`, and null for any other key.
 */
export function bytesNoticeTarget(key: string): { libraryId: LibraryId; channelId: string } | null {
  const libraryId = libraryOfStoredKey(key);
  if (libraryId === null) return null;
  if (key.startsWith(COMMON_DATA_KEY_PREFIX)) return { libraryId, channelId: DRIVE_CHANNEL_ID };
  const appId = key.split("/")[1] ?? "";
  return isNoticeChannelId(appId) ? { libraryId, channelId: appId } : null;
}

/** Sends one notice's bytes to one topic. */
export type PublishNotice = (
  topic: string,
  payload: Uint8Array,
  signal: AbortSignal,
) => Promise<void>;

/**
 * Publishes every notice of `batch` in parallel and waits at most
 * `timeoutMs`. Never throws: a failure or a timeout logs one
 * `push-publish-failed` line for the request.
 */
export async function publishNotices(
  batch: NoticeBatch,
  options: {
    prefix: string;
    publish: PublishNotice;
    timeoutMs?: number;
    log?: (line: string) => void;
  },
): Promise<void> {
  const notices = batch.notices();
  if (notices.length === 0) return;
  const timeoutMs = options.timeoutMs ?? PUBLISH_TIMEOUT_MS;
  const log = options.log ?? ((line: string) => console.warn(line));
  const abort = new AbortController();
  const startedAt = Date.now();
  const sends = notices.map((n) =>
    options.publish(
      noticeTopic(options.prefix, n.libraryId, n.channelId),
      encodeChangeNotice(
        buildChangeNotice(n.kind, n.hlc === null ? null : serializeHLC(n.hlc), n.origin),
      ),
      abort.signal,
    ),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  const outcome = await Promise.race([Promise.allSettled(sends), timedOut]);
  clearTimeout(timer);
  if (outcome === "timeout") {
    abort.abort();
    log(
      JSON.stringify({
        event: "push-publish-failed",
        reason: "timeout",
        notices: notices.length,
        durationMs: Date.now() - startedAt,
      }),
    );
    return;
  }
  const failures = outcome.filter((r): r is PromiseRejectedResult => r.status === "rejected");
  if (failures.length > 0) {
    log(
      JSON.stringify({
        event: "push-publish-failed",
        reason: String((failures[0]!.reason as Error)?.message ?? failures[0]!.reason),
        failed: failures.length,
        notices: notices.length,
        durationMs: Date.now() - startedAt,
      }),
    );
  }
}

let iotClient: { endpoint: string; client: IoTDataPlaneClient } | null = null;

/**
 * Publishes through IoT Core's data plane at `endpoint` (the account's
 * `iot:Data-ATS` host), QoS 1 and never retained, under the function's own
 * role, whose broker-power policy grants `iot:Publish` on this deployment's
 * topics only (R22).
 */
export function iotPublisher(endpoint: string): PublishNotice {
  if (!iotClient || iotClient.endpoint !== endpoint) {
    iotClient = {
      endpoint,
      client: new IoTDataPlaneClient({ endpoint: `https://${endpoint}` }),
    };
  }
  const client = iotClient.client;
  return async (topic, payload, signal) => {
    await client.send(new PublishCommand({ topic, qos: 1, payload }), { abortSignal: signal });
  };
}
