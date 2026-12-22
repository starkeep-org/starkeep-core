/**
 * admin-web's own Users routes, called in this process as the signed-in admin.
 *
 * The routes read the user pool from `$STARKEEP_DIR/config.json` and mint the
 * admin's credentials from `$STARKEEP_DIR/admin-session.json`, as admin-web
 * does on the operator's machine (`signInTestAdmin` wrote it).
 */
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RunPaths } from "./run-state.js";

const ROUTES = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../apps/admin-web/src/routes/users.ts",
);

/** The slice of the Users routes that the suites drive. */
export type UsersRoute = "LIST" | "SET_APPS" | "SET_GROUP" | "SET_ENABLED" | "RESET_PASSWORD";

export async function callUsersRoute(
  paths: RunPaths,
  route: UsersRoute,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const routes = (await import(pathToFileURL(ROUTES).href)) as Record<
    UsersRoute,
    (req: Request) => Promise<Response>
  >;
  const req = new Request("http://localhost/api/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const saved = process.env.STARKEEP_DIR;
  process.env.STARKEEP_DIR = paths.dataDir;
  try {
    const res = await routes[route](req);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  } finally {
    if (saved === undefined) delete process.env.STARKEEP_DIR;
    else process.env.STARKEEP_DIR = saved;
  }
}
