/**
 * The sync version on the wire and the gate that holds rounds while the
 * versions differ (STA-295, plan D13, further tests F8 and F9).
 */
import { describe, expect, it } from "vitest";
import { createHttpSyncTransport } from "../src/transports/http-transport.js";
import { HttpObjectStorageAdapter } from "../src/transports/http-object-storage.js";
import { SyncVersionMismatchError } from "../src/errors.js";
import { createSyncVersionGate, type SyncVersionGateState } from "../src/sync-version-gate.js";

const EXCHANGE_ANSWER = { hasMore: false, responderWatermarks: {} };

/** A fetch that records each request's headers and answers from `answer`. */
function recordingFetch(answer: (url: string) => Response) {
  const seen: Array<{ url: string; headers: Record<string, string> }> = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: { ...((init?.headers as Record<string, string>) ?? {}) } });
    return answer(url);
  }) as typeof globalThis.fetch;
  return { impl, seen };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const REFUSAL = (cloud: number, device: number) =>
  json(
    {
      error: "sync-version",
      syncProtocolVersion: cloud,
      message: `This device uses sync version ${device}, and the cloud uses ${cloud}.`,
    },
    426,
    { "Starkeep-Sync-Version": String(cloud) },
  );

describe("the sync version header (F8)", () => {
  it("goes with every exchange and file request above version 1, and never at version 1", async () => {
    const two = recordingFetch((url) =>
      url.endsWith("/sync/exchange") ? json(EXCHANGE_ANSWER) : new Response(null, { status: 200 }),
    );
    await createHttpSyncTransport({
      baseUrl: "https://c/apps/a",
      fetch: two.impl,
      syncVersion: 2,
    }).exchange({ requesterWatermarks: {} } as never);
    const files = new HttpObjectStorageAdapter({
      baseUrl: "https://c/apps/a/files",
      fetch: two.impl,
      syncVersion: 2,
    });
    await files.has("common-data/u1/h");
    await files.healthCheck();
    expect(two.seen.map((s) => s.headers["Starkeep-Sync-Version"])).toEqual(["2", "2", "2"]);

    // Version 1 says what a missing header says (F44), so it sends none.
    const one = recordingFetch(() => json(EXCHANGE_ANSWER));
    await createHttpSyncTransport({
      baseUrl: "https://c/apps/a",
      fetch: one.impl,
      syncVersion: 1,
    }).exchange({ requesterWatermarks: {} } as never);
    expect(one.seen[0]?.headers).not.toHaveProperty("Starkeep-Sync-Version");
  });

  it("turns the cloud's 426 into a typed error naming the side to update", async () => {
    const older = recordingFetch(() => REFUSAL(2, 1));
    const exchange = createHttpSyncTransport({
      baseUrl: "https://c/apps/a",
      fetch: older.impl,
      syncVersion: 1,
    });
    const refusal = await exchange.exchange({ requesterWatermarks: {} } as never).catch((e) => e);
    expect(refusal).toBeInstanceOf(SyncVersionMismatchError);
    expect(refusal).toMatchObject({ deviceVersion: 1, cloudVersion: 2, update: "device" });

    const newer = recordingFetch(() => REFUSAL(1, 2));
    const files = new HttpObjectStorageAdapter({
      baseUrl: "https://c/apps/a/files",
      fetch: newer.impl,
      syncVersion: 2,
    });
    await expect(files.has("common-data/u1/h")).rejects.toMatchObject({
      name: "SyncVersionMismatchError",
      update: "cloud",
      message: "This device uses sync version 2, and the cloud uses 1. Update the cloud.",
    });
  });
});

