/**
 * A cloud database with no schema left, for the suite that runs
 * `0003_app_data` on one (`full-database.test.ts`). Aurora DSQL allows ten
 * schemas, so the upgrade can create `app_data` only once it freed a place.
 *
 * The functions take the connection, so a unit test runs them on PGlite.
 */
import { eventually } from "@starkeep/e2e";
import { appPgRole } from "../../packages/admin-installer/src/cloud-app-tables.js";
import { appSchemas, ownSchemas, type Sql } from "./cloud-database.js";
import type { LiveDeployment } from "./region.js";

/** What DSQL answers to the schema after the tenth. */
export const TOO_MANY_SCHEMAS = "54000";
const FILLER = "e2e_filler_";

/**
 * Why a suite may not change a stack for good, or null for a disposable test
 * stack. A stack is disposable when its prefix starts with `sktest`, no
 * deployment on this computer has the prefix, and its database has no deletion
 * protection, which the cloud data server's install gives to every real one
 * (`scripts/teardown-cloud-data-server.sh` goes by the same rule). Without
 * `cluster`, the check reads the prefix alone and needs no request to AWS.
 */
export function whyNotDisposable(
  prefix: string,
  live: readonly LiveDeployment[],
  cluster?: { deletionProtectionEnabled?: boolean; tags?: Record<string, string> },
): string | null {
  if (!prefix.startsWith("sktest"))
    return `${prefix} is no test stack: its prefix does not start with "sktest".`;
  const owner = live.find((d) => d.stackPrefix === prefix);
  if (owner) return `${prefix} is the deployment that ${owner.configPath} names.`;
  if (!cluster) return null;
  if (cluster.deletionProtectionEnabled !== false)
    return `${prefix}'s database has deletion protection, so it may hold real data.`;
  const stack = cluster.tags?.["starkeep:stackPrefix"];
  if (stack !== prefix) return `The database belongs to ${stack ?? "no stack"}, not to ${prefix}.`;
  return null;
}

/**
 * Two made-up apps as an earlier release installed them. A key and an index of
 * the first table of each have one name, each in its own schema, so their move
 * needs an index built and another dropped. Their names start with a digit. The
 * second app's other tables give the move a length that a test can stop in. No
 * journey builds such apps.
 */
const MADE_UP_APPS = [
  { id: "2do", tables: ["list_notes"] },
  { id: "2do-list", tables: ["notes", ...Array.from({ length: 8 }, (_, n) => `page_${n + 1}`)] },
];
const oldSchema = (appId: string) => `app_${appId.replace(/-/g, "_")}`;

/** Install the made-up apps' roles, schemas and tables, each with one row. Safe to run again. */
export async function addMadeUpApps(sql: Sql, stackPrefix: string): Promise<void> {
  for (const { id, tables } of MADE_UP_APPS) {
    const role = appPgRole(stackPrefix, id);
    const schema = oldSchema(id);
    const roles = await sql(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role]);
    if (roles.length === 0) await sql(`CREATE ROLE "${role}" LOGIN`);
    await sql(`GRANT "${role}" TO admin`);
    await sql(`CREATE SCHEMA IF NOT EXISTS "${schema}" AUTHORIZATION "${role}"`);
    await sql(`GRANT ALL PRIVILEGES ON SCHEMA "${schema}" TO "${role}"`);
    await sql(`ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" GRANT ALL ON TABLES TO "${role}"`);
    for (const table of tables) {
      await sql(
        `CREATE TABLE IF NOT EXISTS "${schema}"."${table}" (
           user_id text NOT NULL, id text NOT NULL, updated_at text NOT NULL, node_id text NOT NULL,
           CONSTRAINT "pk_${schema}_${table}" PRIMARY KEY (user_id, id))`,
      );
      await sql(
        `CREATE INDEX ASYNC IF NOT EXISTS "idx_${schema}_${table}_updated_at"
           ON "${schema}"."${table}" (user_id, updated_at)`,
      );
      await sql(
        `INSERT INTO "${schema}"."${table}" VALUES ('e2e-made-up', $1, 't', 'n')
         ON CONFLICT DO NOTHING`,
        [`${id} ${table}`],
      );
    }
    // DSQL builds an index in the background; an installed app's is ready.
    await eventually(
      async () => {
        const building = await sql(
          `SELECT 1 FROM pg_index i
           JOIN pg_class x ON x.oid = i.indexrelid JOIN pg_namespace n ON n.oid = x.relnamespace
           WHERE n.nspname = $1 AND NOT i.indisvalid`,
          [schema],
        );
        if (building.length > 0)
          throw new Error(`${building.length} indexes of ${id} are not ready.`);
      },
      { timeoutMs: 10 * 60_000, intervalMs: 2_000 },
    );
  }
}

