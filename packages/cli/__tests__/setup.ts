/**
 * Every test file gets a throwaway STARKEEP_DIR unless it set its own, because
 * several modules resolve it when they load, and app-client refuses the real
 * `~/.starkeep` under a test runner.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.STARKEEP_DIR ??= mkdtempSync(join(tmpdir(), "cli-test-"));

// The cloud database's ledger and flag stand in for the cluster, at this
// checkout's newest migration, so a test that reaches an update never opens
// a connection (STA-295). The key is cloud-database.ts's
// CLOUD_DATABASE_TEST_KEY; importing that module here would load it before
// a test file's mocks of its imports.
const { beforeEach } = await import("vitest");
const { fakeCloudDatabaseAccess, resetFakeCloudDatabase } = await import("./fake-cloud-database");
(globalThis as Record<symbol, unknown>)[Symbol.for("starkeep.cli.cloud-database")] =
  fakeCloudDatabaseAccess;
beforeEach(() => resetFakeCloudDatabase());
