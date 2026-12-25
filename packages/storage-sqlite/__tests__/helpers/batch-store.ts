import type { RawDatabase } from "@starkeep/storage-adapter";
import type {
  InterruptibleBatchHarness,
  Interruption,
} from "@starkeep/storage-adapter/conformance/batch";
import { SqliteDatabaseAdapter, type SqliteDriver } from "../../src/adapter.js";

/** A store whose connection lets one chosen statement go wrong. */
export async function openBatchStore(
  driver: SqliteDriver,
  path: string,
): Promise<InterruptibleBatchHarness> {
  let plan: { at: number; how: Interruption } | null = null;
  let count = 0;
  let stopped = false;

  function statement<T>(run: () => T): T {
    if (stopped) throw new Error("the process has stopped");
    if (!plan || ++count !== plan.at) return run();
    if (plan.how === "error") throw new Error("the database refused the statement");
    stopped = true;
    if (plan.how === "stop-after") run();
    throw new Error("the process stopped");
  }

  let raw: RawDatabase;
  const interrupted: SqliteDriver = {
    open(file) {
      raw = driver.open(file);
      return {
        exec: (sql) => statement(() => raw.exec(sql)),
        prepare(sql) {
          const prepared = raw.prepare(sql);
          return {
            run: (...params) => statement(() => prepared.run(...params)),
            get: (...params) => statement(() => prepared.get(...params)),
            all: (...params) => statement(() => prepared.all(...params)),
          };
        },
      };
    },
    close: () => driver.close(raw),
  };

  let adapter = new SqliteDatabaseAdapter({ path, driver: interrupted });
  await adapter.init();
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
        if (path === ":memory:") {
          // The rows live in this connection alone, so only its transaction ends.
          try {
            raw.exec("ROLLBACK");
          } catch {
            // The process stopped outside a transaction.
          }
          return;
        }
        await adapter.close();
        adapter = new SqliteDatabaseAdapter({ path, driver: interrupted });
        await adapter.init();
      },
    },
  };
}
