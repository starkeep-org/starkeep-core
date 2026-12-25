/**
 * admin-web's cloud sections against a cloud database on other upgrades
 * than this checkout (STA-295): the cloud-list route reads the ledger first
 * and answers with the command that fixes a mismatch, never a database
 * error. The installer's pool stands in for the cluster.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_MIGRATION_CATALOG } from "@starkeep/admin-installer/dsql-migrations/catalog";
import { jsonRequest, makeDataDir } from "./helpers";

process.env.STARKEEP_DIR = makeDataDir("adminweb-cloud-database-version-");

const cloud = vi.hoisted(() => ({
  ledger: null as Array<{ id: string; kind: string; finished_at: string | null }> | null,
  listed: 0,
}));

vi.mock("../src/lib/installer-dsql", () => ({
  openInstallerPool: async () => ({
    pool: {
      async query(text: string) {
        if (text.includes("information_schema.tables")) {
          return { rows: [{ n: cloud.ledger === null ? 0 : 1 }] };
        }
        if (text.includes("schema_migrations")) {
          return {
            rows: (cloud.ledger ?? []).map((r) => ({
              ...r,
              started_at: "2026-12-09T00:00:00Z",
              build: "abc",
            })),
          };
        }
        throw new Error(`relation does not exist: ${text}`);
      },
      async end() {},
    },
  }),
}));
vi.mock("@starkeep/operator/cloud-registry", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/cloud-registry")>()),
  listCloudApps: async () => {
    cloud.listed++;
    return [];
  },
}));

const { POST } = await import("../src/routes/apps-cloud-list");

const BASELINE = { id: "0001_baseline", kind: "additive", finished_at: "2026-12-09T00:00:01Z" };
/** The ledger of a cloud on every upgrade that this checkout knows. */
const CURRENT = CLOUD_MIGRATION_CATALOG.map(({ id, kind }) => ({
  id,
  kind,
  finished_at: "2026-12-09T00:00:01Z",
}));

async function list() {
  const res = await POST(jsonRequest("/api/apps/cloud/list", {}));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

beforeEach(() => {
  cloud.ledger = CURRENT;
  cloud.listed = 0;
});

describe("the cloud sections' database check", () => {
  it("names the upgrade this checkout does not know, and the command (MIGRATE-018)", async () => {
    cloud.ledger = [
      ...CURRENT,
      { id: "0900_rename_tables", kind: "breaking", finished_at: "2026-12-09T00:02:00Z" },
    ];
    expect(await list()).toEqual({
      status: 409,
      body: {
        error:
          "The cloud database holds upgrade 0900_rename_tables, which this checkout does not know. Run `starkeep update --platform`.",
        database: true,
      },
    });
    expect(cloud.listed).toBe(0);
  });

  it("names the upgrade the cloud database lacks, and the command, with no database error (MIGRATE-019)", async () => {
    cloud.ledger = [BASELINE];
    expect(await list()).toEqual({
      status: 409,
      body: {
        error: `The cloud database is at 0001_baseline and this build needs ${CURRENT.at(-1)!.id}. Run \`starkeep update --platform\`.`,
        database: true,
      },
    });
    expect(cloud.listed).toBe(0);
  });

  it("names the missing upgrade when the cloud database already holds a later one", async () => {
    cloud.ledger = CURRENT.filter((row) => row.id !== "0006_field_hlcs");
    expect((await list()).body.error).toBe(
      `The cloud database is at ${CURRENT.at(-1)!.id} and this build needs 0006_field_hlcs. Run \`starkeep update --platform\`.`,
    );
  });

  it("sends a cloud from before the ledger to the command without naming a missing upgrade (MIGRATE-019)", async () => {
    cloud.ledger = null;
    const { status, body } = await list();
    expect(status).toBe(409);
    expect(body.error).toBe(
      "The cloud database needs its first upgrade. Run `starkeep update --platform`.",
    );
  });

  it("lists the cloud's apps as before when the database is ahead by upgrades that only add tables (MIGRATE-020)", async () => {
    cloud.ledger = [
      ...CURRENT,
      { id: "0900_add_table", kind: "additive", finished_at: "2026-12-09T00:02:00Z" },
    ];
    expect(await list()).toEqual({ status: 200, body: { apps: [] } });
    expect(cloud.listed).toBe(1);
  });
});
