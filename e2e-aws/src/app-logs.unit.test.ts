import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FilterLogEventsCommandInput } from "@aws-sdk/client-cloudwatch-logs";
import {
  appFunctionNames,
  isErrorLine,
  keepAppErrorLines,
  readAppErrorLines,
  type FilterLogEvents,
} from "./app-logs.js";
import { resetLocalNodeState, runPaths } from "./run-state.js";

const RUN_START = new Date("2026-12-15T10:00:00.000Z");
const API = "sktestunit-app-unitapp-api";
const STATIC = "sktestunit-app-unitapp-static";

/** A plain text Lambda log line, as `console.error` and `console.log` write it. */
const textLine = (level: string, message: string) =>
  `2026-12-15T10:01:00.000Z\tc0ffee00-0000-4000-8000-000000000000\t${level}\t${message}`;

interface FakeEvent {
  readonly timestamp: number;
  readonly message: string;
}

/**
 * CloudWatch Logs over `groups`, answering only events at or after the read's
 * start time, `pageSize` events per page. A group that is missing answers
 * ResourceNotFoundException, as CloudWatch Logs does.
 */
function fakeLogs(
  groups: Record<string, FakeEvent[]>,
  pageSize = 50,
): FilterLogEvents & { calls: FilterLogEventsCommandInput[] } {
  const calls: FilterLogEventsCommandInput[] = [];
  const fake = async (input: FilterLogEventsCommandInput) => {
    calls.push(input);
    const events = groups[input.logGroupName!];
    if (!events) {
      throw Object.assign(new Error("The specified log group does not exist."), {
        name: "ResourceNotFoundException",
      });
    }
    const since = events.filter((e) => e.timestamp >= (input.startTime ?? 0));
    const from = Number(input.nextToken ?? 0);
    const page = since.slice(from, from + pageSize);
    const next = from + pageSize < since.length ? String(from + pageSize) : undefined;
    return { events: page, ...(next ? { nextToken: next } : {}), $metadata: {} };
  };
  return Object.assign(fake, { calls });
}

const at = (minutes: number) => RUN_START.getTime() + minutes * 60_000;

