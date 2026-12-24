/**
 * The name of each person (STA-463), as an admin types it in admin-web or with
 * `starkeep user name`. `platform.accounts.display_name` holds the name, beside
 * the account's choice of apps (`account-apps.ts`). Neither save touches what
 * the other one stores.
 *
 * Other people will see the name, so every page that shows one must escape it.
 */
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import { run, saveAsInstaller, withInstaller } from "./account-apps";
import { compiler, type InstallerPoolOptions } from "./installer-db";
import { UserInputError } from "./user-errors";

/** The most characters a name may have. */
export const NAME_LIMIT = 100;

/**
 * Control characters, line breaks, broken surrogates and invisible formatting
 * characters, among them the ones that turn the reading direction of the text
 * around a name. The two joiners stay, because Persian, Indic scripts and
 * emoji need them.
 */
const REFUSED = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]|(?![\u200C\u200D])\p{Cf}/u;

/** A name of which nothing shows, such as a joiner alone. */
const INVISIBLE = /^[\p{Default_Ignorable_Code_Point}\s\u2800]+$/u;

/** `typed` as a name to store, or "" for no name. Throws {@link UserInputError}. */
export function checkedName(typed: string): string {
  const name = typed.trim();
  if (REFUSED.test(name) || INVISIBLE.test(name))
    throw new UserInputError("A name cannot have line breaks or hidden characters.");
  if ([...name].length > NAME_LIMIT)
    throw new UserInputError(`A name can have at most ${NAME_LIMIT} characters.`);
  return name;
}

/** Every stored name by account. An account without a name is absent. */
export async function readAccountNames(
  options: InstallerPoolOptions,
): Promise<Map<string, string>> {
  const query = compiler
    .selectFrom(CLOUD_TABLES.accounts)
    .select(["user_id", "display_name"])
    .where("display_name", "is not", null)
    .compile();
  const { rows } = await withInstaller(options, (pool) =>
    run<{ user_id: string; display_name: string }>(pool, query),
  );
  return new Map(rows.map((row) => [row.user_id, row.display_name]));
}

/** Save the name of `userId`, or clear it with "". */
export async function saveAccountName(
  options: InstallerPoolOptions,
  userId: string,
  name: string,
): Promise<void> {
  const display_name = checkedName(name) || null;
  await saveAsInstaller(options, [
    compiler
      .insertInto(CLOUD_TABLES.accounts)
      // A new row with every app means the same as no row.
      .values({ user_id: userId, all_apps: true, display_name })
      .onConflict((oc) => oc.column("user_id").doUpdateSet({ display_name }))
      .compile(),
  ]);
}
