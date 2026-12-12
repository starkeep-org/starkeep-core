/**
 * The `gatherAppTables` step of the cloud database: every app's own schema,
 * `app_<app>`, gives its tables to one schema as `<app>__<table>`.
 *
 * A run can stop after any statement, and DSQL runs each one alone, so the
 * step reads the catalog for what is left. A table on its way is called
 * `<app>$_<table>`. No app and no table may hold a `$`, so a later run never
 * takes a table on its way for one that an app named so.
 *
 * Postgres moves a table's rows, keys, indexes and grants with it. Only the
 * schema's own rights are new: each app's role gets `USAGE` on the one schema,
 * and no default privilege, so it reaches no table that it did not reach before.
 */
import type { MigrationStep } from "@starkeep/storage-adapter";
import { MAX_NAME_LENGTH, appTableObjectName } from "../cloud-app-tables";
import { retryOnDsqlConflict } from "../retry-on-access-denied";
import type { SqlRunner } from "./state";

export type GatherAppTables = Extract<MigrationStep, { kind: "gatherAppTables" }>;

/** What DSQL answers once a cluster holds its 10 schemas. */
const LIMIT_REACHED = "54000";
const ON_ITS_WAY = "$_";

const q = (...names: string[]) => names.map((n) => `"${n.replaceAll('"', '""')}"`).join(".");

