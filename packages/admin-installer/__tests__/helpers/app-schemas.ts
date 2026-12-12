import type { PGlite } from "@electric-sql/pglite";

/** What an app's schema from before `0003_app_data` holds, beside the platform's own tables. */
export interface OldApp {
  id: string;
  /** Its tables, each with the columns of one declared index, if any. */
  tables: Record<string, string[]>;
}

export const oldSchema = (appId: string) => `app_${appId.replace(/-/g, "_")}`;
export const oldRole = (appId: string) => `sktest_app_${appId.replace(/-/g, "_")}`;

/**
 * One app table as release 1's install makes it: no row, and nothing at all
 * when the table is there. It throws when only the key's name is taken.
 */
export async function createOldTable(
  pg: PGlite,
  appId: string,
  table: string,
  index: string[],
): Promise<void> {
  const schema = oldSchema(appId);
  await pg.exec(`
    CREATE TABLE IF NOT EXISTS "${schema}"."${table}" (
      user_id text NOT NULL, id text NOT NULL, body text,
      updated_at text NOT NULL, node_id text NOT NULL, deleted_at text,
      CONSTRAINT "pk_${schema}_${table}" PRIMARY KEY (user_id, id)
    );
    CREATE INDEX IF NOT EXISTS "idx_${schema}_${table}_updated_at" ON "${schema}"."${table}" (user_id, updated_at);
    CREATE INDEX IF NOT EXISTS "idx_${schema}_${table}_node_watermark"
      ON "${schema}"."${table}" (user_id, node_id, updated_at);
    GRANT SELECT, INSERT, UPDATE, DELETE ON "${schema}"."${table}" TO "${oldRole(appId)}";
  `);
  if (index.length > 0)
    await pg.exec(`
      CREATE INDEX IF NOT EXISTS "idx_${schema}_${table}_${index.join("_")}"
        ON "${schema}"."${table}" (user_id, ${index.join(", ")});
    `);
}

/**
 * An app's schema as release 1's install left it: owned by the app's role,
 * with default privileges, the names of release 1's keys and indexes (cut off
 * at 63 characters, as Postgres does), and one row of `u1` in every table.
 */
export async function createOldAppSchema(pg: PGlite, app: OldApp): Promise<void> {
  const schema = oldSchema(app.id);
  const role = oldRole(app.id);
  const { rows } = await pg.query(`SELECT 1 FROM pg_roles WHERE rolname = $1`, [role]);
  if (rows.length === 0) await pg.exec(`CREATE ROLE "${role}" LOGIN`);
  await pg.exec(`
    CREATE SCHEMA "${schema}" AUTHORIZATION "${role}";
    ALTER DEFAULT PRIVILEGES IN SCHEMA "${schema}" GRANT ALL ON TABLES TO "${role}";
  `);
  if (Object.keys(app.tables).length === 0) return;
  const tables = { ...app.tables, _starkeep_sync_records: [] };
  for (const [table, index] of Object.entries(tables)) {
    await createOldTable(pg, app.id, table, index);
    await pg.exec(
      `INSERT INTO "${schema}"."${table}" VALUES ('u1', '1', '${app.id}.${table}', 't', 'n', NULL)`,
    );
  }
  await pg.exec(`
    CREATE TABLE "${schema}"._starkeep_byte_coverage (
      user_id text NOT NULL, node_id text NOT NULL, hlc text NOT NULL,
      CONSTRAINT "pk_${schema}__starkeep_byte_coverage" PRIMARY KEY (user_id, node_id)
    );
    GRANT SELECT, INSERT, UPDATE ON "${schema}"._starkeep_byte_coverage TO "${role}";
    INSERT INTO "${schema}"._starkeep_byte_coverage VALUES ('u1', '${app.id}', 'h');
    CREATE TABLE "${schema}"._starkeep_node_watermarks (
      user_id text NOT NULL, table_name text NOT NULL, node_id text NOT NULL, updated_at text NOT NULL,
      CONSTRAINT "pk_${schema}__starkeep_node_watermarks" PRIMARY KEY (user_id, table_name, node_id)
    );
    GRANT SELECT, INSERT, UPDATE, DELETE ON "${schema}"._starkeep_node_watermarks TO "${role}";
    INSERT INTO "${schema}"._starkeep_node_watermarks VALUES ('u1', '${app.id}', 'n', 't');
  `);
  if (app.id === "starkeep-drive")
    await pg.exec(`
      GRANT USAGE ON SCHEMA "${schema}" TO PUBLIC;
      GRANT SELECT ON "${schema}"._starkeep_byte_coverage TO PUBLIC;
    `);
}
