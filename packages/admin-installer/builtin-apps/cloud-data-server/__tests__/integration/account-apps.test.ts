/** The broker's read of one account's apps as SQL, against one real Postgres (STA-351). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { loadAccountApps } from "../../src/account-apps.js";
import { createCloudSchema } from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";
import { dropAllUserSchemas } from "../../../../../storage-aurora-dsql/__tests__/pglite-reset.js";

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
afterAll(() => pg.close());
beforeEach(async () => {
  await dropAllUserSchemas(pg);
  await createCloudSchema(pg);
});

describe("the apps of an account", () => {
  it("follow the account's own rows, and no other account's", async () => {
    await pg.exec(`
      INSERT INTO platform.accounts VALUES ('every', true), ('some', false), ('none', false);
      INSERT INTO platform.app_entitlements VALUES
        ('some', 'photos'), ('some', 'planner'), ('every', 'photos'), ('unknown', 'photos');
    `);
    const of = (userId: string) => loadAccountApps(client, userId);
    expect(await of("every")).toEqual({ kind: "all" });
    expect(await of("some")).toEqual({ kind: "list", apps: new Set(["photos", "planner"]) });
    expect(await of("none")).toEqual({ kind: "list", apps: new Set() });
    // A list without an account's row limits nobody (F95).
    expect(await of("unknown")).toEqual({ kind: "all" });
    expect(await of("nobody")).toEqual({ kind: "all" });
  });
});
