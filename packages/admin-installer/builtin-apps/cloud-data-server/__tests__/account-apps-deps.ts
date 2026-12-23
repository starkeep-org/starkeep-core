/**
 * The decision about an account and an app, on a suite's own database: the
 * real decision, so a suite scripts the stored choice and not the answer.
 */
import type { PGlite } from "@electric-sql/pglite";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import { admit, decide, type Decider } from "../src/request-scope.js";

export function accountAppDeps(openClient: () => Promise<DatabaseClient>): Decider {
  return {
    decide: (caller, options) => decide(caller, openClient, options),
    admit: (caller, options) => admit(caller, openClient, options),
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
