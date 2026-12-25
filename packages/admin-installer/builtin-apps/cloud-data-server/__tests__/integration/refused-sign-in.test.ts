/**
 * What an upload stores when the database refuses the sign-in in the middle of
 * it (STA-543). The real handler, client factory and store run on PGlite over a
 * stand-in `pg` client that refuses one statement. PGlite has one session, so a
 * connection that ends rolls back its open transaction, as a server does.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import { appCall, context, setCloudEnv, standInAws } from "../app-calls.js";
import { installUserTokenFixture } from "../user-token.js";
import { createCloudSchema } from "../../../../../storage-aurora-dsql/__tests__/pg-cloud-schema.js";

const db = vi.hoisted(() => ({
  pg: null as PGlite | null,
  /** The statements of the transaction that is open, or was open last. */
  sent: [] as string[],
  /** Which statement of the next transaction to refuse, once. BEGIN is 1. */
  refuseAt: 0,
}));

vi.mock("pg", async (importOriginal) => {
  const actual = await importOriginal<typeof import("pg")>();
  class StandInClient {
    private open = true;
    private inTransaction = false;
    on(): this {
      return this;
    }
    async connect(): Promise<void> {}
    async query(text: string, values?: unknown[]) {
      if (!this.open) throw new Error("Client was closed and is not queryable");
      if (text === "BEGIN") {
        this.inTransaction = true;
        db.sent = [];
      }
      if (this.inTransaction && db.sent.push(text) === db.refuseAt) {
        db.refuseAt = 0;
        if (text === "BEGIN") this.inTransaction = false;
        await this.end();
        throw Object.assign(new Error("unable to accept connection, access denied"), {
          code: "28000",
        });
      }
      const result = await db.pg!.query(text, values);
      if (text === "COMMIT" || text === "ROLLBACK") this.inTransaction = false;
      return result;
    }
    async end(): Promise<void> {
      if (this.open && this.inTransaction) await db.pg!.query("ROLLBACK");
      this.open = false;
    }
  }
  return { ...actual, default: { ...actual.default, Client: StandInClient } };
});

beforeAll(async () => {
  setCloudEnv();
  standInAws();
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
  db.pg = new PGlite();
  await createCloudSchema(db.pg);
  await db.pg.exec(
    `INSERT INTO platform.access_grants (app_id, type_id, access) VALUES ('photos', 'image/jpeg', 'readwrite')`,
  );
});

afterAll(async () => {
  await db.pg?.close();
});

it("stores nothing of an upload refused at any statement, answers 500, and stores the next one (CLOUD-RUN-700)", async () => {
  const { token } = await installUserTokenFixture();
  const { handler } = await import("../../src/api-handler.js");
  const upload = async (at: number) => {
    const photo = {
      type: "image/jpeg",
      contentType: "image/jpeg",
      contentHash: String(at).repeat(64),
      sizeBytes: 3,
    };
    return (await handler(appCall("photos", "POST", "/data/records", token, photo), context))
      .statusCode;
  };
  const stored = async () => {
    const { rows } = await db.pg!.query<{ records: number; marks: string[] }>(
      `SELECT (SELECT count(*)::int FROM common_data.records) AS records,
              (SELECT array_agg(updated_at) FROM common_data.node_watermarks_records) AS marks`,
    );
    return rows[0]!;
  };

  expect(await upload(0)).toBe(201);
  const statements = db.sent.map((text) => text.split(" ")[0]);
  expect(statements).toEqual(["BEGIN", "insert", "insert", "COMMIT"]);

  const outcomes = [];
  for (const [i, statement] of statements.entries()) {
    const before = await stored();
    db.refuseAt = i + 1;
    const status = await upload(i + 1);
    const after = await stored();
    const next = await upload(i + 1);
    outcomes.push({
      statement,
      status,
      records: after.records - before.records,
      marksMoved: JSON.stringify(after.marks) !== JSON.stringify(before.marks),
      next,
    });
  }
  expect(outcomes).toEqual(
    statements.map((statement) => ({
      statement,
      status: 500,
      records: 0,
      marksMoved: false,
      next: 201,
    })),
  );
});
