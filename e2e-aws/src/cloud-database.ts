/**
 * The cloud database as the suites read it: as `admin` with the operator's AWS
 * credentials, as an app's role through the app's real IAM role, and as the
 * installer's role, which checks an install and an upgrade.
 */
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import { eventually } from "@starkeep/e2e";
import pg from "pg";
import {
  APP_TABLES_SQL,
  TABLE_COUNT_SQL,
  appPgRole,
  cloudAppTablesFrom,
} from "../../packages/admin-installer/src/cloud-app-tables.js";
import { CLOUD_MAINTENANCE_TABLE } from "../../packages/admin-installer/src/dsql-migrations/catalog.js";
import { installerPgUser } from "../../packages/admin-installer/src/dsql-schema-init.js";
import { retryOnDsqlConflict } from "../../packages/admin-installer/src/retry-on-access-denied.js";
import { roleChain } from "../../packages/admin-installer/src/session.js";
import type { AdminSession } from "./installers.js";
import type { TestStackConfig } from "./run-state.js";

/** One statement on the cloud database, answered with its rows. */
export type Sql = <T = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<T[]>;

async function connect(host: string, user: string, password: string): Promise<pg.Client> {
  const client = new pg.Client({
    host,
    user,
    database: "postgres",
    ssl: { rejectUnauthorized: true },
    password,
  });
  client.on("error", () => {});
  await client.connect();
  return client;
}

