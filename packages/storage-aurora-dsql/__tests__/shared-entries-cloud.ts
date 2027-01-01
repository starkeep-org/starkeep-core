import type { PGlite } from "@electric-sql/pglite";
import { cloudAppTable, pgColumnType, type LogicalColumnType } from "@starkeep/protocol-primitives";
import {
  sharedTableInfo,
  sharedTableToCreate,
  type DeclaredSharedTable,
} from "@starkeep/common-data-api";
import { guardNodeWatermarks } from "../src/node-watermarks.js";
import { PG_RAW_PARSERS } from "../src/pg-timestamps.js";
import { guardSingleFlight } from "../src/single-flight.js";
import type { DatabaseClient } from "../src/types.js";
import { createAppNodeWatermarks } from "./pg-cloud-schema.js";

/** A PGlite client with the guards of the cloud. `before` sees each statement, and may refuse it. */
export function guardedClient(
  pg: PGlite,
  before: (sql: string) => Promise<void> | void = () => {},
): DatabaseClient {
  const raw: DatabaseClient = {
    async query(sql, values) {
      await before(sql);
      const { rows } = await pg.query(sql, values, { parsers: PG_RAW_PARSERS });
      return { rows: rows as Record<string, unknown>[] };
    },
    async end() {},
  };
  return guardSingleFlight(guardNodeWatermarks(raw), { onOverlap: "throw" });
}

/** The shared tables of one app, as the installer creates them on a cloud. */
export async function installSharedTables(
  pg: PGlite,
  appId: string,
  tables: readonly DeclaredSharedTable[],
): Promise<void> {
  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS app_data;
    CREATE SCHEMA IF NOT EXISTS platform;
    CREATE TABLE IF NOT EXISTS platform.app_syncable_namespaces
      (app_id text PRIMARY KEY, tables_json text NOT NULL, files_enabled boolean NOT NULL,
       shared_tables_json text, shared_files_enabled boolean, group_tables_json text);
  `);
  for (const declared of tables) {
    const table = sharedTableToCreate(declared);
    const columns = table.columns.map(
      (c: { name: string; type: LogicalColumnType; notNull?: boolean; primaryKey?: boolean }) =>
        `"${c.name}" ${pgColumnType(c.type)}${c.notNull || c.primaryKey ? " NOT NULL" : ""}`,
    );
    const key = declared.columns.filter((c) => c.primaryKey).map((c) => `"${c.name}"`);
    await pg.exec(`
      CREATE TABLE ${cloudAppTable(appId, table.name)} (user_id text NOT NULL, ${columns.join(", ")},
        updated_at text NOT NULL, node_id text NOT NULL, deleted_at text,
        PRIMARY KEY (user_id, ${key.join(", ")}));
    `);
  }
  await createAppNodeWatermarks(pg, cloudAppTable(appId, ""));
  await registerSharedTables(pg, appId, tables);
}

/**
 * What the installed version of the app declares, also with another mark or rule
 * than before. `data` is the ID of the stored data, and none as before the IDs.
 */
export async function registerSharedTables(
  pg: PGlite,
  appId: string,
  tables: readonly DeclaredSharedTable[],
  data?: string,
): Promise<void> {
  const listed = (groups: boolean) => {
    const infos = tables
      .filter((t) => (t.in === "groups") === groups)
      .map((t) => ({ ...sharedTableInfo(t), data }));
    return infos.length > 0 ? JSON.stringify(infos) : null;
  };
  await pg.query(
    `INSERT INTO platform.app_syncable_namespaces
       (app_id, tables_json, files_enabled, shared_tables_json, group_tables_json)
     VALUES ($1, '[]', false, $2, $3)
     ON CONFLICT (app_id) DO UPDATE SET
       shared_tables_json = excluded.shared_tables_json,
       group_tables_json = excluded.group_tables_json`,
    [appId, listed(false), listed(true)],
  );
}