async function tablesOf(run: SqlRunner, schema: string): Promise<string[]> {
  const { rows } = await run(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind = 'r' ORDER BY 1`,
    [schema],
  );
  return rows.map((r) => String(r.name));
}

async function ownersOfSchemas(run: SqlRunner): Promise<Map<string, string>> {
  const { rows } = await run(
    `SELECT n.nspname AS name, r.rolname AS owner
     FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner ORDER BY 1`,
  );
  return new Map(rows.map((r) => [String(r.name), String(r.owner)]));
}

/**
 * The apps' own schemas. The target can be one of them: an app called `data`
 * has its tables in `app_data`, and its role owns that schema.
 */
async function appSchemas(
  run: SqlRunner,
  step: GatherAppTables,
  rolePrefix: string,
): Promise<string[]> {
  const isTarget = (name: string, owner: string) =>
    name === step.to && owner !== `${rolePrefix}${step.to.slice(step.from.length)}`;
  return [...(await ownersOfSchemas(run))]
    .filter(([name, owner]) => name.startsWith(step.from) && !isTarget(name, owner))
    .map(([name]) => name);
}

/** The start of every app's database role, which shares the installer role's prefix. */
export function appRolePrefix(installer: string): string {
  return installer.replace(/_installer$/, "_app_");
}

/**
 * Why the step cannot run: two tables would get one name, or a name is longer
 * than the database keeps. Null when it can. Changes nothing.
 */
export async function whyTablesCannotGather(
  run: SqlRunner,
  step: GatherAppTables,
  installer: string,
): Promise<string | null> {
  const names = new Set<string>();
  for (const schema of await appSchemas(run, step, appRolePrefix(installer))) {
    const app = schema.slice(step.from.length);
    for (const table of await tablesOf(run, schema)) {
      if (table.includes(ON_ITS_WAY)) continue;
      const name = `${app}__${table}`;
      if (names.has(name)) return `it would give two tables the name ${name}`;
      if (name.length > MAX_NAME_LENGTH)
        return `the name ${name} is longer than the ${MAX_NAME_LENGTH} characters that the cloud database keeps`;
      names.add(name);
    }
  }
  return null;
}

/** Give an index of `table` a name that no other app's table or index can have. */
async function renameIndex(
  run: SqlRunner,
  schema: string,
  table: string,
  index: string,
): Promise<void> {
  const final = table.replace(ON_ITS_WAY, "__");
  const constraint = await run(
    `SELECT k.conname AS name FROM pg_constraint k
     JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2 AND k.contype = 'p' AND k.conname = $3`,
    [schema, table, index],
  );
  if (constraint.rows.length > 0) {
    await run(
      `ALTER TABLE ${q(schema, table)} RENAME CONSTRAINT ${q(index)} TO ${q(appTableObjectName(final, "pk"))}`,
    );
    return;
  }
  // DSQL renames no plain index, so a copy takes its place. The copy comes
  // first: a run that stops between the two leaves the table its index.
  const { rows } = await run(
    `SELECT a.attname AS name, i.indkey::text AS columns, i.indnkeyatts AS keys, a.attnum AS number
     FROM pg_index i
     JOIN pg_class x ON x.oid = i.indexrelid
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.oid
     WHERE n.nspname = $1 AND x.relname = $2 AND a.attnum > 0`,
    [schema, index],
  );
  const names = new Map(rows.map((r) => [String(r.number), String(r.name)]));
  const columns = String(rows[0]!.columns)
    .split(" ")
    .slice(0, Number(rows[0]!.keys))
    .map((number) => names.get(number)!);
  const copy = appTableObjectName(final, ...columns);
  await run(
    `CREATE INDEX ASYNC IF NOT EXISTS ${q(copy)} ON ${q(schema, table)} (${columns.map((c) => q(c)).join(", ")})`,
  );
  await untilIndexIsReady(run, schema, copy);
  await run(`DROP INDEX IF EXISTS ${q(schema, index)}`);
}

/** DSQL builds an index in the background, for about ten minutes at most here. */
async function untilIndexIsReady(run: SqlRunner, schema: string, index: string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    const { rows } = await run(
      `SELECT i.indisvalid AS ready FROM pg_index i
       JOIN pg_class x ON x.oid = i.indexrelid JOIN pg_namespace n ON n.oid = x.relnamespace
       WHERE n.nspname = $1 AND x.relname = $2`,
      [schema, index],
    );
    if (rows[0]?.ready === true) return;
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`the cloud database did not finish the index ${index}`);
}

/**
 * Stop when another table has a name that `table` still needs on its way from
 * `schema` to `target`. An install from an older checkout can make an app's
 * table again while the move runs, and Postgres then names the table that holds
 * the app's rows. The message names a table to drop only when the database just
 * showed it empty. The step drops none itself, because it moves stored rows.
 */
async function refuseSecondTable(
  run: SqlRunner,
  step: GatherAppTables,
  schema: string,
  table: string,
  target: string,
): Promise<void> {
  const onItsWay = table.includes(ON_ITS_WAY)
    ? table
    : `${schema.slice(step.from.length)}${ON_ITS_WAY}${table}`;
  const final = onItsWay.replace(ON_ITS_WAY, "__");
  // One read shows both tables, so a table that another run moves counts once.
  const { rows } = await run(
    `SELECT n.nspname AS schema, c.relname AS name FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind = 'r' AND ((n.nspname = $1 AND c.relname IN ($2, $3))
       OR (n.nspname = $4 AND c.relname IN ($3, $5)))
     ORDER BY n.nspname = $1 AND c.relname = $2 DESC, 1, 2`,
    // The last name is for the last schema: a table that waits in `via` never takes it there.
    [schema, table, onItsWay, target, target === step.to ? final : onItsWay],
  );
  const [own, other] = rows.map((r) => ({
    schema: String(r.schema),
    name: q(String(r.schema), String(r.name)),
    table: String(r.name),
  }));
  if (!own || !other || own.schema !== schema || own.table !== table) return;
  const both = `${own.name} and ${other.name}`;
  for (const { name } of [own, other]) {
    const { rows: found } = await run(`SELECT EXISTS (SELECT 1 FROM ${name}) AS filled`);
    if (found[0]!.filled === false)
      throw new Error(
        `two tables need the name ${final}: ${both}. Drop ${name}, which has no rows, and run the update again`,
      );
  }
  throw new Error(
    `two tables need the name ${final}, and both hold rows: ${both}. Drop neither, because each can hold rows that the other lacks`,
  );
}

/** Move `table`, already under its name on the way, from `schema` to `target`. */
async function moveTable(
  run: SqlRunner,
  schema: string,
  table: string,
  target: string,
): Promise<void> {
  const { rows } = await run(
    `SELECT x.relname AS name FROM pg_index i
     JOIN pg_class x ON x.oid = i.indexrelid
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2
       AND EXISTS (SELECT 1 FROM pg_class o JOIN pg_namespace m ON m.oid = o.relnamespace
                   WHERE m.nspname = $3 AND o.relname = x.relname)
     ORDER BY 1`,
    [schema, table, target],
  );
  for (const row of rows) await renameIndex(run, schema, table, String(row.name));
  await run(`ALTER TABLE ${q(schema, table)} SET SCHEMA ${q(target)}`);
}

/** Give a moved table its last name. */
async function nameTable(run: SqlRunner, schema: string, table: string): Promise<void> {
  const final = table.replace(ON_ITS_WAY, "__");
  await run(`ALTER TABLE ${q(schema, table)} RENAME TO ${q(final)}`);
}

/** Move every table out of an app's schema, and drop the schema. */
async function emptySchema(
  run: SqlRunner,
  step: GatherAppTables,
  schema: string,
  target: string,
): Promise<void> {
  const app = schema.slice(step.from.length);
  for (const table of await tablesOf(run, schema)) {
    await refuseSecondTable(run, step, schema, table, target);
    let name = table;
    if (!name.includes(ON_ITS_WAY)) {
      name = `${app}${ON_ITS_WAY}${table}`;
      await run(`ALTER TABLE ${q(schema, table)} RENAME TO ${q(name)}`);
    }
    await moveTable(run, schema, name, target);
    if (target === step.to) await nameTable(run, target, name);
  }
  const { rows } = await run(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 ORDER BY 1`,
    [schema],
  );
  if (rows.length > 0)
    throw new Error(`the schema ${schema} still holds ${rows.map((r) => r.name).join(", ")}`);
  // CASCADE takes the schema's default privileges with it, and no data.
  await run(`DROP SCHEMA IF EXISTS ${q(schema)} CASCADE`);
}

