/**
 * The warm and cold durations of the cloud data server's invocations, read
 * from its CloudWatch log group (STA-353, owner question A171).
 *
 * Lambda ends each invocation's log with a REPORT line that holds the
 * invocation's duration and, after a cold start, its init duration. The
 * handler writes one structured line per sync exchange (`sync-exchange`) and
 * per S3 invocation (`s3-availability`), and Node's runtime prefixes every
 * such line with the request id, so the request id pairs a REPORT line with
 * the kind of work the invocation did. The `s3-availability` kind counts only
 * the invocations through the alias `notices`, the landed objects' path. A
 * later concurrency model reads the summary that the tier-3 journey writes
 * to the run's output. The summary
 * covers the whole journey from its start, so it holds the cold starts that
 * follow the install, and not only those that the duration step's own
 * uploads happen to cause.
 */
import { CloudWatchLogsClient, FilterLogEventsCommand } from "@aws-sdk/client-cloudwatch-logs";

/** The invocation kinds the summary tells apart. */
export type InvocationKind = "s3-availability" | "sync-exchange";

export interface InvocationDuration {
  readonly kind: InvocationKind;
  readonly durationMs: number;
  /** The cold start's init duration, or null for a warm invocation. */
  readonly initMs: number | null;
}

export interface DurationStats {
  readonly count: number;
  readonly minMs: number;
  readonly medianMs: number;
  readonly maxMs: number;
}

export interface KindSummary {
  readonly warm: DurationStats | null;
  /** The invocation's duration after a cold start, without the init. */
  readonly cold: DurationStats | null;
  readonly init: DurationStats | null;
}

export type DurationSummary = Record<InvocationKind, KindSummary>;

const REPORT_RE =
  /^REPORT RequestId: (\S+)\s+Duration: ([\d.]+) ms(?:.*?Init Duration: ([\d.]+) ms)?/;
const KIND_RE = /"event":"(s3-availability|sync-exchange)"/;
// Node's text log format: `<time>\t<request id>\t<level>\t<message>`.
const PREFIXED_RE = /^\S+\t([0-9a-f-]{36})\t[A-Z]+\t/;

/** Pairs each REPORT line with the kind its invocation logged; drops the rest. */
export function invocationDurations(messages: readonly string[]): InvocationDuration[] {
  const kinds = new Map<string, InvocationKind>();
  const reports: Array<{ id: string; durationMs: number; initMs: number | null }> = [];
  for (const message of messages) {
    const report = REPORT_RE.exec(message);
    if (report) {
      reports.push({
        id: report[1]!,
        durationMs: Number(report[2]),
        initMs: report[3] === undefined ? null : Number(report[3]),
      });
      continue;
    }
    const prefixed = PREFIXED_RE.exec(message);
    const kind = KIND_RE.exec(message);
    if (!prefixed || !kind) continue;
    // Only a landed object's event comes through the alias `notices`. An
    // inventory report or an archive event invokes the function itself and
    // takes far longer, so it would distort the S3 path's durations.
    if (kind[1] === "s3-availability" && s3Qualifier(message) !== "notices") continue;
    kinds.set(prefixed[1]!, kind[1] as InvocationKind);
  }
  return reports.flatMap((r) => {
    const kind = kinds.get(r.id);
    return kind ? [{ kind, durationMs: r.durationMs, initMs: r.initMs }] : [];
  });
}

/** The memory in MB of each invocation: the most that its container has used so far. */
export function memoryUsed(messages: readonly string[]): number[] {
  return messages.flatMap((message) => {
    const used = REPORT_RE.test(message) && /Max Memory Used: (\d+) MB/.exec(message);
    return used ? [Number(used[1])] : [];
  });
}

/** A line of the log group, with the stream that holds it. One container writes each stream. */
export interface LogLine {
  readonly message: string;
  readonly stream: string;
  readonly atMs: number;
}

/** What the log says of one request to the function. */
export interface MemoryUse {
  /** The most that the container has used so far. */
  readonly mb: number;
  readonly container: string;
  /** Why Lambda ended the invocation, such as `Runtime.OutOfMemory`. */
  readonly failure?: string;
}

const START_RE = /^START RequestId: (\S+)/;
const FAILURE_RE = /Status: (\w+)(?:\s+Error Type: (\S+))?/;

/**
 * The memory of the invocation that served each of the requests, in their order.
 * The requests ran one after the other, so an invocation belongs to the request
 * during which it started. A request that never reached the function has none.
 */
export function memoryOfRequests(
  requests: readonly { readonly at: string; readonly ms: number }[],
  lines: readonly LogLine[],
): (MemoryUse | undefined)[] {
  const uses = new Map<string, MemoryUse>();
  const exchanges = new Set<string>();
  for (const { message, stream } of lines) {
    const id = REPORT_RE.exec(message)?.[1];
    const exchange = message.includes('"event":"sync-exchange"') && PREFIXED_RE.exec(message)?.[1];
    if (exchange) exchanges.add(exchange);
    const [mb] = memoryUsed([message]);
    if (!id || mb === undefined) continue;
    const failed = FAILURE_RE.exec(message);
    uses.set(id, {
      mb,
      container: stream,
      ...(failed ? { failure: failed[2] ?? failed[1]! } : {}),
    });
  }
  const starts = lines.flatMap(({ message, atMs }) => {
    const id = START_RE.exec(message)?.[1];
    return id ? [{ id, atMs }] : [];
  });
  return requests.map(({ at, ms }) => {
    const from = Date.parse(at);
    const during = starts.filter(({ atMs }) => atMs >= from && atMs <= from + ms);
    // A failed exchange logs no line of its own. Other work seldom starts meanwhile.
    const own = during.find(({ id }) => exchanges.has(id)) ?? during[0];
    return own && uses.get(own.id);
  });
}

