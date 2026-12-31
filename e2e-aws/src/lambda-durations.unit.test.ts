import { describe, expect, it } from "vitest";
import {
  deviceExchangeDurations,
  durationLine,
  invocationDurations,
  memoryOfRequests,
  memoryUsed,
  s3InvocationsByQualifier,
  summarizeDurations,
  uploadsReachedBroker,
} from "./lambda-durations.js";

const A = "0f1e2d3c-4b5a-4968-8776-655443322110";
const B = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const C = "99999999-8888-4777-8666-555544443333";

const line = (id: string, event: string) =>
  `2026-12-18T21:00:00.000Z\t${id}\tINFO\t${JSON.stringify({
    event,
    records: 1,
    ...(event === "s3-availability" ? { qualifier: "notices" } : {}),
  })}\n`;
const report = (id: string, ms: number, initMs?: number) =>
  `REPORT RequestId: ${id}\tDuration: ${ms} ms\tBilled Duration: ${Math.ceil(ms)} ms\t` +
  `Memory Size: 1024 MB\tMax Memory Used: 180 MB\t` +
  (initMs === undefined ? "" : `Init Duration: ${initMs} ms\t`) +
  "\n";

describe("the cloud data server's memory (STA-463)", () => {
  it("is the figure of each REPORT line, and of no other line", () => {
    expect(memoryUsed([line(A, "sync-exchange"), report(A, 12), report(B, 9, 700)])).toEqual([
      180, 180,
    ]);
    expect(memoryUsed(["Max Memory Used: 9 MB", ""])).toEqual([]);
  });
});

describe("the memory of each request (STA-637)", () => {
  const at = (ms: number) => new Date(1_000_000 + ms).toISOString();
  const start = (id: string) => `START RequestId: ${id} Version: $LATEST\n`;
  const used = (id: string, mb: number, end = "") =>
    `REPORT RequestId: ${id}\tDuration: 5 ms\tBilled Duration: 5 ms\tMemory Size: 256 MB\t` +
    `Max Memory Used: ${mb} MB\t${end}\n`;
  const lines = (...of: [number, string, string][]) =>
    of.map(([ms, stream, message]) => ({ message, stream, atMs: 1_000_000 + ms }));

  it("comes from the invocation that started during the request", () => {
    const requests = [
      { at: at(0), ms: 100 },
      { at: at(110), ms: 100 },
      // The gateway refused it, so nothing started.
      { at: at(220), ms: 50 },
      { at: at(300), ms: 100 },
    ];
    const log = lines(
      [20, "a", start(A)],
      [90, "a", used(A, 180)],
      [130, "a", start(B)],
      // The report can follow the answer.
      [215, "a", used(B, 256, "Status: error\tError Type: Runtime.OutOfMemory\t")],
      [320, "b", start(C)],
      [390, "b", used(C, 150)],
    );
    expect(memoryOfRequests(requests, log)).toEqual([
      { mb: 180, container: "a" },
      { mb: 256, container: "a", failure: "Runtime.OutOfMemory" },
      undefined,
      { mb: 150, container: "b" },
    ]);
  });

  it("leaves out other work that starts meanwhile, and names a timeout", () => {
    const requests = [{ at: at(0), ms: 100 }];
    const other = lines([10, "b", start(B)], [15, "b", used(B, 99)]);
    const own = lines([20, "a", start(A)], [80, "a", line(A, "sync-exchange")]);
    expect(
      memoryOfRequests(requests, [...other, ...own, ...lines([90, "a", used(A, 180)])]),
    ).toEqual([{ mb: 180, container: "a" }]);
    expect(
      memoryOfRequests(requests, [...own, ...lines([90, "a", used(A, 180, "Status: timeout")])]),
    ).toEqual([{ mb: 180, container: "a", failure: "timeout" }]);
  });
});

