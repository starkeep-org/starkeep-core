/**
 * Which cloud apps each account may use (STA-351), as admin-web and
 * `starkeep user` read and save it.
 *
 * `platform.accounts` holds one row per account that an operator set, and
 * `platform.app_entitlements` the apps of each limited account. "All apps" and
 * a missing row mean every app for an account with common data, and no app for
 * one without: {@link effectiveApps}. The cloud data server enforces the
 * choice; nothing here limits what a computer runs.
 *
 * Every call opens its own connection as `<stackPrefix>_installer`, the
 * Postgres role the admin role maps to.
 */
import { CloudDatabaseBehindError } from "@starkeep/admin-installer/dsql-migrations/state";
import { isRetryableDsqlConflict } from "@starkeep/admin-installer/retry-on-access-denied";
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import type { CompiledQuery } from "kysely";
import type pg from "pg";
import { compiler, installerPool, type InstallerPoolOptions } from "./installer-db";
import { UserInputError, UserRefusal } from "./user-errors";

/** Every app, those installed later included, or exactly the apps listed by ID. */
export type AppChoice = "all" | readonly string[];

/**
 * What a stored choice allows. An account without common data may use the apps
 * on its list alone, so "all" allows none. The stored choice stays, and counts
 * again once the account has common data.
 */
export function effectiveApps(stored: AppChoice | undefined, commonData: boolean): AppChoice {
  const choice = stored ?? "all";
  return choice === "all" && !commonData ? [] : choice;
}

/** An app that an operator can choose for an account. */
export interface CloudAppName {
  readonly id: string;
  readonly name: string;
  /** Whether the app reads or writes files of common data. */
  readonly usesCommonData: boolean;
}

/** The platform's own entries in the registry. Every account needs them. */
const BUILT_IN_APPS = ["starkeep-drive", "cloud-data-server"];

/** Postgres's codes for a missing table and a missing column, as before a platform update. */
const BEHIND = ["42P01", "42703"];

type Queryable = Pick<pg.PoolClient, "query">;

export const run = <Row extends pg.QueryResultRow>(on: Queryable, query: CompiledQuery) =>
  on.query<Row>(query.sql, [...query.parameters]);

export async function withInstaller<T>(
  options: InstallerPoolOptions,
  act: (pool: pg.Pool) => Promise<T>,
): Promise<T> {
  const pool = await installerPool(options);
  try {
    return await act(pool);
  } catch (err) {
    if (BEHIND.includes((err as { code?: string }).code ?? ""))
      throw new UserRefusal(new CloudDatabaseBehindError().message);
    throw err;
  } finally {
    await pool.end().catch(() => {});
  }
}

/** Every stored choice by account. An account that nobody set is absent. */
export async function readAccountApps(
  options: InstallerPoolOptions,
): Promise<Map<string, AppChoice>> {
  // One statement, so a save that lands meanwhile never shows half of itself.
  const query = compiler
    .selectFrom(`${CLOUD_TABLES.accounts} as a`)
    .leftJoin(`${CLOUD_TABLES.appEntitlements} as e`, "e.user_id", "a.user_id")
    .select(["a.user_id", "a.all_apps", "e.app_id"])
    .orderBy("e.app_id")
    .compile();
  const { rows } = await withInstaller(options, (pool) =>
    run<{ user_id: string; all_apps: boolean; app_id: string | null }>(pool, query),
  );
  const choices = new Map<string, "all" | string[]>();
  for (const row of rows) {
    if (row.all_apps) {
      choices.set(row.user_id, "all");
      continue;
    }
    const apps = choices.get(row.user_id) ?? [];
    if (apps !== "all" && row.app_id !== null) apps.push(row.app_id);
    choices.set(row.user_id, apps);
  }
  return choices;
}

/** The apps an operator can choose, phone-only ones included, by name. */
export async function installedCloudApps(options: InstallerPoolOptions): Promise<CloudAppName[]> {
  const query = compiler
    .selectFrom(`${CLOUD_TABLES.appRegistry} as r`)
    .select(["r.app_id", "r.name"])
    .select((eb) =>
      eb
        .exists(
          eb
            .selectFrom(`${CLOUD_TABLES.accessGrants} as g`)
            .select("g.app_id")
            .whereRef("g.app_id", "=", "r.app_id"),
        )
        .as("uses_common_data"),
    )
    .where("r.app_id", "not in", BUILT_IN_APPS)
    .compile();
  const { rows } = await withInstaller(options, (pool) =>
    run<{ app_id: string; name: string | null; uses_common_data: boolean }>(pool, query),
  );
  return rows
    .map((r) => ({
      id: r.app_id,
      name: r.name ?? r.app_id,
      usesCommonData: r.uses_common_data,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Refuses a choice that names an app outside `installedAppIds`. */
export function requireInstalled(choice: AppChoice, installedAppIds: readonly string[]): void {
  if (choice === "all") return;
  const unknown = choice.find((id) => !installedAppIds.includes(id));
  if (unknown !== undefined)
    throw new UserInputError(`No app called ${unknown} is installed in the cloud.`);
}

function saveStatements(
  userId: string,
  choice: AppChoice,
  installedAppIds: readonly string[],
): CompiledQuery[] {
  const allApps = choice === "all";
  const account = compiler
    .insertInto(CLOUD_TABLES.accounts)
    .values({ user_id: userId, all_apps: allApps })
    .onConflict((oc) => oc.column("user_id").doUpdateSet({ all_apps: allApps }))
    .compile();
  const entitlements = compiler
    .deleteFrom(CLOUD_TABLES.appEntitlements)
    .where("user_id", "=", userId);
  if (allApps) return [account, entitlements.compile()];

  // The operator chose among installed apps only. The row of an app that was
  // uninstalled with its data kept stays, so a reinstall brings it back.
  const dropped = installedAppIds.filter((id) => !choice.includes(id));
  return [
    account,
    ...(dropped.length > 0 ? [entitlements.where("app_id", "in", dropped).compile()] : []),
    ...(choice.length > 0
      ? [
          compiler
            .insertInto(CLOUD_TABLES.appEntitlements)
            .values([...new Set(choice)].map((app_id) => ({ user_id: userId, app_id })))
            .onConflict((oc) => oc.columns(["user_id", "app_id"]).doNothing())
            .compile(),
        ]
      : []),
  ];
}

async function inTransaction(pool: pg.Pool, statements: readonly CompiledQuery[]): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    for (const statement of statements) await run(client, statement);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Run `statements` as one save, which the installer's role commits whole or not at all. */
export async function saveAsInstaller(
  options: InstallerPoolOptions,
  statements: readonly CompiledQuery[],
): Promise<void> {
  await withInstaller(options, async (pool) => {
    try {
      await inTransaction(pool, statements);
    } catch (err) {
      // DSQL refuses the later of two overlapping saves, mostly at COMMIT.
      // The repeat makes the last save win.
      if (!isRetryableDsqlConflict(err)) throw err;
      await inTransaction(pool, statements);
    }
  });
}

/** Save what `userId` may use. `installedAppIds` are the apps the operator chose among. */
export async function saveAccountApps(
  options: InstallerPoolOptions,
  userId: string,
  choice: AppChoice,
  installedAppIds: readonly string[],
): Promise<void> {
  requireInstalled(choice, installedAppIds);
  await saveAsInstaller(options, saveStatements(userId, choice, installedAppIds));
}
