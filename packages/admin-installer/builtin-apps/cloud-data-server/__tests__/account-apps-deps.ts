/**
 * The consent pages' check of an account's apps, on a suite's own database:
 * the real check, so a suite scripts the stored choice and not the answer.
 */
import type { PGlite } from "@electric-sql/pglite";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { mayUseApp, refuseAccountApp } from "../src/account-apps.js";
import type { ConnectDeps } from "../src/connect-routes.js";

export function accountAppDeps(
  openClient: () => Promise<DatabaseClient>,
): Pick<ConnectDeps, "mayUseApp" | "refuseApp"> {
  return {
    mayUseApp: (userId, appId, options) => mayUseApp(userId, appId, openClient, options),
    refuseApp: (userId, appId, options) => refuseAccountApp(userId, appId, openClient, options),
  };
}

/** Store the choice that `userId` may use these apps alone. */
export async function storeOnlyApps(
  pg: PGlite,
  userId: string,
  ...appIds: string[]
): Promise<void> {
  await pg.query(
    `INSERT INTO platform.accounts VALUES ($1, false) ON CONFLICT (user_id) DO NOTHING`,
    [userId],
  );
  await pg.query(`DELETE FROM platform.app_entitlements WHERE user_id = $1`, [userId]);
  for (const appId of appIds) {
    await pg.query(`INSERT INTO platform.app_entitlements VALUES ($1, $2)`, [userId, appId]);
  }
}
