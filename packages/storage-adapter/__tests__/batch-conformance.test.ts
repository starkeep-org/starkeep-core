/** The batch contract against the in-memory store, which the sync tests use. */
import { describe, it } from "vitest";
import { batchConformance, batchSharedConnectionConformance } from "../src/conformance/batch.js";
import { MockDatabaseAdapter } from "../src/mock/mock-database-adapter.js";

describe("batch contract — MockDatabaseAdapter", () => {
  for (const { name, run } of [...batchConformance, ...batchSharedConnectionConformance]) {
    it(name, () =>
      run(async () => {
        const adapter = new MockDatabaseAdapter();
        await adapter.init();
        return { adapter };
      }),
    );
  }
});
