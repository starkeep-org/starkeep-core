/**
 * Who views whose library (STA-461), for the Cloud Users section. The logic
 * lives in `@starkeep/operator/library-views`, which `starkeep user views` calls
 * too. No route starts a view: only a member does, in an app.
 */
import type { AdminCredentials } from "@starkeep/operator/admin-session";
import { readStarkeepConfig } from "@starkeep/operator/config";
import { endLibraryView, readLibraryViews, viewsDatabase } from "@starkeep/operator/library-views";
import { withAdmin } from "../lib/admin-auth";

type Database = NonNullable<ReturnType<typeof viewsDatabase>>;

/** Run `act` as the signed-in admin, then answer every view. */
function answering(act?: (database: Database) => Promise<unknown>): Promise<Response> {
  return withAdmin(async (admin: AdminCredentials) => {
    try {
      const database = viewsDatabase(admin, readStarkeepConfig());
      if (!database) return Response.json({ views: [] });
      await act?.(database);
      return Response.json({ views: await readLibraryViews(database) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("[api/users/views] failed", message);
      return Response.json({ error: message }, { status: 500 });
    }
  });
}

/** Every view between two members. */
export async function LIST(_req: Request): Promise<Response> {
  return answering();
}

/** End a view. Body: `{ id }`. A view that is already gone counts as ended. */
export async function END(req: Request): Promise<Response> {
  const { id } = (await req.json()) as { id?: unknown };
  if (typeof id !== "string" || id === "")
    return Response.json({ error: "id is required" }, { status: 400 });
  return answering((database) => endLibraryView(database, id));
}
