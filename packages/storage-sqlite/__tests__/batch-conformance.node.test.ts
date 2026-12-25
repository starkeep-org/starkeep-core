/** The batch contract on a file, where a stop leaves the transaction to the next process. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import {
  batchConformance,
  batchInterruptionConformance,
  batchSharedConnectionConformance,
} from "@starkeep/storage-adapter/conformance/batch";
import { nodeSqliteDriver } from "../src/node-driver.js";
import { openBatchStore } from "./helpers/batch-store.js";

let folder: string;
let files = 0;
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "starkeep-batch-"));
});
afterAll(() => rmSync(folder, { recursive: true, force: true }));

describe("batch contract — SqliteDatabaseAdapter on a file", () => {
  for (const { name, run } of [
    ...batchConformance,
    ...batchInterruptionConformance,
    ...batchSharedConnectionConformance,
  ]) {
    it(name, () => run(() => openBatchStore(nodeSqliteDriver, join(folder, `${++files}.db`))));
  }
});
