/**
 * The names that an admin typed for people, in `platform.accounts`. The broker
 * reads them as Starkeep Drive. Each caller decides whose names it passes on:
 * see `answerPeople` in `app-shared-data.ts`.
 */
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import { postgresCompiler, withOccRetry, type DatabaseClient } from "@starkeep/storage-aurora-dsql";

export interface AccountName {
  readonly id: string;
  readonly name: string;
  /** Whether the stored choice of apps names the app: "All apps", or a tick for it. */
  readonly hasApp: boolean;
}

/**
 * The people with a name, or those of them whom `ids` names, in the order of
 * their names. A person without a name is missing.
 */
export async function loadAccountNames(
  client: DatabaseClient,
  appId: string,
  ids?: readonly string[],
): Promise<AccountName[]> {
  if (ids?.length === 0) return [];
  const { sql, parameters } = postgresCompiler
    .selectFrom(`${CLOUD_TABLES.accounts} as a`)
    .leftJoin(`${CLOUD_TABLES.appEntitlements} as e`, (join) =>
      join.onRef("e.user_id", "=", "a.user_id").on("e.app_id", "=", appId),
    )
    .select(["a.user_id", "a.display_name", "a.all_apps", "e.app_id"])
    .where("a.display_name", "is not", null)
    .$if(ids !== undefined, (query) => query.where("a.user_id", "in", [...(ids ?? [])]))
    .orderBy("a.display_name")
    .orderBy("a.user_id")
    .compile();
  const { rows } = await withOccRetry("account-names", () => client.query(sql, [...parameters]));
  return rows.map((row) => ({
    id: String(row["user_id"]),
    name: String(row["display_name"]),
    hasApp: row["all_apps"] === true || row["app_id"] === appId,
  }));
}
