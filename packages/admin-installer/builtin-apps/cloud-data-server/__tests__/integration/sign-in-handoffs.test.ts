/**
 * The sign-in handoff store against one real Postgres (STA-95): a code's row
 * comes back once, and the sweep removes only expired rows.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import {
  deleteExpiredHandoffs,
  handoffIdOf,
  insertHandoff,
  newHandoffCode,
  takeHandoff,
} from "../../src/sign-in-handoffs.js";
import { createSharedSchema } from "../../../../../storage-aurora-dsql/__tests__/pg-shared-schema.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";

const NOW = Date.parse("2026-12-01T12:00:00Z");

let pg: PGlite;
let client: DatabaseClient;

beforeAll(async () => {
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
  await createSharedSchema(pg);
});

async function put(expiresAt: number): Promise<string> {
  const { code, id } = newHandoffCode();
  await insertHandoff(client, {
    id,
    payload_ciphertext: `sealed-${id}`,
    created_at_ms: NOW,
    expires_at_ms: expiresAt,
  });
  return code;
}

describe("sign-in handoffs", () => {
  it("keys a row by the code's hash and returns it once", async () => {
    const code = await put(NOW + 60_000);
    const id = handoffIdOf(code);
    expect(id).not.toBe(code);
    expect(await takeHandoff(client, id)).toEqual({
      id,
      payload_ciphertext: `sealed-${id}`,
      created_at_ms: NOW,
      expires_at_ms: NOW + 60_000,
    });
    expect(await takeHandoff(client, id)).toBeNull();
  });

  it("returns a row to only one of two concurrent takes", async () => {
    const id = handoffIdOf(await put(NOW + 60_000));
    const results = await Promise.all([takeHandoff(client, id), takeHandoff(client, id)]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it("sweeps expired rows and keeps live ones", async () => {
    const stale = handoffIdOf(await put(NOW - 1));
    const live = handoffIdOf(await put(NOW + 60_000));
    await deleteExpiredHandoffs(client, NOW);
    expect(await takeHandoff(client, stale)).toBeNull();
    expect(await takeHandoff(client, live)).not.toBeNull();
  });
});
