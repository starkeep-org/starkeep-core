/**
 * The batch contract against SQLite. `batch-conformance.node.test.ts` runs the
 * same cases on a file, where a stop closes the connection.
 */
import { describe, it } from "vitest";
import {
  batchConformance,
  batchInterruptionConformance,
  batchSharedConnectionConformance,
} from "@starkeep/storage-adapter/conformance/batch";
import { nodeSqliteDriver } from "../src/node-driver.js";
import { openBatchStore } from "./helpers/batch-store.js";

describe("batch contract — SqliteDatabaseAdapter", () => {
  for (const { name, run } of [
    ...batchConformance,
    ...batchInterruptionConformance,
    ...batchSharedConnectionConformance,
  ]) {
    it(name, () => run(() => openBatchStore(nodeSqliteDriver, ":memory:")));
  }
});
