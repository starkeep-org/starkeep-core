/**
 * Delete a member's browser keys (STA-95): the keys a browser's offline copy
 * of an app signs its sync exchanges with.
 *
 * A browser key works only beside the member's live session cookie, so a
 * revoked session stops it within the hour its ID token lasts. Deleting the
 * keys on "Disable", "Sign out all devices" and removal from
 * `starkeep-users` stops it at once, and makes every browser register a new
 * key at the member's next sign-in.
 *
 * The delete runs as `<stackPrefix>_installer`, the Postgres role the admin
 * role maps to. The table holds public keys only.
 */
import { compiler, installerPool, type InstallerPoolOptions } from "./cloud-registry";

/** Postgres's code for a table that does not exist, as before a platform update. */
const UNDEFINED_TABLE = "42P01";

/** The statement that deletes every browser key of `userId`. */
export function forgetBrowserKeysStatement(userId: string): {
  sql: string;
  parameters: readonly unknown[];
} {
  return compiler.deleteFrom("platform.browser_keys").where("user_id", "=", userId).compile();
}

/**
 * Delete every browser key of `userId`. A cluster whose schema predates
 * browser keys holds none, so a missing table counts as done.
 */
export async function forgetBrowserKeys(
  options: InstallerPoolOptions,
  userId: string,
): Promise<void> {
  const pool = await installerPool(options);
  try {
    const { sql, parameters } = forgetBrowserKeysStatement(userId);
    await pool.query(sql, [...parameters]);
  } catch (err) {
    if ((err as { code?: unknown }).code === UNDEFINED_TABLE) return;
    throw new Error(
      `The account is signed out, but deleting its browsers' offline keys failed: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  } finally {
    await pool.end().catch(() => {});
  }
}