describe("the app's error lines before the uninstall", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "app-logs-"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("lists each error line since the run began with its function's name, and keeps them in the run state (APP-DEV-376)", async () => {
    const logs = fakeLogs({
      [`/aws/lambda/${API}`]: [
        // An earlier run's line on a stack kept up between runs.
        { timestamp: at(-30), message: textLine("ERROR", "an earlier run's failure") },
        { timestamp: at(1), message: textLine("INFO", "echo answered") },
        { timestamp: at(2), message: textLine("ERROR", "the echo route failed") },
      ],
      [`/aws/lambda/${STATIC}`]: [
        { timestamp: at(3), message: "Task timed out after 3.00 seconds" },
      ],
    });

    const { report, path } = await keepAppErrorLines({
      filterLogEvents: logs,
      functionNames: [API, STATIC],
      appId: "unitapp",
      runStart: RUN_START,
      runStateDir: dir,
    });

    expect(report).toContain("logged 2 error line(s) during the run");
    expect(report).toContain(`${API} ${new Date(at(2)).toISOString()}`);
    expect(report).toContain("the echo route failed");
    expect(report).toContain(`${STATIC} ${new Date(at(3)).toISOString()} Task timed out`);
    expect(report).not.toContain("an earlier run's failure");
    expect(report).not.toContain("echo answered");
    expect(path.startsWith(join(dir, "app-logs"))).toBe(true);
    expect(readFileSync(path, "utf-8")).toContain(report);
    expect(logs.calls.every((call) => call.startTime === RUN_START.getTime())).toBe(true);
  });

  it("says that the app's functions logged no error (APP-DEV-376)", async () => {
    const logs = fakeLogs({
      [`/aws/lambda/${API}`]: [{ timestamp: at(1), message: textLine("INFO", "echo answered") }],
    });

    const { report, path } = await keepAppErrorLines({
      filterLogEvents: logs,
      // The static function never ran, so its log group does not exist.
      functionNames: [API, STATIC],
      appId: "unitapp",
      runStart: RUN_START,
      runStateDir: dir,
    });

    expect(report).toContain("the app's functions logged no error during the run.");
    expect(readFileSync(path, "utf-8")).toContain(report);
  });

  it("says why the logs could not be read, and never throws (APP-DEV-376)", async () => {
    const throttled: FilterLogEvents = async () => {
      throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
    };

    const { report, path } = await keepAppErrorLines({
      filterLogEvents: throttled,
      functionNames: [API],
      appId: "unitapp",
      runStart: RUN_START,
      runStateDir: dir,
    });

    expect(report).toContain(
      "the app's logs could not be read: ThrottlingException: Rate exceeded",
    );
    expect(readFileSync(path, "utf-8")).toContain(report);
  });

  it("tells error lines from other lines", () => {
    expect(isErrorLine(textLine("ERROR", "boom"))).toBe(true);
    expect(isErrorLine(textLine("INFO", "no error here"))).toBe(false);
    expect(isErrorLine(textLine("WARN", "an error that was retried"))).toBe(false);
    expect(isErrorLine(JSON.stringify({ timestamp: "t", level: "ERROR", message: "boom" }))).toBe(
      true,
    );
    expect(isErrorLine(JSON.stringify({ timestamp: "t", level: "INFO", message: "error" }))).toBe(
      false,
    );
    expect(isErrorLine("2026-12-15T10:01:00.000Z c0ffee00 Task timed out after 3.00 seconds")).toBe(
      true,
    );
    expect(
      isErrorLine(
        JSON.stringify({ errorType: "Runtime.ExitError", errorMessage: "exit status 1" }),
      ),
    ).toBe(true);
  });

  it("follows every page of a log group", async () => {
    const events = Array.from({ length: 7 }, (_, n) => ({
      timestamp: at(n + 1),
      message: textLine("ERROR", `failure ${n + 1}`),
    }));
    const logs = fakeLogs({ [`/aws/lambda/${API}`]: events }, 3);

    const read = await readAppErrorLines({
      filterLogEvents: logs,
      functionNames: [API],
      since: RUN_START,
    });

    expect(read).toEqual({
      kind: "lines",
      lines: events.map((e) => ({ functionName: API, ...e })),
    });
    expect(logs.calls.map((call) => call.nextToken)).toEqual([undefined, "3", "6"]);
  });

  it("says that an app with no handlers has no cloud functions, and reads nothing", async () => {
    const logs = fakeLogs({});
    const names = appFunctionNames({ infraRequirements: {} }, "sktestunit", "unitapp");

    const { report } = await keepAppErrorLines({
      filterLogEvents: logs,
      functionNames: names,
      appId: "unitapp",
      runStart: RUN_START,
      runStateDir: dir,
    });

    expect(names).toEqual([]);
    expect(report).toContain("the app has no cloud functions");
    expect(logs.calls).toEqual([]);
  });

  it("names each handler's function as the installer does", () => {
    const manifest = {
      infraRequirements: { compute: { handlers: [{ name: "api" }, { name: "static" }] } },
    };
    expect(appFunctionNames(manifest, "sktestunit", "unitapp")).toEqual([API, STATIC]);
  });

  it("keeps the reads of every uninstall in one file", async () => {
    const logs = fakeLogs({
      [`/aws/lambda/${API}`]: [{ timestamp: at(1), message: textLine("ERROR", "first install") }],
    });
    const options = {
      filterLogEvents: logs,
      functionNames: [API],
      appId: "unitapp",
      runStart: RUN_START,
      runStateDir: dir,
    };

    const first = await keepAppErrorLines(options);
    const second = await keepAppErrorLines(options);

    expect(second.path).toBe(first.path);
    expect(readFileSync(first.path, "utf-8").split("first install").length - 1).toBe(2);
  });

  it("survives a run start, which leaves app-logs/ in place", () => {
    const paths = runPaths("sktestunit", dir);
    mkdirSync(join(paths.dataDir, "app-logs"), { recursive: true });
    const kept = join(paths.dataDir, "app-logs", "earlier-run.log");
    writeFileSync(kept, "an earlier run's error lines\n");

    resetLocalNodeState(paths);

    expect(existsSync(kept)).toBe(true);
  });
});
