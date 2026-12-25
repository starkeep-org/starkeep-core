/**
 * The batch contract against the cloud's adapter on Postgres (PGlite), under
 * the guards that the cloud's connections run with. Aurora DSQL reports a
 * conflict only at COMMIT and limits a transaction's rows, which PGlite does
 * not. `batch.test.ts` covers both.
 */
import { afterAll, afterEach, describe, it } from "vitest";
import {
  batchConformance,
  batchInterruptionConformance,
  type InterruptibleBatchHarness,
  type Interruption,
} from "@starkeep/storage-adapter/conformance/batch";
import { AuroraDsqlDatabaseAdapter } from "../../src/adapter.js";
import { guardNodeWatermarks } from "../../src/node-watermarks.js";
import { assertOwnerScoped } from "../../src/owner-scope.js";
import { guardSingleFlight } from "../../src/single-flight.js";
import { createCloudSchema } from "../pg-cloud-schema.js";
import { createDatabasePool } from "../pglite-pool.js";

const pool = createDatabasePool();
afterEach(() => pool.releaseAll());
afterAll(() => pool.closeAll());

async function open(): Promise<InterruptibleBatchHarness> {
  const pg = await pool.takeDatabase();
  await createCloudSchema(pg);
  let plan: { at: number; how: Interruption } | null = null;
  let count = 0;
  let stopped = false;

  async function connect(): Promise<AuroraDsqlDatabaseAdapter> {
    const adapter = new AuroraDsqlDatabaseAdapter(
      { hostname: "pglite", region: "local" },
      {
        createClient: async () =>
          guardSingleFlight(
            guardNodeWatermarks({
              async query(text, values) {
                assertOwnerScoped(text);
                const run = async () => {
                  const result = await pg.query(text, values as unknown[] | undefined);
                  return { rows: result.rows as Record<string, unknown>[] };
                };
                if (stopped) throw new Error("the process has stopped");
                if (!plan || ++count !== plan.at) return run();
                if (plan.how === "error") throw new Error("the database refused the statement");
                stopped = true;
                if (plan.how === "stop-after") await run();
                throw new Error("the process stopped");
              },
              async end() {},
            }),
            { onOverlap: "throw" },
          ),
      },
      "member",
    );
    await adapter.init();
    return adapter;
  }

  let adapter = await connect();
  return {
    get adapter() {
      return adapter;
    },
    statements: {
      interrupt(at, how) {
        plan = { at, how };
        count = 0;
      },
      async recover() {
        const wasStopped = stopped;
        plan = null;
        stopped = false;
        if (!wasStopped) return;
        // The server ends the transaction of a connection that is gone.
        await pg.exec("ROLLBACK");
        adapter = await connect();
      },
    },
  };
}

describe("batch contract — AuroraDsqlDatabaseAdapter", () => {
  for (const { name, run } of [...batchConformance, ...batchInterruptionConformance]) {
    it(name, () => run(open));
  }
});