/** Create the one schema, or free its place first. */
async function createTarget(
  run: SqlRunner,
  step: GatherAppTables,
  schemas: readonly string[],
): Promise<void> {
  const create = () => run(`CREATE SCHEMA IF NOT EXISTS ${q(step.to)}`);
  if (schemas.includes(step.to)) {
    // An app called `data`: its tables wait in `via` while its schema goes.
    await emptySchema(run, step, step.to, step.via);
    await create();
    return;
  }
  if ((await ownersOfSchemas(run)).has(step.to)) return;
  try {
    await create();
  } catch (err) {
    if ((err as { code?: unknown }).code !== LIMIT_REACHED || schemas.length === 0) throw err;
    const sizes = await Promise.all(
      schemas.map(async (schema) => ({ schema, n: (await tablesOf(run, schema)).length })),
    );
    const smallest = sizes.sort((a, b) => a.n - b.n || a.schema.localeCompare(b.schema))[0]!;
    await emptySchema(run, step, smallest.schema, step.via);
    await create();
  }
}

export async function gatherAppTables(
  connection: SqlRunner,
  step: GatherAppTables,
  installer: string,
): Promise<void> {
  const run: SqlRunner = (text, values) =>
    retryOnDsqlConflict("app tables", () => connection(text, values));
  const rolePrefix = appRolePrefix(installer);
  await createTarget(run, step, await appSchemas(run, step, rolePrefix));
  // What an earlier run or the line above left on its way.
  for (const table of await tablesOf(run, step.to)) {
    if (!table.includes(ON_ITS_WAY)) continue;
    await refuseSecondTable(run, step, step.to, table, step.to);
    await nameTable(run, step.to, table);
  }
  for (const table of await tablesOf(run, step.via)) {
    if (!table.includes(ON_ITS_WAY)) continue;
    await refuseSecondTable(run, step, step.via, table, step.to);
    await moveTable(run, step.via, table, step.to);
    await nameTable(run, step.to, table);
  }
  for (const schema of await appSchemas(run, step, rolePrefix)) {
    await emptySchema(run, step, schema, step.to);
  }
  const { rows } = await run(`SELECT rolname AS name FROM pg_roles ORDER BY 1`);
  for (const { name } of rows) {
    if (String(name).startsWith(rolePrefix))
      await run(`GRANT USAGE ON SCHEMA ${q(step.to)} TO ${q(String(name))}`);
  }
}
