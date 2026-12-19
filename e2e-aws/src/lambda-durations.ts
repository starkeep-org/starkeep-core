/**
 * The warm and cold durations of the cloud data server's invocations, read
 * from its CloudWatch log group (STA-353, owner question A171).
 *
 * Lambda ends each invocation's log with a REPORT line that holds the
 * invocation's duration and, after a cold start, its init duration. The
 * handler writes one structured line per sync exchange (`sync-exchange`) and
 * per S3 invocation (`s3-availability`), and Node's runtime prefixes every
 * such line with the request id, so the request id pairs a REPORT line with
 * the kind of work the invocation did. A later concurrency model reads the
 * summary that the tier-3 journey writes to the run's output.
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
    if (prefixed && kind) kinds.set(prefixed[1]!, kind[1] as InvocationKind);
  }
  return reports.flatMap((r) => {
    const kind = kinds.get(r.id);
    return kind ? [{ kind, durationMs: r.durationMs, initMs: r.initMs }] : [];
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
 * The S3 invocations per alias that S3 invoked, from the `qualifier` of each
 * `s3-availability` line: `notices` for a landed object on a deployment with
 * notices, `unqualified` for an event that invoked the function itself.
 */
export function s3InvocationsByQualifier(messages: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const message of messages) {
    if (!PREFIXED_RE.test(message) || !message.includes('"event":"s3-availability"')) continue;
    const body = message.slice(message.indexOf("{"));
    let qualifier: unknown = null;
    try {
      qualifier = (JSON.parse(body) as { qualifier?: unknown }).qualifier ?? null;
    } catch {
      continue;
    }
    const key = typeof qualifier === "string" ? qualifier : "unqualified";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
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
export async function readLogMessages(
  client: CloudWatchLogsClient,
  logGroup: string,
  startMs: number,
  endMs: number,
  filterPattern: string,
): Promise<string[]> {
  const messages: string[] = [];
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
    for (const event of page.events ?? []) if (event.message) messages.push(event.message);
    nextToken = page.nextToken;
  } while (nextToken);
  return messages;
}
