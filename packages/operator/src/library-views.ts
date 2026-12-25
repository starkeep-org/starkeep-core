/**
 * Who views whose library (STA-461), for a cloud operator to see and to end.
 * admin-web's Users section and `starkeep user views` both call these functions.
 *
 * A member starts a view in an app, and the cloud data server alone writes one.
 * The installer's Postgres role, as which these calls run, may read and delete
 * the rows of `platform.library_views` and can neither add nor change one.
 */
import { isRetryableDsqlConflict } from "@starkeep/admin-installer/retry-on-access-denied";
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import type { CompiledQuery } from "kysely";
import type { AdminCredentials } from "./admin-session";
import { compiler, installerPool, type InstallerPoolOptions } from "./installer-db";

/** One person's view of another person's library in one app. */
export interface LibraryView {
  readonly id: string;
  readonly ownerEmail: string;
  readonly viewerEmail: string;
  readonly app: { readonly id: string; readonly name: string };
}

/** The cloud's database as the signed-in admin, or null when the config names none. */
export function viewsDatabase(
  admin: AdminCredentials,
  config: { readonly auroraEndpoint?: unknown; readonly stackPrefix?: unknown },
): InstallerPoolOptions | null {
  const { auroraEndpoint: hostname, stackPrefix } = config;
  if (typeof hostname !== "string" || typeof stackPrefix !== "string") return null;
  return { hostname, stackPrefix, region: admin.region, credentials: admin.stsCredentials };
}

/** Postgres's code for a table that does not exist. A cloud from before the views has none. */
const UNDEFINED_TABLE = "42P01";

async function rowsOf<Row>(options: InstallerPoolOptions, query: CompiledQuery): Promise<Row[]> {
  const pool = await installerPool(options);
  try {
    return (await pool.query(query.sql, [...query.parameters])).rows as Row[];
  } catch (err) {
    if ((err as { code?: unknown }).code === UNDEFINED_TABLE) return [];
    throw err;
  } finally {
    await pool.end().catch(() => {});
  }
}

/** Every view of the cloud, by the owner's address. A link that nobody accepted is no view. */
export async function readLibraryViews(options: InstallerPoolOptions): Promise<LibraryView[]> {
  const rows = await rowsOf<{
    id: string;
    owner_user_id: string;
    owner_email: string;
    viewer_user_id: string;
    viewer_email: string;
    app_id: string;
    name: string | null;
  }>(
    options,
    compiler
      .selectFrom(`${CLOUD_TABLES.libraryViews} as v`)
      .leftJoin(`${CLOUD_TABLES.appRegistry} as r`, "r.app_id", "v.app_id")
      .select([
        "v.id",
        "v.owner_user_id",
        "v.owner_email",
        "v.viewer_user_id",
        "v.viewer_email",
        "v.app_id",
        "r.name",
      ])
      .where("v.viewer_user_id", "is not", null)
      .orderBy("v.owner_email")
      .orderBy("v.viewer_email")
      .orderBy("v.id")
      .compile(),
  );
  // Two links accepted in the same moment can leave two rows for one view.
  const seen = new Set<string>();
  const isFirst = (key: string) => !seen.has(key) && seen.add(key);
  return rows
    .filter((r) => isFirst(JSON.stringify([r.owner_user_id, r.viewer_user_id, r.app_id])))
    .map((r) => ({
      id: r.id,
      ownerEmail: r.owner_email,
      viewerEmail: r.viewer_email,
      app: { id: r.app_id, name: r.name ?? r.app_id },
    }));
}

/**
 * End a view, with every other row of the same two people and app. Answers the
 * two addresses, or null when no view has the ID.
 */
export async function endLibraryView(
  options: InstallerPoolOptions,
  id: string,
): Promise<Pick<LibraryView, "ownerEmail" | "viewerEmail"> | null> {
  const query = compiler
    .deleteFrom(`${CLOUD_TABLES.libraryViews} as v`)
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom(`${CLOUD_TABLES.libraryViews} as named`)
          .select("named.id")
          .where("named.id", "=", id)
          .whereRef("named.owner_user_id", "=", "v.owner_user_id")
          .whereRef("named.viewer_user_id", "=", "v.viewer_user_id")
          .whereRef("named.app_id", "=", "v.app_id"),
      ),
    )
    .returning(["v.owner_email", "v.viewer_email"])
    .compile();
  const end = () => rowsOf<{ owner_email: string; viewer_email: string }>(options, query);
  // DSQL refuses the later of two writes at once, such as a member's own end.
  const [ended] = await end().catch((err: unknown) => {
    if (isRetryableDsqlConflict(err)) return end();
    throw err;
  });
  return ended ? { ownerEmail: ended.owner_email, viewerEmail: ended.viewer_email } : null;
}