describe("the cloud data server's invocation durations (A171)", () => {
  it("pairs each REPORT line with the kind its invocation logged, cold or warm", () => {
    const durations = invocationDurations([
      line(A, "s3-availability"),
      report(A, 412.5, 801.25),
      line(B, "sync-exchange"),
      report(B, 95.1),
      // An invocation that logged neither kind, such as a page load.
      report(C, 20),
    ]);
    expect(durations).toEqual([
      { kind: "s3-availability", durationMs: 412.5, initMs: 801.25 },
      { kind: "sync-exchange", durationMs: 95.1, initMs: null },
    ]);
  });

  it("summarizes warm, cold and init durations per kind", () => {
    const summary = summarizeDurations([
      { kind: "s3-availability", durationMs: 400, initMs: 800 },
      { kind: "s3-availability", durationMs: 30, initMs: null },
      { kind: "s3-availability", durationMs: 50, initMs: null },
      { kind: "sync-exchange", durationMs: 90, initMs: null },
    ]);
    expect(summary["s3-availability"]).toEqual({
      warm: { count: 2, minMs: 30, medianMs: 40, maxMs: 50 },
      cold: { count: 1, minMs: 400, medianMs: 400, maxMs: 400 },
      init: { count: 1, minMs: 800, medianMs: 800, maxMs: 800 },
    });
    expect(summary["sync-exchange"].cold).toBeNull();
    expect(summary["sync-exchange"].warm?.count).toBe(1);
  });

  it("keeps one device's exchanges on one app's channel apart from the rest", () => {
    const exchange = (id: string, appId: string, device: string) =>
      `2026-12-22T21:00:00.000Z\t${id}\tINFO\t${JSON.stringify({ event: "sync-exchange", appId, caller: { device } })}\n`;
    const of = { appId: "probe", userId: "member" };
    const messages = [
      exchange(A, "probe", "member"),
      report(A, 90),
      exchange(B, "probe", "admin"),
      report(B, 500),
      exchange(C, "starkeep-drive", "member"),
      report(C, 700),
    ];
    expect(deviceExchangeDurations(messages, of)).toEqual({
      warm: { count: 1, minMs: 90, medianMs: 90, maxMs: 90 },
      cold: null,
      init: null,
    });
  });

  it("counts the S3 invocations by the alias S3 invoked", () => {
    const s3 = (id: string, qualifier: string | null) =>
      `2026-12-18T21:00:00.000Z\t${id}\tINFO\t${JSON.stringify({ event: "s3-availability", records: 1, qualifier })}\n`;
    expect(
      s3InvocationsByQualifier([
        s3(A, "notices"),
        s3(B, "notices"),
        s3(C, null),
        line(A, "sync-exchange"),
        report(A, 12),
      ]),
    ).toEqual({ notices: 2, unqualified: 1 });
  });

  it("builds the duration line over the whole window, with the window's bounds", () => {
    const s3 = (id: string) =>
      `2026-12-18T21:00:00.000Z\t${id}\tINFO\t${JSON.stringify({ event: "s3-availability", records: 1, qualifier: "notices" })}\n`;
    // The journey's first exchange starts cold after the install; the
    // uploads' S3 invocation runs warm.
    const result = durationLine(
      [line(A, "sync-exchange"), report(A, 300, 900), s3(B), report(B, 40), report(C, 20)],
      1_000,
      9_000,
    );
    expect(result).toEqual({
      fromMs: 1_000,
      toMs: 9_000,
      invocations: 2,
      s3Via: { notices: 1 },
      "s3-availability": {
        warm: { count: 1, minMs: 40, medianMs: 40, maxMs: 40 },
        cold: null,
        init: null,
      },
      "sync-exchange": {
        warm: null,
        cold: { count: 1, minMs: 300, medianMs: 300, maxMs: 300 },
        init: { count: 1, minMs: 900, medianMs: 900, maxMs: 900 },
      },
    });
  });

  it("times only the landed objects' S3 invocations, not an inventory or archive event's", () => {
    const s3 = (id: string, qualifier: string | null) =>
      `2026-12-18T21:00:00.000Z\t${id}\tINFO\t${JSON.stringify({ event: "s3-availability", records: 1, qualifier })}\n`;
    // Over a whole journey, a kept stack's daily inventory report or a
    // lifecycle transition invokes the function itself, and its ingestion
    // takes far longer than a landed object's notice.
    const result = durationLine(
      [s3(A, "notices"), report(A, 40), s3(B, null), report(B, 9_000)],
      0,
      1,
    );
    expect(result.s3Via).toEqual({ notices: 1, unqualified: 1 });
    expect(result["s3-availability"].warm).toEqual({
      count: 1,
      minMs: 40,
      medianMs: 40,
      maxMs: 40,
    });
  });

  it("sees the uploads only once both kinds and an S3 invocation through notices appear", () => {
    const s3 = (id: string, qualifier: string | null) =>
      `2026-12-18T21:00:00.000Z\t${id}\tINFO\t${JSON.stringify({ event: "s3-availability", records: 1, qualifier })}\n`;
    expect(uploadsReachedBroker([line(A, "sync-exchange"), report(A, 90)])).toBe(false);
    expect(
      uploadsReachedBroker([line(A, "sync-exchange"), report(A, 90), s3(B, null), report(B, 30)]),
    ).toBe(false);
    expect(
      uploadsReachedBroker([
        line(A, "sync-exchange"),
        report(A, 90),
        s3(B, "notices"),
        report(B, 30),
      ]),
    ).toBe(true);
  });
});
