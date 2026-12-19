import { describe, expect, it } from "vitest";
import {
  invocationDurations,
  s3InvocationsByQualifier,
  summarizeDurations,
} from "./lambda-durations.js";

const A = "0f1e2d3c-4b5a-4968-8776-655443322110";
const B = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const C = "99999999-8888-4777-8666-555544443333";

const line = (id: string, event: string) =>
  `2026-12-18T21:00:00.000Z\t${id}\tINFO\t{"event":"${event}","records":1}\n`;
const report = (id: string, ms: number, initMs?: number) =>
  `REPORT RequestId: ${id}\tDuration: ${ms} ms\tBilled Duration: ${Math.ceil(ms)} ms\t` +
  `Memory Size: 1024 MB\tMax Memory Used: 180 MB\t` +
  (initMs === undefined ? "" : `Init Duration: ${initMs} ms\t`) +
  "\n";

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
});
