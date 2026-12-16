/**
 * The app's error lines from a journey, read before an uninstall deletes them.
 *
 * Each cloud function of an app logs to `/aws/lambda/<prefix>-app-<appId>-<handler>`,
 * a log group that the app's Pulumi stack owns (`buildPulumiProgram` in
 * `packages/admin-installer/src/pulumi-program.ts`). An uninstall deletes the
 * group with its lines, so the journey reads them first, prints the error lines
 * with their function's name, and appends the same report to
 * `<run state>/app-logs/`, which no run start empties.
 *
 * The read never fails the step: a log group that does not exist holds no line,
 * and any other error, a throttle included, becomes the reason in the report.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type {
  FilterLogEventsCommandInput,
  FilterLogEventsCommandOutput,
} from "@aws-sdk/client-cloudwatch-logs";

/** One call of CloudWatch Logs' `FilterLogEvents`, injected so a unit test passes a fake. */
export type FilterLogEvents = (
  input: FilterLogEventsCommandInput,
) => Promise<FilterLogEventsCommandOutput>;

/** One error line, with the function that logged it. */
export interface AppErrorLine {
  readonly functionName: string;
  readonly timestamp: number;
  readonly message: string;
}

/** What a read of the app's logs found. */
export type AppErrorRead =
  | { readonly kind: "lines"; readonly lines: readonly AppErrorLine[] }
  | { readonly kind: "unreadable"; readonly reason: string };

/** The cloud function names of an app, from its manifest's compute handlers. */
export function appFunctionNames(
  manifest: { infraRequirements?: { compute?: { handlers?: Array<{ name?: unknown }> } } },
  stackPrefix: string,
  appId: string,
): string[] {
  return (manifest.infraRequirements?.compute?.handlers ?? [])
    .map((h) => h.name)
    .filter((name): name is string => typeof name === "string" && name !== "")
    .map((name) => `${stackPrefix}-app-${appId}-${name}`);
}

/**
 * Whether a Lambda log line reports an error: a plain text line at level
 * `ERROR` (`<time>\t<request ID>\tERROR\t<message>`), a JSON line at level
 * `ERROR`, a timeout, or a crash of the runtime (`Runtime.ExitError` and its
 * kin).
 */
export function isErrorLine(message: string): boolean {
  if (/^[^\t]*\t[^\t]*\tERROR\t/.test(message)) return true;
  if (/"level"\s*:\s*"ERROR"/.test(message)) return true;
  if (/Task timed out after/.test(message)) return true;
  return /\bRuntime\.[A-Z]\w*/.test(message);
}

/** Read every error line that `functionNames` logged since `since`. Never throws. */
export async function readAppErrorLines(options: {
  readonly filterLogEvents: FilterLogEvents;
  readonly functionNames: readonly string[];
  readonly since: Date;
}): Promise<AppErrorRead> {
  const lines: AppErrorLine[] = [];
  try {
    for (const functionName of options.functionNames) {
      let nextToken: string | undefined;
      do {
        let page: FilterLogEventsCommandOutput;
        try {
          page = await options.filterLogEvents({
            logGroupName: `/aws/lambda/${functionName}`,
            startTime: options.since.getTime(),
            ...(nextToken ? { nextToken } : {}),
          });
        } catch (err) {
          // A function that never ran has no log group yet.
          if ((err as { name?: string }).name === "ResourceNotFoundException") break;
          throw err;
        }
        for (const event of page.events ?? []) {
          const message = (event.message ?? "").trimEnd();
          if (isErrorLine(message))
            lines.push({ functionName, timestamp: event.timestamp ?? 0, message });
        }
        nextToken = page.nextToken;
      } while (nextToken);
    }
  } catch (err) {
    const { name, message } = err as { name?: string; message?: string };
    return { kind: "unreadable", reason: `${name ?? "Error"}: ${message ?? String(err)}` };
  }
  return { kind: "lines", lines };
}

/** The printed report of a read, one error line per row. */
export function appErrorReport(
  appId: string,
  functionNames: readonly string[],
  read: AppErrorRead,
): string {
  const head = `[e2e-aws] ${appId}'s logs before the uninstall:`;
  if (functionNames.length === 0)
    return `${head} the app has no cloud functions, so it has no logs to read.`;
  if (read.kind === "unreadable") return `${head} the app's logs could not be read: ${read.reason}`;
  if (read.lines.length === 0) return `${head} the app's functions logged no error during the run.`;
  return [
    `${head} the app's functions logged ${read.lines.length} error line(s) during the run.`,
    ...read.lines.map(
      (line) =>
        `  ${line.functionName} ${new Date(line.timestamp).toISOString()} ${line.message.replace(/\n/g, "\n    ")}`,
    ),
  ].join("\n");
}

/**
 * Read the app's error lines since the run began, append the report to
 * `<runStateDir>/app-logs/<run start>-<appId>.log`, and return the report and
 * the file's path. Never throws on a failed read.
 */
export async function keepAppErrorLines(options: {
  readonly filterLogEvents: FilterLogEvents;
  readonly functionNames: readonly string[];
  readonly appId: string;
  readonly runStart: Date;
  readonly runStateDir: string;
  readonly now?: Date;
}): Promise<{ report: string; path: string }> {
  const read = options.functionNames.length
    ? await readAppErrorLines({
        filterLogEvents: options.filterLogEvents,
        functionNames: options.functionNames,
        since: options.runStart,
      })
    : ({ kind: "lines", lines: [] } as const);
  const report = appErrorReport(options.appId, options.functionNames, read);
  const dir = join(options.runStateDir, "app-logs");
  mkdirSync(dir, { recursive: true });
  const stamp = options.runStart.toISOString().replace(/[:.]/g, "-");
  const path = join(dir, `${stamp}-${options.appId}.log`);
  const at = (options.now ?? new Date()).toISOString();
  appendFileSync(path, `${at}\n${report}\n\n`);
  return { report, path };
}
