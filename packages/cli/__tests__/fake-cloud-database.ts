/**
 * A stand-in for the cloud database's ledger and maintenance flag, which
 * every CLI unit test starts with at this checkout's newest migration
 * (STA-295). A test that needs another state changes `fakeCloudDatabase`.
 */
import type {
  CloudLedgerRow,
  MaintenanceRow,
} from "@starkeep/admin-installer/dsql-migrations/state";
import { CLOUD_MIGRATION_CATALOG } from "@starkeep/admin-installer/dsql-migrations/catalog";
import type { CloudDatabaseAccess } from "../src/commands/cloud-database";

export const fakeCloudDatabase = {
  ledger: null as CloudLedgerRow[] | null,
  maintenance: null as MaintenanceRow | null,
  /** Whether the cloud answers its health and a sample read after an upgrade. */
  serves: true,
  /** Whether the code the cloud runs reads the maintenance flag. */
  codeReadsFlag: true,
  /** The flag's writes, in order: the migration set, or "cleared". */
  flagWrites: [] as string[],
};

/** The ledger of a cloud that holds `migrations`: by default, every one this checkout knows. */
export function currentLedger(
  migrations: readonly { id: string; kind: string }[] = CLOUD_MIGRATION_CATALOG,
): CloudLedgerRow[] {
  return migrations.map((m) => ({
    id: m.id,
    kind: m.kind as CloudLedgerRow["kind"],
    startedAt: "2026-12-01T00:00:00Z",
    finishedAt: "2026-12-01T00:00:01Z",
    build: "abc",
  }));
}

export function resetFakeCloudDatabase(): void {
  fakeCloudDatabase.ledger = currentLedger();
  fakeCloudDatabase.maintenance = null;
  fakeCloudDatabase.serves = true;
  fakeCloudDatabase.codeReadsFlag = true;
  fakeCloudDatabase.flagWrites = [];
}

export const fakeCloudDatabaseAccess: CloudDatabaseAccess = {
  async read() {
    return {
      ledger: fakeCloudDatabase.ledger,
      maintenance: fakeCloudDatabase.maintenance,
    };
  },
  async setUpgrading(_io, migrationId, build) {
    // A cloud from before the ledger has no flag table either.
    if (fakeCloudDatabase.ledger === null) {
      throw new Error('relation "platform.maintenance" does not exist');
    }
    fakeCloudDatabase.flagWrites.push(migrationId);
    fakeCloudDatabase.maintenance = {
      upgradingSince: new Date().toISOString(),
      migrationId,
      build,
    } as MaintenanceRow;
  },
  async clearUpgrading() {
    fakeCloudDatabase.flagWrites.push("cleared");
    fakeCloudDatabase.maintenance = null;
  },
  async serves() {
    return fakeCloudDatabase.serves;
  },
  async codeReadsFlag() {
    return fakeCloudDatabase.codeReadsFlag;
  },
};
