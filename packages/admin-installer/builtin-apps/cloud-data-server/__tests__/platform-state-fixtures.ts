/** Platform states for the cloud data server's tests (STA-295). */
import {
  CLOUD_MIGRATION_CATALOG,
  type CloudCatalogEntry,
} from "../../../src/dsql-migrations/catalog";
import type { PlatformState } from "../src/platform-state.js";

/** The state of a database at this build's newest migration, with no flag. */
export function currentPlatformState(
  catalog: readonly CloudCatalogEntry[] = CLOUD_MIGRATION_CATALOG,
): PlatformState {
  return {
    maintenance: null,
    ledger: catalog.map((m) => ({
      id: m.id,
      kind: m.kind,
      startedAt: "2026-12-09T00:00:00.000Z",
      finishedAt: "2026-12-09T00:00:00.000Z",
      build: "test",
    })),
  };
}