describe("the sync version gate (F9)", () => {
  function gateAgainst(health: () => Response, version = 1) {
    let clock = 0;
    let asked = 0;
    const changes: SyncVersionGateState[] = [];
    const gate = createSyncVersionGate({
      healthUrl: "https://c/apps/a/health",
      fetch: (async () => {
        asked++;
        return health();
      }) as typeof globalThis.fetch,
      version,
      now: () => clock,
      onChange: (s) => changes.push(s),
    });
    return {
      gate,
      changes,
      asked: () => asked,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  it("lets rounds run against a cloud from before sync versions (SYNC-084)", async () => {
    const t = gateAgainst(() => json({ status: "ok" }));
    expect(await t.gate.allows()).toBe(true);
    expect(t.gate.state()).toEqual({ open: true });
  });

  it("holds rounds while the cloud runs an older version, and names the cloud (SYNC-075)", async () => {
    const t = gateAgainst(() => json({ syncProtocolVersion: 1 }), 2);
    expect(await t.gate.allows()).toBe(false);
    expect(t.gate.state()).toMatchObject({ open: false, update: "cloud", cloudVersion: 1 });
  });

  /** A gate whose `/health` answers only when the test says so. */
  function gateWithSlowHealth(version: number, timeoutMs?: number) {
    let clock = 0;
    const answers: ((r: Response) => void)[] = [];
    const gate = createSyncVersionGate({
      healthUrl: "https://c/apps/a/health",
      fetch: ((_url: string, init?: RequestInit) =>
        new Promise<Response>((resolve, reject) => {
          answers.push(resolve);
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as typeof globalThis.fetch,
      version,
      now: () => clock,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    });
    return {
      gate,
      answers,
      advance: (ms: number) => {
        clock += ms;
      },
    };
  }

  it("holds every caller until the first answer, with one question to the cloud (SYNC-075)", async () => {
    const t = gateWithSlowHealth(2);
    const callers = [t.gate.allows(), t.gate.allows(), t.gate.refresh()];
    let answered = false;
    void Promise.race(callers).then(() => (answered = true));
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(answered).toBe(false);
    expect(t.answers).toHaveLength(1);
    // A cloud from before sync versions refuses no request, so only the gate holds it back.
    t.answers[0]!(json({ status: "ok" }));
    expect(await Promise.all(callers)).toEqual([false, false, false]);
  });

  it("holds every caller during a later check too, until its answer", async () => {
    const t = gateWithSlowHealth(1);
    const first = t.gate.allows();
    t.answers[0]!(json({ syncProtocolVersion: 1 }));
    expect(await first).toBe(true);
    t.advance(60_000);
    const callers = [t.gate.allows(), t.gate.allows()];
    expect(t.answers).toHaveLength(2);
    t.answers[1]!(json({ syncProtocolVersion: 2 }));
    expect(await Promise.all(callers)).toEqual([false, false]);
  });

  it("holds rounds with an error while the cloud has never answered, and asks again at each", async () => {
    let up = false;
    const t = gateAgainst(() => (up ? json({ status: "ok" }) : json({ error: "busy" }, 503)), 2);
    await expect(t.gate.allows()).rejects.toThrow(
      "The cloud did not answer its health check: HTTP 503.",
    );
    await expect(t.gate.refresh()).rejects.toThrow("HTTP 503");
    // No answer is no mismatch, so nobody reads "Update required".
    expect(t.gate.state()).toEqual({ open: true });
    up = true;
    expect(await t.gate.allows()).toBe(false);
    expect(t.asked()).toBe(3);
  });

  it("fails every caller of a check that the cloud does not answer in time", async () => {
    const t = gateWithSlowHealth(1, 10);
    const callers = await Promise.allSettled([t.gate.allows(), t.gate.allows()]);
    expect(callers.map((c) => c.status)).toEqual(["rejected", "rejected"]);
    expect(t.answers).toHaveLength(1);
  });

  it("asks the cloud once a minute while closed, and opens without a restart once the versions match (SYNC-076)", async () => {
    let cloud = 1;
    const t = gateAgainst(() => json({ syncProtocolVersion: cloud }), 2);
    expect(await t.gate.allows()).toBe(false);
    t.advance(30_000);
    expect(await t.gate.allows()).toBe(false);
    expect(t.asked()).toBe(1);
    cloud = 2;
    t.advance(30_000);
    expect(await t.gate.allows()).toBe(true);
    expect(t.asked()).toBe(2);
    expect(t.changes.map((c) => c.open)).toEqual([false, true]);
  });

  it("asks the cloud at once on refresh, without waiting out the poll interval", async () => {
    let cloud = 2;
    const t = gateAgainst(() => json({ syncProtocolVersion: cloud }));
    expect(await t.gate.allows()).toBe(false);
    cloud = 1;
    expect(await t.gate.refresh()).toBe(true);
    expect(t.asked()).toBe(2);
  });

  it("closes on a transport's 426 and names this device when the cloud is newer (SYNC-077)", async () => {
    const t = gateAgainst(() => json({ syncProtocolVersion: 1 }));
    expect(await t.gate.allows()).toBe(true);
    t.gate.block(new SyncVersionMismatchError(1, 2));
    expect(await t.gate.allows()).toBe(false);
    expect(t.gate.state()).toMatchObject({ open: false, update: "device", cloudVersion: 2 });
  });

  it("stays as it was while the cloud answers 503 or cannot be reached (SYNC-086)", async () => {
    let answer = () => json({ syncProtocolVersion: 1 });
    const t = gateAgainst(() => answer());
    expect(await t.gate.allows()).toBe(true);
    for (const failing of [
      () => json({ error: "upgrading" }, 503),
      () => {
        throw new TypeError("fetch failed");
      },
    ]) {
      answer = failing;
      t.advance(60_000);
      expect(await t.gate.allows()).toBe(true);
    }
    expect(t.changes).toEqual([]);
  });
});