function stats(values: number[]): DurationStats | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return { count: sorted.length, minMs: sorted[0]!, medianMs: median, maxMs: sorted.at(-1)! };
}

/** Warm, cold and init durations per kind. */
export function summarizeDurations(durations: readonly InvocationDuration[]): DurationSummary {
  const of = (kind: InvocationKind): KindSummary => {
    const mine = durations.filter((d) => d.kind === kind);
    return {
      warm: stats(mine.filter((d) => d.initMs === null).map((d) => d.durationMs)),
      cold: stats(mine.filter((d) => d.initMs !== null).map((d) => d.durationMs)),
      init: stats(mine.flatMap((d) => (d.initMs === null ? [] : [d.initMs]))),
    };
  };
  return { "s3-availability": of("s3-availability"), "sync-exchange": of("sync-exchange") };
}

/**
 * Warm, cold and init durations of the exchanges that one signed-in device
 * made on one app's channel, without any other device's exchanges.
 */
export function deviceExchangeDurations(
  messages: readonly string[],
  of: { readonly appId: string; readonly userId: string },
): KindSummary {
  const own = messages.filter(
    (m) =>
      REPORT_RE.test(m) ||
      (m.includes('"event":"sync-exchange"') &&
        m.includes(`"appId":"${of.appId}"`) &&
        m.includes(`"device":"${of.userId}"`)),
  );
  return summarizeDurations(invocationDurations(own))["sync-exchange"];
}

/**
 * The S3 invocations per alias that S3 invoked, from the `qualifier` of each
 * `s3-availability` line: `notices` for a landed object on a deployment with
 * notices, `unqualified` for an event that invoked the function itself.
 */
export function s3InvocationsByQualifier(messages: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const message of messages) {
    if (!PREFIXED_RE.test(message) || !message.includes('"event":"s3-availability"')) continue;
    const qualifier = s3Qualifier(message);
    if (qualifier === undefined) continue;
    const key = qualifier ?? "unqualified";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** The `qualifier` of an `s3-availability` line, null for none, or undefined for an unreadable line. */
function s3Qualifier(message: string): string | null | undefined {
  try {
    const { qualifier } = JSON.parse(message.slice(message.indexOf("{"))) as {
      qualifier?: unknown;
    };
    return typeof qualifier === "string" ? qualifier : null;
  } catch {
    return undefined;
  }
}

/**
 * The `[tier3] lambda-durations` line's fields: the window's bounds in epoch
 * milliseconds, the paired invocations, the S3 invocations per alias, and the
 * warm, cold and init durations of each kind kept apart.
 */
export type DurationLine = {
  readonly fromMs: number;
  readonly toMs: number;
  readonly invocations: number;
  readonly s3Via: Record<string, number>;
} & DurationSummary;

/** The duration line of the messages that `readInvocationMessages` read between the two times. */
export function durationLine(
  messages: readonly string[],
  fromMs: number,
  toMs: number,
): DurationLine {
  const durations = invocationDurations(messages);
  return {
    fromMs,
    toMs,
    invocations: durations.length,
    s3Via: s3InvocationsByQualifier(messages),
    ...summarizeDurations(durations),
  };
}

/**
 * Whether the messages show a paired invocation of each kind and an S3
 * invocation through the alias `notices`: CloudWatch has then ingested the
 * uploads' invocations.
 */
export function uploadsReachedBroker(messages: readonly string[]): boolean {
  const summary = summarizeDurations(invocationDurations(messages));
  const bothKinds = Object.values(summary).every((k) => k.warm !== null || k.cold !== null);
  return bothKinds && (s3InvocationsByQualifier(messages).notices ?? 0) > 0;
}

/** Every log message of `logGroup` between the two times that may pair a REPORT with a kind. */
export function readInvocationMessages(
  client: CloudWatchLogsClient,
  logGroup: string,
  startMs: number,
  endMs: number,
): Promise<string[]> {
  return readLogMessages(
    client,
    logGroup,
    startMs,
    endMs,
    '?REPORT ?"s3-availability" ?"sync-exchange"',
  );
}

/** Every log message of `logGroup` between the two times that matches `filterPattern`. */
export async function readLogMessages(...of: Parameters<typeof readLogLines>): Promise<string[]> {
  return (await readLogLines(...of)).map(({ message }) => message);
}

/** As {@link readLogMessages}, with the stream and the time of each line. */
export async function readLogLines(
  client: CloudWatchLogsClient,
  logGroup: string,
  startMs: number,
  endMs: number,
  filterPattern: string,
): Promise<LogLine[]> {
  const lines: LogLine[] = [];
  let nextToken: string | undefined;
  do {
    const page = await client.send(
      new FilterLogEventsCommand({
        logGroupName: logGroup,
        startTime: startMs,
        endTime: endMs,
        filterPattern,
        nextToken,
      }),
    );
    for (const { message, logStreamName: stream = "", timestamp: atMs = 0 } of page.events ?? []) {
      if (message) lines.push({ message, stream, atMs });
    }
    nextToken = page.nextToken;
  } while (nextToken);
  return lines;
}
