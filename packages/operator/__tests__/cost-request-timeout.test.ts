/**
 * Every Cost Explorer and cost report request gives up after 20 seconds, so a
 * request that hangs cannot hold the `cost-explorer` lock for the life of
 * admin-web. A timed-out request releases the lock and ends with a plain
 * error. The requests here go to a local server that accepts each connection
 * and never answers, with the timeout shortened to keep the run fast.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { makeDataDir } from "./helpers";

const dir = makeDataDir("cost-timeout-");
process.env.STARKEEP_DIR = dir;

const { fetchCostExplorerCosts, CostExplorerError } = await import("../src/cost-explorer");
const { cachedCostExplorerCosts } = await import("../src/cost-cache");
const { acquireLock } = await import("../src/locks");
const { checkCostReport, costRequestConfig, COST_REQUEST_TIMEOUT_MS } =
  await import("@starkeep/admin-installer/cost-report");

const creds = { accessKeyId: "A", secretAccessKey: "s", sessionToken: "t", expiration: "" };
const now = new Date(2026, 11, 7, 14, 0);
const SHORT_MS = 300;

let server: Server;
let endpoint: string;

beforeAll(async () => {
  // Accept, read, and never answer: the hung request the timeout bounds.
  server = createServer(() => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => rmSync(join(dir, "cost-explorer-cache.json"), { force: true }));

describe("the cost requests' timeout", () => {
  it("is 20 seconds, and ends a request rather than only warning", () => {
    expect(COST_REQUEST_TIMEOUT_MS).toBe(20_000);
    expect(costRequestConfig().requestHandler).toEqual({
      requestTimeout: 20_000,
      throwOnRequestTimeout: true,
    });
  });

  it("ends a hung Cost Explorer request with a plain error", async () => {
    const started = Date.now();
    const err = await fetchCostExplorerCosts(creds, now, {
      now,
      endpoint,
      requestTimeoutMs: SHORT_MS,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CostExplorerError);
    expect(err).toMatchObject({ kind: "other", message: "AWS did not answer in time." });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("releases the cost-explorer lock when the request times out, and caches nothing", async () => {
    const hung = cachedCostExplorerCosts({
      accountId: "1",
      month: now,
      now,
      ask: () => fetchCostExplorerCosts(creds, now, { now, endpoint, requestTimeoutMs: SHORT_MS }),
    });
    await expect(hung).rejects.toMatchObject({ message: "AWS did not answer in time." });

    const lock = acquireLock("cost-explorer", "test");
    expect(lock.ok).toBe(true);
    if (lock.ok) lock.release();

    // The next caller asks at once rather than waiting out a held lock.
    let asks = 0;
    const next = await cachedCostExplorerCosts({
      accountId: "1",
      month: now,
      now,
      waitMs: 0,
      ask: async () => {
        asks++;
        return { "AWS Lambda": 1 };
      },
    });
    expect(asks).toBe(1);
    expect(next.raw).toEqual({ "AWS Lambda": 1 });
  });

  it("ends a hung cost report check with a plain error", async () => {
    const started = Date.now();
    const err = await checkCostReport(
      creds,
      { stackPrefix: "sk", region: "us-east-2", accountId: "000000000000" },
      { endpoint, requestTimeoutMs: SHORT_MS },
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe("AWS did not answer in time.");
    // The report client retries a timeout, so three attempts at most.
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
