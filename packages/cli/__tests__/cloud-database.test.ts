/**
 * How `starkeep update --platform` tells whether the cloud's code reads the
 * maintenance flag: from the sync version its health reports (STA-295,
 * CLOUD-SETUP-230). The cloud's health is stood in for. Also what it asks the
 * database before an upgrade, over a stand-in catalog.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const KEY = Symbol.for("starkeep.cli.cloud-database");
const store = globalThis as Record<symbol, unknown>;
let saved: unknown;

/** The apps' schemas of the stand-in database, each with its tables. */
const catalog = vi.hoisted(() => ({ schemas: {} as Record<string, string[]>, ended: 0 }));
vi.mock("../src/cloud", async (original) => ({
  ...(await original<typeof import("../src/cloud")>()),
  adminCredentialsOrSignIn: async () => ({ region: "us-east-1", stsCredentials: {} }),
}));
vi.mock("@starkeep/operator/cloud-registry", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/cloud-registry")>()),
  installerPool: async () => ({
    query: async (text: string, values: string[] = []) => ({
      rows: /FROM pg_class/.test(text)
        ? (catalog.schemas[values[0]!] ?? []).map((name) => ({ name }))
        : Object.keys(catalog.schemas).map((name) => ({ name, owner: `my_stack_${name}` })),
    }),
    end: async () => void catalog.ended++,
  }),
}));

const { cloudCodeReadsFlag, cloudCodeNeeds, whyUpgradesCannotRun } =
  await import("../src/commands/cloud-database");
const { createIo } = await import("../src/io");

const io = createIo({ json: false, cwd: process.cwd(), interactive: false, stdout: () => {} });

beforeAll(() => {
  // This file tests the real reads, not the shared stand-in.
  saved = store[KEY];
  delete store[KEY];
  writeFileSync(
    join(process.env.STARKEEP_DIR!, "config.json"),
    JSON.stringify({
      apiGatewayUrl: "https://cloud.example/",
      auroraEndpoint: "db.example",
      stackPrefix: "my-stack",
    }),
  );
});

afterAll(() => {
  store[KEY] = saved;
  vi.unstubAllGlobals();
});

function health(answer: () => Promise<Response>) {
  const seen: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    seen.push(String(url));
    return answer();
  });
  return seen;
}

describe("the upgrade that the cloud's code needs", () => {
  it("is the one its health names", async () => {
    health(async () =>
      Response.json({ syncProtocolVersion: 2, databaseUpgrade: "0002_common_data" }),
    );
    expect(await cloudCodeNeeds(io)).toBe("0002_common_data");
  });

  it("is the baseline for release 1, whose health names a sync version alone", async () => {
    health(async () => Response.json({ status: "ok", syncProtocolVersion: 1 }));
    expect(await cloudCodeNeeds(io)).toBe("0001_baseline");
  });

  it("is unknown for later code that names none, for older code, and without an answer", async () => {
    health(async () => Response.json({ status: "ok", syncProtocolVersion: 2 }));
    expect(await cloudCodeNeeds(io)).toBeNull();
    health(async () => Response.json({ status: "ok", protocolVersion: "1.2.0" }));
    expect(await cloudCodeNeeds(io)).toBeNull();
    health(async () => new Response("bad gateway", { status: 502 }));
    expect(await cloudCodeNeeds(io)).toBeNull();
  });
});

describe("whether the cloud's code reads the maintenance flag", () => {
  it("says yes when the cloud's health reports its sync version", async () => {
    const seen = health(async () => Response.json({ status: "ok", syncProtocolVersion: 2 }));
    expect(await cloudCodeReadsFlag(io)).toBe(true);
    expect(seen).toEqual(["https://cloud.example/health"]);
  });

  it("says no for code from before the flag, whose health reports no sync version", async () => {
    health(async () => Response.json({ status: "ok", protocolVersion: "1.2.0" }));
    expect(await cloudCodeReadsFlag(io)).toBe(false);
  });

  it("says no when the health check fails, which takes the safe path", async () => {
    health(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await cloudCodeReadsFlag(io)).toBe(false);
    health(async () => new Response("bad gateway", { status: 502 }));
    expect(await cloudCodeReadsFlag(io)).toBe(false);
  });
});

describe("whether the database can take an upgrade (MIGRATE-035)", () => {
  const ask = (...ids: string[]) => whyUpgradesCannotRun(io, ids);

  it("names the table name that two apps would share", async () => {
    catalog.schemas = { app_planner: ["daily__notes"], app_planner__daily: ["notes"] };
    expect(await ask("0002_common_data", "0003_app_data")).toBe(
      "Upgrade 0003_app_data cannot run: it would give two tables the name planner__daily__notes. Nothing was changed.",
    );
    // The upgrade that moves no app's table is free to run.
    expect(await ask("0002_common_data")).toBeNull();
    expect(catalog.ended).toBe(2);
  });

  it("finds nothing in the way of apps with names of their own", async () => {
    // The app `data` has the new schema's name already.
    catalog.schemas = { app_planner: ["notes"], app_data: ["notes"], common_data: ["records"] };
    expect(await ask("0003_app_data")).toBeNull();
  });

  it("counts the tables of an app called data, whose schema has the new schema's name", async () => {
    catalog.schemas = { app_data: ["x__notes"], app_data__x: ["notes"] };
    expect(await ask("0003_app_data")).toContain("the name data__x__notes");
  });
});
