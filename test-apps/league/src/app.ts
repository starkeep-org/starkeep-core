/**
 * League, the fixture app for app shared data: the page, the sign-in, and the
 * routes that pass the page's requests on to `@starkeep/app-client`.
 *
 * The server checks nothing about who may change an entry, because Starkeep
 * does. A todo can name one file. Starkeep leaves the access to files to the app,
 * and League lets every member open, attach and remove each one.
 */
import { Hono } from "hono";
import {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  keepSharedFile,
  listPeople,
  listRefusedChanges,
  listSharedEntries,
  removeRefusedChange,
  removeSharedFile,
  sharedFileLinks,
  signedInPerson,
  startSharedFile,
  type AppCredentials,
  type NewSharedFile,
  type SharedDataCaller,
  type SharedDataResult,
  type SharedEntry,
  type SharedEntryQuery,
  type SharedFileResult,
} from "@starkeep/app-client";
import { createSessionRoutes, createSignInPage } from "@starkeep/app-client/auth";
import { appBasePath, honoOriginGate } from "@starkeep/app-client/hono";
import manifest from "../starkeep.manifest.json" with { type: "json" };

export const APP_ID = manifest.id;

/** The person behind a request, and what the platform needs to act for them. */
export interface SignedIn {
  id: string;
  caller: SharedDataCaller;
  /** A renewed session cookie, for the answer. */
  setCookie?: string;
}

/** The person of a computer is the one who signed it in. A computer without one gets refusals. */
export async function personHere(creds?: AppCredentials): Promise<SignedIn> {
  const caller = { userToken: null, creds };
  const person = await signedInPerson(APP_ID, caller);
  return { id: (person.ok && person.value) || "", caller };
}

const ORDER: Record<string, SharedEntryQuery["order"]> = {
  results: [{ col: "points", dir: "desc" }, { col: "id" }],
  todos: [{ col: "title" }, { col: "id" }],
};

export function createApp(signedIn: (req: Request) => Promise<SignedIn | null>): Hono {
  const app = new Hono();
  const [handler] = manifest.infraRequirements.compute.handlers;
  app.use("*", honoOriginGate({ publicPaths: handler!.publicPaths, signInPath: "/sign-in" }));

  const signInPage = createSignInPage({ appId: APP_ID, appName: manifest.name });
  app.get("/sign-in", () => signInPage());

  const sessionRoutes = createSessionRoutes({ appId: APP_ID });
  app.on(["GET", "POST"], "/api/session/*", (c) => {
    const action = c.req.path.slice("/api/session/".length).split("/").filter(Boolean);
    const ctx = { params: Promise.resolve({ action }) };
    return c.req.method === "POST"
      ? sessionRoutes.POST(c.req.raw, ctx)
      : sessionRoutes.GET(c.req.raw, ctx);
  });

  /** Runs a route for the signed-in person and answers its result as JSON. */
  async function answer(
    req: Request,
    run: (person: SignedIn) => Promise<SharedDataResult<unknown> | SharedFileResult<unknown>>,
  ): Promise<Response> {
    const person = await signedIn(req);
    if (!person) return Response.json({ error: "Not signed in" }, { status: 401 });
    const result = await run(person);
    const status = result.ok ? 200 : result.cloudRequired ? 501 : result.status;
    const onComputer = person.caller.userToken === null;
    const res = Response.json({ ...result, onComputer }, { status });
    if (person.setCookie) res.headers.append("Set-Cookie", person.setCookie);
    return res;
  }

  app.get("/api/entries", (c) =>
    answer(c.req.raw, async ({ id, caller }) => {
      // One request after the other: a cloud runs at most ten functions at once.
      const results = await allEntries("results", caller);
      if (!results.ok) return results;
      const todos = await allEntries("todos", caller);
      if (!todos.ok) return todos;
      const authors = [...results.value, ...todos.value].map((entry) => entry.created_by);
      const names = await namesOf(authors, caller);
      const lists = { me: id, results: results.value, todos: todos.value, ...names };
      // A computer holds no files.
      if (caller.userToken === null) {
        const refused = await listRefusedChanges(APP_ID, caller);
        if (!refused.ok) return refused;
        const last = refused.value.at(-1);
        return { ok: true, value: { ...lists, refused: last, links: {} } };
      }
      // The IDs come from the stored entries and never from the page.
      const files = todos.value.flatMap((todo) => fileOf(todo) ?? []);
      const links = await sharedFileLinks(APP_ID, files, caller);
      if (!links.ok) return links;
      return { ok: true, value: { ...lists, links: links.value } };
    }),
  );

  app.post("/api/:table{results|todos}", (c) =>
    answer(c.req.raw, async ({ caller }) =>
      addSharedEntry(APP_ID, c.req.param("table"), await sentEntry(c.req.raw), caller),
    ),
  );
  app.patch("/api/:table{results|todos}/:id", (c) =>
    answer(c.req.raw, async ({ caller }) => {
      const { ifUpdatedAt, ...patch } = await sentEntry(c.req.raw);
      const { table, id } = c.req.param();
      const options = typeof ifUpdatedAt === "string" ? { ifUpdatedAt } : {};
      return changeSharedEntry(APP_ID, table, { id }, patch, caller, options);
    }),
  );
  app.delete("/api/:table{results|todos}/:id", (c) =>
    answer(c.req.raw, async ({ caller }) => {
      const { table, id } = c.req.param();
      const named = table === "todos" ? await fileOfTodo(id, caller) : NO_FILE;
      if (!named.ok) return named;
      const deleted = await deleteSharedEntry(APP_ID, table, { id }, caller);
      if (deleted.ok && named.value) await removeUnnamed(named.value.id, caller);
      return deleted;
    }),
  );

  app.delete("/api/refused/:id", (c) =>
    answer(c.req.raw, async ({ caller }) => removeRefusedChange(APP_ID, c.req.param("id"), caller)),
  );

  app.post("/api/files", (c) =>
    answer(c.req.raw, async ({ caller }) =>
      startSharedFile(APP_ID, (await sent(c.req.raw)) as unknown as NewSharedFile, caller),
    ),
  );
  // Confirm the file and then name it in the todo, so no todo names a missing file.
  // No call lists the files, so League removes each one that no todo names any more.
  app.put("/api/todos/:id/file", (c) =>
    answer(c.req.raw, async ({ caller }) => {
      const { fileId, name } = await sent(c.req.raw);
      const id = c.req.param("id");
      const kept = await keepSharedFile(APP_ID, String(fileId), caller);
      if (!kept.ok) return kept;
      const before = await fileOfTodo(id, caller);
      if (!before.ok) return before;
      const file = { file_id: kept.value.id, file_name: String(name) };
      const changed = await changeSharedEntry(APP_ID, "todos", { id }, file, caller);
      // The file that the todo does not name now may have no todo at all.
      const loose = changed.ok ? before.value?.id : kept.value.id;
      if (loose) await removeUnnamed(loose, caller);
      return changed;
    }),
  );
  app.delete("/api/todos/:id/file", (c) =>
    answer(c.req.raw, async ({ caller }) => {
      const id = c.req.param("id");
      const named = await fileOfTodo(id, caller);
      if (!named.ok || !named.value) return named;
      const none = { file_id: null, file_name: null };
      const changed = await changeSharedEntry(APP_ID, "todos", { id }, none, caller);
      return changed.ok ? removeUnnamed(named.value.id, caller) : changed;
    }),
  );

  app.get("/", () => page(appBasePath()));
  app.notFound((c) => c.json({ error: `League has no route for ${c.req.path}` }, 404));
  return app;
}

