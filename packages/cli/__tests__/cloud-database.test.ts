/**
 * How `starkeep update --platform` tells whether the cloud's code reads the
 * maintenance flag: from the sync version its health reports (STA-295,
 * CLOUD-SETUP-230). The cloud's health is stood in for.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const KEY = Symbol.for("starkeep.cli.cloud-database");
const store = globalThis as Record<symbol, unknown>;
let saved: unknown;

const { cloudCodeReadsFlag } = await import("../src/commands/cloud-database");
const { createIo } = await import("../src/io");

const io = createIo({ json: false, cwd: process.cwd(), interactive: false, stdout: () => {} });

beforeAll(() => {
  // This file tests the real reads, not the shared stand-in.
  saved = store[KEY];
  delete store[KEY];
  writeFileSync(
    join(process.env.STARKEEP_DIR!, "config.json"),
    JSON.stringify({ apiGatewayUrl: "https://cloud.example/" }),
  );
});

afterAll(() => {
  store[KEY] = saved;
  vi.unstubAllGlobals();
});

function health(answer: () => Promise<Response>) {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    seen.push(String(url));
    return answer();
  });
  return seen;
}

describe("whether the cloud's code reads the maintenance flag", () => {
  it("says yes when the cloud's health reports its sync version", async () => {
    const seen = health(async () => Response.json({ status: "ok", syncProtocolVersion: 2 }));
    expect(await cloudCodeReadsFlag(io)).toBe(true);
    expect(seen).toEqual(["https://cloud.example/health"]);
  });

  it("says no for code from before the flag, whose health reports no sync version", async () => {
    health(async () => Response.json({ status: "ok", protocolVersion: "1.2.0" }));
    expect(await cloudCodeReadsFlag(io)).toBe(false);
  });

  it("says no when the health check fails, which takes the safe path", async () => {
    health(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await cloudCodeReadsFlag(io)).toBe(false);
    health(async () => new Response("bad gateway", { status: 502 }));
    expect(await cloudCodeReadsFlag(io)).toBe(false);
  });
});
