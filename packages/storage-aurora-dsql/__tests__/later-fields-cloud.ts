/**
 * A cloud on PGlite whose app gains the field `due`, with the registry entry
 * and the statements of an update in the order in which `runAppInstallDdl` runs
 * them. `packages/admin-installer` tests the install itself.
 */
import type { PGlite } from "@electric-sql/pglite";
import { appSyncableTableInfo } from "@starkeep/common-data-api";
import { pgColumnType, type LogicalColumnType } from "@starkeep/protocol-primitives";
import { createAppNodeWatermarks } from "./pg-cloud-schema.js";

export const APP = "todo";
export const TABLE = "tasks";
export const TASKS = `app_data.${APP}__${TABLE}`;

const column = (name: string, type: LogicalColumnType = "text") =>
  ({ name, type, notNull: false, primaryKey: false }) as const;
export const ID = { name: "id", type: "text", notNull: true, primaryKey: true } as const;
const FIELDS = [column("title"), column("done", "boolean")];
export const V1 = [ID, ...FIELDS];
export const V2 = [...V1, column("due", "timestamp")];

const later = (added: readonly string[]) => (added.length > 0 ? { added } : {});
const entryOf = (columns: typeof V1, added: readonly string[]) => ({
  ...appSyncableTableInfo(TABLE, columns),
  fieldHlcs: true as const,
  ...later(added),
});

export async function createTodoCloud(pg: PGlite, columns: typeof V1 = V1) {
  const declared = columns
    .map((c) => `"${c.name}" ${pgColumnType(c.type)}${c.primaryKey ? " NOT NULL" : ""}`)
    .join(", ");
  await pg.exec(`
    CREATE SCHEMA IF NOT EXISTS app_data;
    CREATE SCHEMA IF NOT EXISTS platform;
    CREATE TABLE ${TASKS} (user_id TEXT NOT NULL, ${declared}, updated_at TEXT NOT NULL,
      node_id TEXT NOT NULL, deleted_at TEXT, _starkeep_field_hlcs TEXT, PRIMARY KEY (user_id, id));
    CREATE TABLE platform.app_syncable_namespaces
      (app_id TEXT PRIMARY KEY, tables_json TEXT, files_enabled BOOLEAN);
  `);
  await createAppNodeWatermarks(pg, `app_data.${APP}__`);
  let declares = columns;
  let added: string[] = [];
  const register = () =>
    pg.query(
      `INSERT INTO platform.app_syncable_namespaces VALUES ($1, $2, false)
       ON CONFLICT (app_id) DO UPDATE SET tables_json = excluded.tables_json`,
      [APP, JSON.stringify([entryOf(declares, added)])],
    );
  await register();
  return {
    /** The statements of an update, one by one, so that a test can run something between them. */
    update: (to: typeof V1 = V2) => {
      const { length } = columns;
      const gains = to.slice(length).filter((c) => !added.includes(c.name));
      return [
        async () => {
          added = [...added, ...gains.map((c) => c.name)];
          await register();
        },
        ...gains.map(
          (c) => () =>
            pg.query(`ALTER TABLE ${TASKS} ADD COLUMN "${c.name}" ${pgColumnType(c.type)}`),
        ),
        async () => {
          declares = to;
          await register();
        },
      ];
    },
  };
}
export type TodoCloud = Awaited<ReturnType<typeof createTodoCloud>>;