/** Remove what is left of the made-up apps after the move. */
export async function removeMadeUpApps(sql: Sql, stackPrefix: string): Promise<void> {
  for (const { id, tables } of MADE_UP_APPS) {
    const role = appPgRole(stackPrefix, id);
    for (const table of tables)
      await sql(`DROP TABLE IF EXISTS app_data."${id.replace(/-/g, "_")}__${table}"`);
    if ((await sql(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role])).length === 0) continue;
    await sql(`REVOKE ALL ON SCHEMA app_data FROM "${role}"`);
    await sql(`DROP ROLE "${role}"`);
  }
}

/** Create empty schemas until the database refuses one more, and answer their names. */
export async function fillSchemas(sql: Sql): Promise<string[]> {
  const fillers = (await ownSchemas(sql)).filter((name) => name.startsWith(FILLER));
  for (let n = fillers.length + 1; n <= 10; n++) {
    const name = `${FILLER}${n}`;
    try {
      await sql(`CREATE SCHEMA ${name}`);
    } catch (err) {
      if ((err as { code?: string }).code === TOO_MANY_SCHEMAS) return fillers;
      throw err;
    }
    fillers.push(name);
  }
  throw new Error(
    "The database took ten more schemas, so it has no limit that the suite can meet.",
  );
}

export async function removeFillers(sql: Sql, fillers: readonly string[]): Promise<void> {
  for (const name of fillers) await sql(`DROP SCHEMA IF EXISTS ${name}`);
}

/** The rows of every table of `schemas`, as text in one order, by the table's name in `app_data`. */
export async function rowsOf(
  sql: Sql,
  schemas: readonly string[],
): Promise<Record<string, string[]>> {
  const tables = await sql<{ schema: string; name: string }>(
    `SELECT n.nspname AS schema, c.relname AS name
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND n.nspname = ANY($1) ORDER BY 1, 2`,
    [schemas],
  );
  const found: Record<string, string[]> = {};
  for (const { schema, name } of tables) {
    const rows = await sql(`SELECT * FROM "${schema}"."${name}"`);
    const moved = schema === "app_data" ? name : `${schema.slice("app_".length)}__${name}`;
    found[moved] = rows.map((row) => JSON.stringify(row)).sort();
  }
  return found;
}

/**
 * How far the move of the app tables is: the tables that wait in `platform`
 * while the upgrade frees a schema, and whether a table or an app's schema is
 * still on its way. `started` is false before the first change.
 */
export async function moveProgress(
  sql: Sql,
): Promise<{ inPlatform: string[]; started: boolean; unfinished: boolean }> {
  const tables = await sql<{ schema: string; name: string }>(
    `SELECT n.nspname AS schema, c.relname AS name
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND strpos(c.relname, '$') > 0 ORDER BY 2`,
  );
  const schemas = await ownSchemas(sql);
  return {
    inPlatform: tables.filter((t) => t.schema === "platform").map((t) => t.name),
    started: tables.length > 0 || schemas.includes("app_data"),
    unfinished: tables.length > 0 || (await appSchemas(sql)).length > 0,
  };
}

/** The upgrades that the database finished, without the cleanup rows. */
export async function finishedUpgrades(sql: Sql): Promise<string[]> {
  const rows = await sql<{ id: string }>(
    `SELECT id FROM platform.schema_migrations
     WHERE finished_at IS NOT NULL AND strpos(id, '/') = 0 ORDER BY id`,
  );
  return rows.map((r) => r.id);
}