interface NamedFile {
  id: string;
  name: string;
}
const NO_FILE: SharedDataResult<NamedFile | null> = { ok: true, value: null };

/** The file that the stored todo `id` names, or null. */
async function fileOfTodo(
  id: string,
  caller: SharedDataCaller,
): Promise<SharedDataResult<NamedFile | null>> {
  const listed = await listSharedEntries(APP_ID, "todos", caller, { where: { id } });
  return listed.ok ? { ok: true, value: listed.value.entries.map(fileOf)[0] ?? null } : listed;
}

/**
 * Remove a file unless a todo still names it. The uploader's page can send the ID
 * of a file again, for another todo or for one that is gone.
 */
async function removeUnnamed(
  fileId: string,
  caller: SharedDataCaller,
): Promise<SharedDataResult<unknown> | SharedFileResult<unknown>> {
  const query = { where: { file_id: fileId }, limit: 1 };
  const naming = await listSharedEntries(APP_ID, "todos", caller, query);
  if (!naming.ok || naming.value.entries.length > 0) return naming;
  return removeSharedFile(APP_ID, fileId, caller);
}

/** The file that a todo names. */
function fileOf(todo: SharedEntry): NamedFile | undefined {
  const { file_id: id, file_name: name } = todo;
  return typeof id === "string" ? { id, name: String(name ?? "file") } : undefined;
}

/**
 * The columns that the page sent for an entry, without the file. Only the routes
 * for files name one, so no page names a file that another member uploaded.
 */
async function sentEntry(req: Request): Promise<Record<string, unknown>> {
  const { file_id: _id, file_name: _name, ...entry } = await sent(req);
  return entry;
}

async function sent(req: Request): Promise<Record<string, unknown>> {
  const body: unknown = await req.json().catch(() => null);
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

async function allEntries(
  table: string,
  caller: SharedDataCaller,
): Promise<SharedDataResult<SharedEntry[]>> {
  const entries: SharedEntry[] = [];
  let pageToken: string | null = null;
  do {
    const query: SharedEntryQuery = { order: ORDER[table], pageToken };
    const listed = await listSharedEntries(APP_ID, table, caller, query);
    if (!listed.ok) return listed;
    entries.push(...listed.value.entries);
    pageToken = listed.value.pageToken;
  } while (pageToken);
  return { ok: true, value: entries };
}

/**
 * The IDs of the people who use the app, and a name for each ID on the page.
 * The entries still show without the names.
 */
async function namesOf(
  authors: string[],
  caller: SharedDataCaller,
): Promise<{ people: string[]; names: Record<string, string> }> {
  const listed = await listPeople(APP_ID, caller);
  const people = listed.ok ? listed.value : [];
  const known = new Set(people.map((person) => person.id));
  const others = [...new Set(authors)].filter((id) => !known.has(id));
  const older = listed.ok ? await listPeople(APP_ID, caller, { ids: others }) : listed;
  const named = [...people, ...(older.ok ? older.value : [])];
  return {
    people: people.map((person) => person.id),
    names: Object.fromEntries(named.map(({ id, name }) => [id, name ?? "No name"])),
  };
}

function page(base: string): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>League</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="stylesheet" href="${base}/_static/league.css"></head>
<body data-base="${base}">
<h1>League</h1>
<p id="people"></p>
<p id="status" role="status"></p>
<p id="refused"></p>
<section aria-labelledby="results-title">
<h2 id="results-title">Results</h2>
<form id="add-result"><label>Points <input name="points" type="number" step="1" required></label>
<button>Add result</button></form>
<ul id="results"></ul>
</section>
<section aria-labelledby="todos-title">
<h2 id="todos-title">Todos</h2>
<form id="add-todo"><label>Todo <input name="title" required></label>
<button>Add todo</button></form>
<ul id="todos"></ul>
</section>
<script src="${base}/_static/league.js"></script>
</body></html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
