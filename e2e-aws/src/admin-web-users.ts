/**
 * admin-web's own routes of the Cloud Users section, called in this process as
 * the signed-in admin.
 *
 * The routes read the user pool from `$STARKEEP_DIR/config.json` and mint the
 * admin's credentials from `$STARKEEP_DIR/admin-session.json`, as admin-web
 * does on the operator's machine (`signInTestAdmin` wrote it).
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RunPaths } from "./run-state.js";

const ROUTES = resolve(dirname(fileURLToPath(import.meta.url)), "../../apps/admin-web/src/routes");

/** The slice of the Users routes that the suites drive. */
export type UsersRoute = "LIST" | "SET_APPS" | "SET_GROUP" | "SET_ENABLED" | "RESET_PASSWORD";

export const callUsersRoute = (
  paths: RunPaths,
  route: UsersRoute,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> =>
  callRoute(paths, "users.ts", route, body);

/** One view as admin-web lists it. */
export interface ListedLibraryView {
  readonly id: string;
  readonly ownerEmail: string;
  readonly viewerEmail: string;
  readonly app: { readonly id: string; readonly name: string };
}

/** List or end the views between members, and return the views that remain. */
export async function callLibraryViewsRoute(
  paths: RunPaths,
  route: "LIST" | "END",
  body: Record<string, unknown>,
): Promise<readonly ListedLibraryView[]> {
  const answer = await callRoute(paths, "library-views.ts", route, body);
  if (answer.status !== 200) throw new Error(`${answer.status}: ${JSON.stringify(answer.body)}`);
  return answer.body.views as ListedLibraryView[];
}

async function callRoute(
  paths: RunPaths,
  file: string,
  route: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const routes = (await import(pathToFileURL(join(ROUTES, file)).href)) as Record<
    string,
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
    const res = await routes[route]!(req);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  } finally {
    if (saved === undefined) delete process.env.STARKEEP_DIR;
    else process.env.STARKEEP_DIR = saved;
  }
}
