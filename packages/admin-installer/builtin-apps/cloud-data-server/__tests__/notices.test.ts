/**
 * The change notice publisher (STA-353, plan section "D7. The publisher"):
 * folding, the notice body, and the 500 ms bound on a failed or slow publish.
 * The exchange's own notice is tested at the handler in
 * `notices-exchange.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { IoTDataPlaneClient, PublishCommand } from "@aws-sdk/client-iot-data-plane";
import { serializeHLC, utf8Decode, type HLCTimestamp } from "@starkeep/protocol-primitives";
import {
  NoticeBatch,
  PUBLISH_TIMEOUT_MS,
  iotPublisher,
  publishNotices,
  type PublishNotice,
} from "../src/notices.js";
import type { LibraryId } from "../src/request-scope.js";

const LIB = "0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0" as LibraryId;

function stamp(wallTime: number, nodeId = "laptop", counter = 0): HLCTimestamp {
  return { wallTime, counter, nodeId };
}

/** A publisher that records each topic and decoded body. */
function recording() {
  const sent: Array<{ topic: string; body: Record<string, unknown> }> = [];
  const publish: PublishNotice = async (topic, payload) => {
    sent.push({ topic, body: JSON.parse(utf8Decode(payload)) as Record<string, unknown> });
  };
  return { sent, publish };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("NoticeBatch", () => {
  it("folds an exchange of 1,000 rows on one channel into one notice with the highest stamp", async () => {
    const batch = new NoticeBatch();
    for (let i = 0; i < 1000; i++) batch.rowApplied(LIB, "starkeep-drive", stamp(1_000 + i));
    const { sent, publish } = recording();
    await publishNotices(batch, { prefix: "sk1", publish });
    expect(sent).toEqual([
      {
        topic: `starkeep/sk1/lib/${LIB}/ch/starkeep-drive`,
        body: { v: 1, kind: "rows", hlc: serializeHLC(stamp(1_999)), origin: "laptop" },
      },
    ]);
  });

  it("names no origin when the applied rows come from different nodes", async () => {
    const batch = new NoticeBatch();
    batch.rowApplied(LIB, "photos", stamp(2_000, "laptop"));
    batch.rowApplied(LIB, "photos", stamp(1_000, "phone"));
    batch.rowApplied(LIB, "photos", stamp(1_500, "laptop"));
    const { sent, publish } = recording();
    await publishNotices(batch, { prefix: "sk1", publish });
    expect(sent.map((s) => s.body)).toEqual([
      { v: 1, kind: "rows", hlc: serializeHLC(stamp(2_000, "laptop")), origin: null },
    ]);
  });

  it("keeps one notice per library, channel and kind", () => {
    const batch = new NoticeBatch();
    batch.rowApplied(LIB, "starkeep-drive", stamp(1));
    batch.rowApplied(LIB, "photos", stamp(2));
    batch.add(LIB, "photos", "bytes", null, null);
    batch.add(LIB, "photos", "bytes", null, null);
    batch.rowApplied("other-library" as LibraryId, "photos", stamp(3));
    expect(batch.size).toBe(4);
  });

  it("publishes nothing for a request that applied nothing", async () => {
    const publish = vi.fn<PublishNotice>();
    await publishNotices(new NoticeBatch(), { prefix: "sk1", publish });
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("the notice body", () => {
  it("holds v, kind, hlc and origin and nothing else (ACCESS-418)", async () => {
    const batch = new NoticeBatch();
    batch.rowApplied(LIB, "starkeep-drive", stamp(5));
    batch.add(LIB, "starkeep-drive", "bytes", null, null);
    const { sent, publish } = recording();
    await publishNotices(batch, { prefix: "sk1", publish });
    expect(sent).toHaveLength(2);
    for (const { body } of sent) {
      expect(Object.keys(body).sort()).toEqual(["hlc", "kind", "origin", "v"]);
    }
    expect(sent[1]!.body).toEqual({ v: 1, kind: "bytes", hlc: null, origin: null });
  });
});

describe("a failed or slow publish (R10)", () => {
  it("logs one line for a failed publish and returns", async () => {
    const batch = new NoticeBatch();
    batch.rowApplied(LIB, "starkeep-drive", stamp(1));
    batch.rowApplied(LIB, "photos", stamp(1));
    const log = vi.fn();
    await publishNotices(batch, {
      prefix: "sk1",
      publish: () => Promise.reject(new Error("ThrottlingException")),
      log,
    });
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({
      event: "push-publish-failed",
      reason: "ThrottlingException",
      failed: 2,
      notices: 2,
    });
  });

  it("stops waiting for a publish that hangs after the bound, aborts it and logs once", async () => {
    vi.useFakeTimers();
    const batch = new NoticeBatch();
    batch.rowApplied(LIB, "starkeep-drive", stamp(1));
    let signal: AbortSignal | undefined;
    const log = vi.fn();
    const done = publishNotices(batch, {
      prefix: "sk1",
      publish: (_topic, _payload, s) => {
        signal = s;
        return new Promise(() => {});
      },
      log,
    });
    let settled = false;
    void done.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(PUBLISH_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    expect(signal?.aborted).toBe(true);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(log.mock.calls[0]![0] as string)).toMatchObject({
      event: "push-publish-failed",
      reason: "timeout",
    });
  });

  it("logs nothing when every publish succeeds", async () => {
    const batch = new NoticeBatch();
    batch.rowApplied(LIB, "starkeep-drive", stamp(1));
    const log = vi.fn();
    await publishNotices(batch, { prefix: "sk1", publish: async () => {}, log });
    expect(log).not.toHaveBeenCalled();
  });
});

describe("iotPublisher", () => {
  it("publishes at QoS 1 without retain to the deployment's endpoint", async () => {
    const iot = mockClient(IoTDataPlaneClient);
    iot.on(PublishCommand).resolves({});
    try {
      const publish = iotPublisher("abc123-ats.iot.us-west-2.amazonaws.com");
      await publish(
        "starkeep/sk1/lib/x/ch/photos",
        new Uint8Array([1]),
        new AbortController().signal,
      );
      const calls = iot.commandCalls(PublishCommand);
      expect(calls).toHaveLength(1);
      expect(calls[0]!.args[0].input).toEqual({
        topic: "starkeep/sk1/lib/x/ch/photos",
        qos: 1,
        payload: new Uint8Array([1]),
      });
    } finally {
      iot.restore();
    }
  });
});