/** Run `body` over one connection, and close the connection. */
async function over<T>(client: pg.Client, body: (sql: Sql) => Promise<T>): Promise<T> {
  try {
    return await body(
      async <R>(text: string, values: unknown[] = []) =>
        (await client.query(text, values)).rows as R[],
    );
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * The database as `admin`, with a connection of its own for each statement. A
 * statement that DSQL refuses for a conflict changed nothing and runs again.
 */
export function adminSql(host: string, region: string): Sql {
  return <T>(text: string, values: unknown[] = []) =>
    retryOnDsqlConflict("a suite's statement", async () => {
      const signer = new DsqlSigner({ hostname: host, region });
      const client = await connect(host, "admin", await signer.getDbConnectAdminAuthToken());
      return over(client, (sql) => sql<T>(text, values));
    });
}

/** Run `body` as `admin` over one connection, for reads that follow each other fast. */
export async function asAdmin<T>(
  host: string,
  region: string,
  body: (sql: Sql) => Promise<T>,
): Promise<T> {
  const signer = new DsqlSigner({ hostname: host, region });
  return over(await connect(host, "admin", await signer.getDbConnectAdminAuthToken()), body);
}

export interface RoleAccess {
  config: TestStackConfig;
  region: string;
  session: AdminSession;
}

/**
 * Run `body` as the database role of `appId`, reached as the cloud data server
 * reaches it: the app's IAM role signs the connection. Manager assumes the role
 * here, as an install does to write the app's first file.
 */
export async function asAppRole<T>(
  { config, region, session }: RoleAccess,
  appId: string,
  body: (sql: Sql) => Promise<T>,
): Promise<T> {
  const account = config.managerRoleArn!.split(":")[4]!;
  const credentials = await roleChain(
    [
      config.managerRoleArn!,
      `arn:aws:iam::${account}:role/${config.stackPrefix}-app-${appId}-role`,
    ],
    {
      region,
      sessionPrefix: "e2e-app-role",
      baseCredentials: { ...session.awsCredentials, expiration: new Date(Date.now() + 3_600_000) },
    },
  );
  const host = config.auroraEndpoint!;
  const signer = new DsqlSigner({ hostname: host, region, credentials });
  // DSQL refuses a role for up to some minutes after an install bound it again.
  const client = await eventually(
    async () =>
      connect(host, appPgRole(config.stackPrefix, appId), await signer.getDbConnectAuthToken()),
    { timeoutMs: 5 * 60_000, intervalMs: 5_000 },
  );
  return over(client, body);
}

/** Run `body` as the installer's role, which reads the catalog before an install and an upgrade. */
export async function asInstaller<T>(
  { config, region, session }: RoleAccess,
  body: (sql: Sql) => Promise<T>,
): Promise<T> {
  const host = config.auroraEndpoint!;
  const signer = new DsqlSigner({
    hostname: host,
    region,
    credentials: session.awsCredentials,
  });
  const user = installerPgUser(config.stackPrefix);
  return over(await connect(host, user, await signer.getDbConnectAuthToken()), body);
}

/** The SQLSTATE that refuses `statement`, or "allowed". */
export async function refusalOf(sql: Sql, statement: string): Promise<string> {
  try {
    await sql(statement);
    return "allowed";
  } catch (err) {
    return (err as { code?: string }).code ?? String(err);
  }
}

/** What Postgres answers a role without the right to do it. */
export const INSUFFICIENT_PRIVILEGE = "42501";

/** Every schema that Starkeep or a suite made, in order. */
export async function ownSchemas(sql: Sql): Promise<string[]> {
  const rows = await sql<{ name: string }>(
    `SELECT n.nspname AS name FROM pg_namespace n
     WHERE n.nspname !~ '^pg_' AND n.nspname NOT IN ('information_schema', 'public', 'sys')
     ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

/** Each app's schema from before the move. */
export async function appSchemas(sql: Sql): Promise<string[]> {
  const rows = await sql<{ name: string }>(
    `SELECT nspname AS name FROM pg_namespace
     WHERE starts_with(nspname, 'app_') AND nspname <> 'app_data' ORDER BY 1`,
  );
  return rows.map((r) => r.name);
}

/**
 * The rights on the app tables by the one rule: each table answers its own
 * app's role, and every app reads Drive's bytes watermark. `missing` names the
 * tables whose app cannot use them, and `foreign` every other right.
 */
export async function appTableRights(
  sql: Sql,
  stackPrefix: string,
): Promise<{ missing: string[]; foreign: string[] }> {
  const tables = await sql<{ name: string }>(
    `SELECT table_name AS name FROM information_schema.tables WHERE table_schema = 'app_data'`,
  );
  const grants = await sql<{ name: string; grantee: string; right: string }>(
    `SELECT table_name AS name, grantee, privilege_type AS right
     FROM information_schema.table_privileges
     WHERE table_schema = 'app_data' AND grantee <> grantor`,
  );
  const missing: string[] = [];
  const foreign: string[] = [];
  for (const { name } of tables) {
    const role = `${stackPrefix}_app_${name.split("__")[0]}`.toLowerCase().replace(/-/g, "_");
    const rights = grants.filter((g) => g.name === name);
    for (const right of ["SELECT", "INSERT", "UPDATE", "DELETE"])
      if (!rights.some((g) => g.grantee === role && g.right === right))
        missing.push(`${name} ${right}`);
    for (const g of rights) if (g.grantee !== role) foreign.push(`${name} ${g.grantee} ${g.right}`);
  }
  return { missing, foreign };
}

export const DRIVE_COVERAGE = "starkeep_drive___starkeep_byte_coverage";

/** An update's hold on the cloud, or null while the cloud serves. */
export async function cloudHold(sql: Sql): Promise<{ since: string; upgrade: string } | null> {
  const [row] = await sql<{ since: string; upgrade: string }>(
    `SELECT upgrading_since AS since, migration_id AS upgrade FROM ${CLOUD_MAINTENANCE_TABLE}`,
  );
  return row ?? null;
}

/** The time that a hold from `since` carries once another update took it over (CLOUD-SETUP-239). */
export const takenOver = (since: string) => new Date(Date.parse(since) + 1).toISOString();

/** Each index of the app tables as `<table>.<index>`, and the ones that are not ready. */
export async function appTableIndexes(sql: Sql): Promise<{ names: string[]; notReady: string[] }> {
  const rows = await sql<{ name: string; ready: boolean }>(
    `SELECT c.relname || '.' || x.relname AS name, i.indisvalid AS ready
     FROM pg_index i
     JOIN pg_class x ON x.oid = i.indexrelid
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'app_data' ORDER BY 1`,
  );
  return {
    names: rows.map((r) => r.name),
    notReady: rows.filter((r) => !r.ready).map((r) => r.name),
  };
}

/**
 * The facts that the install and the CLI read before they change anything,
 * as `sql`'s role reads them: every app table with the roles that may write it,
 * and the count of all tables.
 */
export async function installerFacts(sql: Sql) {
  const [count] = await sql<{ n: number }>(TABLE_COUNT_SQL);
  return {
    tableCount: Number(count!.n),
    appTables: cloudAppTablesFrom(await sql(APP_TABLES_SQL)),
  };
}

/**
 * Who owns `app_data`, and the schemas that still give a right on each later
 * table. `common_data` always does, to `user_data_owner`. A schema that the
 * upgrade dropped shows as "gone".
 */
export async function rightsByDefault(sql: Sql): Promise<{ owner: string; schemas: string[] }> {
  const [schema] = await sql<{ owner: string }>(
    `SELECT r.rolname AS owner FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner
     WHERE n.nspname = 'app_data'`,
  );
  const defaults = await sql<{ name: string }>(
    `SELECT DISTINCT coalesce(n.nspname, 'gone') AS name
     FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace ORDER BY 1`,
  );
  return { owner: schema?.owner ?? "nobody", schemas: defaults.map((r) => r.name) };
}
