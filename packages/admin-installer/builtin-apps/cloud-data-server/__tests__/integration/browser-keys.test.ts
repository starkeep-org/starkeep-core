/**
 * The browser key store against one real Postgres (STA-95): registration's
 * conflict and sweep, the idle expiry, and the hourly touch.
 */
import { generateKeyPairSync } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { BROWSER_KEY_IDLE_LIFETIME_MS } from "@starkeep/protocol-primitives";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import {
  BROWSER_KEY_TOUCH_INTERVAL_MS,
  loadBrowserKey,
  registerBrowserKey,
  touchBrowserKey,
} from "../../src/browser-keys.js";
import { createCloudSchema } from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";
import { testScope } from "../test-scope.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");

let pg: PGlite;
let client: DatabaseClient;

beforeAll(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  pg = new PGlite();
  await pg.waitReady;
  client = {
    async query(text, values) {
      const result = await pg.query(text, values as unknown[] | undefined);
      return { rows: result.rows as Record<string, unknown>[] };
    },
    async end() {},
  };
});

afterAll(async () => {
  await pg.close();
});

beforeEach(async () => {
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
});

function spki(): string {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return publicKey.export({ type: "spki", format: "der" }).toString("base64");
}

async function register(userId: string, appId: string, publicKey: string, nowMs = NOW) {
  return registerBrowserKey(client, testScope(appId, userId), { body: { publicKey }, nowMs });
}

describe("browser keys", () => {
  it("registers a key once and refuses it to another member or app", async () => {
    const key = spki();
    const first = await register("u1", "photos", key);
    expect(first.ok).toBe(true);
    expect(await register("u1", "photos", key)).toEqual(first);
    expect(await register("u2", "photos", key)).toMatchObject({ ok: false, status: 409 });
    expect(await register("u1", "dice", key)).toMatchObject({ ok: false, status: 409 });
    const id = (first as { keyId: string }).keyId;
    expect(await loadBrowserKey(client, id, NOW)).toMatchObject({ userId: "u1", appId: "photos" });
  });

  it("expires an idle key on load and sweeps expired keys on registration", async () => {
    const stale = (await register("u1", "photos", spki(), NOW)) as { keyId: string };
    const other = (await register("u1", "dice", spki(), NOW)) as { keyId: string };
    const later = NOW + BROWSER_KEY_IDLE_LIFETIME_MS;
    await register("u1", "photos", spki(), later);
    expect(await loadBrowserKey(client, stale.keyId, NOW)).toBeNull();
    // The sweep is per app: the member's other app keeps its key until loaded.
    expect(await loadBrowserKey(client, other.keyId, NOW)).not.toBeNull();
    expect(await loadBrowserKey(client, other.keyId, later)).toBeNull();
    expect(await loadBrowserKey(client, other.keyId, NOW)).toBeNull();
  });

  it("touches a key at most once an hour", async () => {
    const { keyId } = (await register("u1", "photos", spki())) as { keyId: string };
    const record = (await loadBrowserKey(client, keyId, NOW))!;
    await touchBrowserKey(client, record, NOW + 60_000);
    expect((await loadBrowserKey(client, keyId, NOW))!.lastUsedAtMs).toBe(NOW);
    await touchBrowserKey(client, record, NOW + BROWSER_KEY_TOUCH_INTERVAL_MS);
    expect((await loadBrowserKey(client, keyId, NOW))!.lastUsedAtMs).toBe(
      NOW + BROWSER_KEY_TOUCH_INTERVAL_MS,
    );
  });

  it("finds nothing for a malformed key id", async () => {
    expect(await loadBrowserKey(client, "'; drop table x; --", NOW)).toBeNull();
  });
});
