/**
 * A stand-in for the cloud database's ledger and maintenance flag, which
 * every CLI unit test starts with at this checkout's newest migration
 * (STA-295). A test that needs another state changes `fakeCloudDatabase`.
 */
import type {
  CloudLedgerRow,
  MaintenanceRow,
} from "@starkeep/admin-installer/dsql-migrations/state";
import {
  CLOUD_MIGRATION_CATALOG,
  type CloudCatalogEntry,
} from "@starkeep/admin-installer/dsql-migrations/catalog";
import { platformRefusal } from "../../admin-installer/builtin-apps/cloud-data-server/src/platform-state";
import type { CloudDatabaseAccess } from "../src/commands/cloud-database";

export const fakeCloudDatabase = {
  ledger: null as CloudLedgerRow[] | null,
  maintenance: null as MaintenanceRow | null,
  /** Whether the cloud answers its health and a sample read after an upgrade. */
  serves: true,
  /** Whether the code the cloud runs reads the maintenance flag. */
  codeReadsFlag: true,
  /** The upgrades that the code the cloud runs knows. An install replaces them. */
  codeCatalog: [...CLOUD_MIGRATION_CATALOG] as readonly { id: string; kind: string }[],
  /** Why the upgrades that change stored data cannot run on this database, or null. */
  cannotRun: null as string | null,
  /** The upgrades that each check asked about. */
  checked: [] as string[][],
  /** The flag's writes, in order: the migration set, or "cleared". */
  flagWrites: [] as string[],
  /** Whether the connection drops before the flag is set. */
  setFails: false,
  /** Whether the flag's setting reaches the database and its answer gets lost. */
  setAnswerLost: false,
  /** Whether the flag's clearing reaches the database and its answer gets lost. */
  clearAnswerLost: false,
};

/**
 * What a member's request gets now, by the cloud data server's own rule. Code
 * from before the flag serves whatever the database says.
 */
export function memberAnswer(): number {
  const { maintenance, ledger, codeCatalog, codeReadsFlag } = fakeCloudDatabase;
  if (!codeReadsFlag) return 200;
  const catalog = codeCatalog as readonly CloudCatalogEntry[];
  return platformRefusal({ maintenance, ledger }, catalog)?.statusCode ?? 200;
}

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
  fakeCloudDatabase.codeCatalog = [...CLOUD_MIGRATION_CATALOG];
  fakeCloudDatabase.cannotRun = null;
  fakeCloudDatabase.checked = [];
  fakeCloudDatabase.flagWrites = [];
  fakeCloudDatabase.setFails = false;
  fakeCloudDatabase.setAnswerLost = false;
  fakeCloudDatabase.clearAnswerLost = false;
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
    if (fakeCloudDatabase.setFails) throw new Error("Connection terminated");
    if (fakeCloudDatabase.maintenance) return null;
    fakeCloudDatabase.flagWrites.push(migrationId);
    const upgradingSince = new Date().toISOString();
    fakeCloudDatabase.maintenance = { upgradingSince, migrationId, build };
    if (fakeCloudDatabase.setAnswerLost) throw new Error("Connection terminated");
    return upgradingSince;
  },
  async takeOver(_io, since) {
    const { maintenance } = fakeCloudDatabase;
    if (maintenance?.upgradingSince !== since) return null;
    const upgradingSince = new Date(Date.parse(since) + 1).toISOString();
    fakeCloudDatabase.maintenance = { ...maintenance, upgradingSince };
    return upgradingSince;
  },
  async clearUpgrading(_io, since) {
    const { maintenance } = fakeCloudDatabase;
    if (maintenance?.upgradingSince !== since) return maintenance === null;
    fakeCloudDatabase.flagWrites.push("cleared");
    fakeCloudDatabase.maintenance = null;
    if (fakeCloudDatabase.clearAnswerLost) throw new Error("Connection terminated");
    return true;
  },
  async whyUpgradesCannotRun(_io, ids) {
    fakeCloudDatabase.checked.push([...ids]);
    return fakeCloudDatabase.cannotRun;
  },
  async serves() {
    return fakeCloudDatabase.serves;
  },
  async codeReadsFlag() {
    return fakeCloudDatabase.codeReadsFlag;
  },
  async codeNeeds() {
    const { codeReadsFlag, codeCatalog } = fakeCloudDatabase;
    return codeReadsFlag ? (codeCatalog.at(-1)?.id ?? null) : null;
  },
};
