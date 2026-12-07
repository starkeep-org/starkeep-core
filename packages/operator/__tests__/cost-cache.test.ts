/**
 * The shared six-hour cache of Cost Explorer answers, and the lock that holds
 * one computer to one request per month in any six hours, also when
 * admin-web and the CLI ask at the same moment.
 */
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { makeDataDir } from "./helpers";

const dir = makeDataDir("cost-cache-");
process.env.STARKEEP_DIR = dir;

const { cachedCostExplorerCosts, freshCachedCosts, COST_CACHE_TTL_MS } =
  await import("../src/cost-cache");
const { acquireLock } = await import("../src/locks");

const cacheFile = join(dir, "cost-explorer-cache.json");
const december = new Date(2026, 11, 1);
const t0 = new Date(2026, 11, 7, 14, 0);
const later = (ms: number) => new Date(t0.getTime() + ms);
const HOUR = 3_600_000;

function counter(answer: Record<string, number> | null = { "AWS Lambda": 1.2 }) {
  const asks: number[] = [];
  return {
    asks,
    ask: async () => {
      asks.push(Date.now());
      return answer;
    },
  };
}

beforeEach(() => rmSync(cacheFile, { force: true }));

describe("cachedCostExplorerCosts", () => {
  it("serves a second read within six hours without a request, with the first request's time", async () => {
    const c = counter();
    const first = await cachedCostExplorerCosts({
      accountId: "1",
      month: december,
      now: t0,
      ask: c.ask,
    });
    const second = await cachedCostExplorerCosts({
      accountId: "1",
      month: december,
      now: later(6 * HOUR - 1),
      ask: c.ask,
    });
    expect(c.asks).toHaveLength(1);
    expect(first).toEqual({ raw: { "AWS Lambda": 1.2 }, askedAt: t0.toISOString() });
    expect(second).toEqual(first);
  });

  it("asks again once the entry is six hours old", async () => {
    const c = counter();
    await cachedCostExplorerCosts({ accountId: "1", month: december, now: t0, ask: c.ask });
    const again = await cachedCostExplorerCosts({
      accountId: "1",
      month: december,
      now: later(COST_CACHE_TTL_MS),
      ask: c.ask,
    });
    expect(c.asks).toHaveLength(2);
    expect(again.askedAt).toBe(later(COST_CACHE_TTL_MS).toISOString());
  });

  it("keys entries by account and month", async () => {
    const c = counter();
    await cachedCostExplorerCosts({ accountId: "1", month: december, now: t0, ask: c.ask });
    await cachedCostExplorerCosts({ accountId: "2", month: december, now: t0, ask: c.ask });
    await cachedCostExplorerCosts({
      accountId: "1",
      month: new Date(2026, 10, 1),
      now: t0,
      ask: c.ask,
    });
    expect(c.asks).toHaveLength(3);
    expect(freshCachedCosts("1", december, t0)).not.toBeNull();
    expect(freshCachedCosts("3", december, t0)).toBeNull();
  });

  it("caches an answer that names no service", async () => {
    const c = counter(null);
    await cachedCostExplorerCosts({ accountId: "1", month: december, now: t0, ask: c.ask });
    const again = await cachedCostExplorerCosts({
      accountId: "1",
      month: december,
      now: t0,
      ask: c.ask,
    });
    expect(again.raw).toBeNull();
    expect(c.asks).toHaveLength(1);
  });

  it("drops expired entries on each write", async () => {
    const c = counter();
    await cachedCostExplorerCosts({
      accountId: "1",
      month: new Date(2026, 10, 1),
      now: t0,
      ask: c.ask,
    });
    await cachedCostExplorerCosts({
      accountId: "1",
      month: december,
      now: later(7 * HOUR),
      ask: c.ask,
    });
    const file = JSON.parse(readFileSync(cacheFile, "utf8")) as {
      entries: Record<string, unknown>;
    };
    expect(Object.keys(file.entries)).toEqual(["1:2026-12"]);
  });

  it("counts a file that does not parse as empty", async () => {
    writeFileSync(cacheFile, "{ not json");
    const c = counter();
    const got = await cachedCostExplorerCosts({
      accountId: "1",
      month: december,
      now: t0,
      ask: c.ask,
    });
    expect(got.raw).toEqual({ "AWS Lambda": 1.2 });
    expect(c.asks).toHaveLength(1);
  });

  it("counts an entry stamped in the future as expired", async () => {
    writeFileSync(
      cacheFile,
      JSON.stringify({
        entries: { "1:2026-12": { raw: { "AWS Lambda": 9 }, askedAt: later(HOUR).toISOString() } },
      }),
    );
    expect(freshCachedCosts("1", december, t0)).toBeNull();
    const c = counter();
    await cachedCostExplorerCosts({ accountId: "1", month: december, now: t0, ask: c.ask });
    expect(c.asks).toHaveLength(1);
  });

  it("writes the file readable by its owner only", async () => {
    await cachedCostExplorerCosts({ accountId: "1", month: december, now: t0, ask: counter().ask });
    expect(statSync(cacheFile).mode & 0o777).toBe(0o600);
  });

  it("does not cache an error", async () => {
    const failing = async () => {
      throw new Error("AccessDenied");
    };
    await expect(
      cachedCostExplorerCosts({ accountId: "1", month: december, now: t0, ask: failing }),
    ).rejects.toThrow("AccessDenied");
    expect(freshCachedCosts("1", december, t0)).toBeNull();
    const c = counter();
    await cachedCostExplorerCosts({ accountId: "1", month: december, now: t0, ask: c.ask });
    expect(c.asks).toHaveLength(1);
  });

  it("makes one request for two callers at the same moment", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const asks: number[] = [];
    const ask = async () => {
      asks.push(1);
      await gate;
      return { "AWS Lambda": 1.2 };
    };
    const a = cachedCostExplorerCosts({ accountId: "1", month: december, now: t0, ask, pollMs: 5 });
    const b = cachedCostExplorerCosts({ accountId: "1", month: december, now: t0, ask, pollMs: 5 });
    await new Promise((r) => setTimeout(r, 30));
    release();
    const [ra, rb] = await Promise.all([a, b]);
    expect(asks).toHaveLength(1);
    expect(rb).toEqual(ra);
  });

  // A caller that started before the lock's holder made its request must
  // still take the holder's answer, and not read its time as one in the
  // future (STA-148 review 1).
  it("serves a waiter the answer of a holder that asked after the waiter started", async () => {
    const held = acquireLock("cost-explorer", "test");
    expect(held.ok).toBe(true);
    const c = counter();
    const waiter = cachedCostExplorerCosts({
      accountId: "1",
      month: december,
      ask: c.ask,
      pollMs: 5,
    });
    await new Promise((r) => setTimeout(r, 30));
    const askedAt = new Date().toISOString();
    writeFileSync(
      cacheFile,
      JSON.stringify({ entries: { "1:2026-12": { raw: { "AWS Lambda": 2 }, askedAt } } }),
    );
    if (held.ok) held.release();
    const got = await waiter;
    expect(c.asks).toHaveLength(0);
    expect(got).toEqual({ raw: { "AWS Lambda": 2 }, askedAt });
  });

  it("gives up on a held lock after the wait, without a request", async () => {
    const held = acquireLock("cost-explorer", "test");
    expect(held.ok).toBe(true);
    const c = counter();
    try {
      await expect(
        cachedCostExplorerCosts({
          accountId: "1",
          month: december,
          now: t0,
          ask: c.ask,
          waitMs: 40,
          pollMs: 5,
        }),
      ).rejects.toThrow("Could not load cost data.");
      expect(c.asks).toHaveLength(0);
    } finally {
      if (held.ok) held.release();
    }
    expect(existsSync(join(dir, "locks", "cost-explorer.lock"))).toBe(false);
  });
});
