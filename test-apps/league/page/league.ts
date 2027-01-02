/**
 * The page of League. It reads and changes the browser's copy of both lists, so it
 * also works without a connection. Only the files of todos go through League's server.
 *
 * Every text from another member goes through a text node, so no name and no todo
 * can add markup to the page. A <bdi> around each one keeps a text that runs from
 * right to left from moving the words beside it.
 */
import {
  openOfflineData,
  registerShellWorker,
  type OfflineManifest,
  type SignOutAnswer,
} from "@starkeep/app-client/browser";
import {
  addSharedEntry,
  changeSharedEntry,
  deleteSharedEntry,
  listPeople,
  listRefusedChanges,
  listSharedEntries,
  removeRefusedChange,
  type RefusedChange,
  type SharedDataResult,
  type SharedEntry,
  type SharedEntryQuery,
} from "@starkeep/app-client/browser/shared-data";
import workerUrl from "@starkeep/app-client/browser/worker?worker&url";
import manifest from "../starkeep.manifest.json" with { type: "json" };

type Table = "results" | "todos";
/** What a step on the page ends with. The server answers the steps of files in the same form. */
type Outcome = SharedDataResult<unknown>;

const APP = manifest.id;
const base = import.meta.env.BASE_URL.replace(/\/+$/, "");
const byId = (id: string) => document.getElementById(id)!;
const status = byId("status");

const ORDER: Record<Table, SharedEntryQuery["order"]> = {
  results: [{ col: "points", dir: "desc" }, { col: "id" }],
  todos: [{ col: "title" }, { col: "id" }],
};

void registerShellWorker({ basePath: base });
const copy = await openOfflineData({
  manifest: manifest as unknown as OfflineManifest,
  basePath: base,
  proxyPath: "api/local-data",
  workerUrl: new URL(workerUrl, location.href),
});
const caller = { copy };

let names: Record<string, string> = {};

const goTo = (address: string): Promise<never> => {
  location.assign(address);
  return new Promise(() => {});
};
const signIn = () => goTo(`${base}/sign-in`);

/** Signs the member out, and asks first about changes that Starkeep does not have. */
async function signOut(): Promise<void> {
  let answer: SignOutAnswer = await copy.signOut();
  if (!answer.wiped && !answer.refused && answer.pending > 0) {
    const count = answer.pending === 1 ? "1 change" : `${answer.pending} changes`;
    if (!confirm(`Delete ${count} that Starkeep does not have?`)) return;
    answer = await copy.signOut({ discardPending: true });
  }
  if (answer.wiped) await goTo(answer.signOutUrl ?? `${base}/sign-in`);
  status.textContent = answer.refused
    ? "You need a connection to sign out."
    : "The sign-out did not finish. Try again.";
}
byId("sign-out").addEventListener("click", () => act(signOut));

/** The value of an answer. A person without a session goes to the sign-in page. */
async function valueOf<T>(asked: Promise<SharedDataResult<T>>): Promise<T> {
  const result = await asked;
  if (result.ok) return result.value;
  if (!result.cloudRequired && result.status === 401) return signIn();
  throw new Error(JSON.stringify(result));
}

function isolated(text: string): HTMLElement {
  const el = document.createElement("bdi");
  el.textContent = text;
  return el;
}
const nameOf = (id: string) => isolated(names[id] ?? "No name");

/** What the page says about a refusal. `entry` is the one that the member tried to change. */
function sayRefusal(result: Exclude<Outcome, { ok: true }>, entry: SharedEntry | null): void {
  if (result.cloudRequired) {
    status.textContent = "League needs Starkeep in the cloud.";
    return;
  }
  if (result.reason === "not-author" && entry) {
    status.replaceChildren("Only ", nameOf(entry.created_by), " can change this result.");
    return;
  }
  const texts: Partial<Record<typeof result.reason, string>> = {
    changed: "Somebody changed this entry. This is the new version.",
    missing: "Somebody deleted this entry.",
  };
  status.textContent = texts[result.reason] ?? result.error;
}

async function allEntries(table: Table): Promise<SharedEntry[]> {
  const entries: SharedEntry[] = [];
  let pageToken: string | null = null;
  do {
    const query: SharedEntryQuery = { order: ORDER[table], pageToken };
    const page = await valueOf(listSharedEntries(APP, table, caller, query));
    entries.push(...page.entries);
    pageToken = page.pageToken;
  } while (pageToken);
  return entries;
}

async function load(): Promise<void> {
  if (copy.status === "signed-out") return signIn();
  const [results, todos] = [await allEntries("results"), await allEntries("todos")];
  const people = await valueOf(listPeople(APP, caller));
  const known = new Set(people.map(({ id }) => id));
  const ids = [...results, ...todos]
    .map((entry) => entry.created_by)
    .filter((id) => !known.has(id));
  const authors = await valueOf(listPeople(APP, caller, { ids }));
  names = Object.fromEntries(
    [...people, ...authors].map(({ id, name }) => [id, name ?? "No name"]),
  );
  const shown = people.flatMap(({ id }, i) => [
    i === 0 ? "People: " : ", ",
    nameOf(id),
    ...(id === copy.userId ? [" (you)"] : []),
  ]);
  byId("people").replaceChildren(...shown);
  byId("results").replaceChildren(...results.map(resultItem));
  byId("todos").replaceChildren(...todos.map(todoItem));
  const refused = await valueOf(listRefusedChanges(APP, caller));
  byId("refused").replaceChildren(...refused.map(refusedItem));
}

// One step at a time, so that no load shows the lists from before a change.
let last: Promise<unknown> = Promise.resolve();
function next(run: () => Promise<unknown>): void {
  last = last.then(run).catch(() => {
    status.textContent = "Starkeep did not answer. Try again.";
  });
}

function act(run: () => Promise<unknown>): void {
  next(() => {
    status.textContent = "";
    return run();
  });
}

/** Makes one change, loads the lists again, and then says why it was refused. */
const change = (run: () => Promise<Outcome>, entry: SharedEntry | null = null) =>
  act(async () => {
    const result = await run();
    await load();
    if (!result.ok) sayRefusal(result, entry);
  });

function button(label: string, onClick: () => void): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = label;
  el.addEventListener("click", onClick);
  return el;
}

function item(text: string, entry: SharedEntry, ...controls: HTMLElement[]): HTMLLIElement {
  const li = document.createElement("li");
  const label = document.createElement("span");
  label.append(isolated(text), " (", nameOf(entry.created_by), ") ");
  li.append(label, ...controls);
  return li;
}

/** A change that the cloud did not take, until the member removes the message. */
function refusedItem(refused: RefusedChange): HTMLLIElement {
  const texts: Record<string, string> = {
    "not-author": "Only the author can change a result.",
    "after-deletion": "Somebody deleted it or something that it belongs to.",
  };
  const li = document.createElement("li");
  const text = refused.changes["title"] ?? refused.changes["points"];
  const what = text === undefined ? "a change" : isolated(String(text));
  li.append("Starkeep did not keep ", what, `. ${texts[refused.code] ?? ""} `);
  li.append(button("OK", () => change(() => removeRefusedChange(APP, refused.id, caller))));
  return li;
}

const idOf = (entry: SharedEntry) => ({ id: String(entry["id"]) });
const edit = (
  table: Table,
  entry: SharedEntry,
  patch: Record<string, unknown>,
  options: { ifUpdatedAt?: string } = { ifUpdatedAt: entry.updated_at },
) => change(() => changeSharedEntry(APP, table, idOf(entry), patch, caller, options), entry);

// Every entry gets both buttons, also another member's result: Starkeep
// decides who may change it.
function resultItem(entry: SharedEntry): HTMLLIElement {
  return item(
    `${String(entry["points"])} points`,
    entry,
    button("Change", () => {
      const points = prompt("Points", String(entry["points"]));
      if (points === null || points.trim() === "") return;
      edit("results", entry, { points: Number(points) });
    }),
    button("Delete", () =>
      change(() => deleteSharedEntry(APP, "results", idOf(entry), caller), entry),
    ),
  );
}

/**
 * One request to League's server, which alone reaches the files. The server reads
 * the todo in the cloud, so the browser's changes go first and the server's come after.
 */
async function onServer(run: () => Promise<Outcome>): Promise<Outcome> {
  await copy.sync();
  const result = await run();
  await copy.sync();
  return result;
}
async function call<T>(method: string, path: string, body?: object): Promise<SharedDataResult<T>> {
  const res = await fetch(`${base}/api/${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return res.status === 401 ? signIn() : ((await res.json()) as SharedDataResult<T>);
}

/** The link of a todo's file with "Remove file", or "Attach file". */
function fileControls(entry: SharedEntry, path: string): HTMLElement[] {
  if (entry["file_id"]) {
    const link = document.createElement("a");
    link.append(isolated(String(entry["file_name"])));
    link.href = `${base}/api/${path}/file`;
    return [
      link,
      button("Remove file", () => change(() => onServer(() => call("DELETE", `${path}/file`)))),
    ];
  }
  const input = document.createElement("input");
  input.type = "file";
  input.hidden = true;
  input.setAttribute("aria-label", `File for ${String(entry["title"])}`);
  input.addEventListener("change", () => {
    const file = input.files?.[0];
    if (file) change(() => onServer(() => attach(path, file)));
  });
  return [input, button("Attach file", () => input.click())];
}

/** The bytes go to the storage and never through League's server. */
async function attach(path: string, file: File): Promise<Outcome> {
  const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  const contentHash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const started = await call<{
    id: string;
    upload: { url: string; headers: Record<string, string> };
  }>("POST", "files", { mimeType: file.type, sizeBytes: file.size, contentHash });
  if (!started.ok) return started;
  const { id, upload } = started.value;
  const stored = await fetch(upload.url, { method: "PUT", headers: upload.headers, body: file });
  if (!stored.ok) {
    const error = "The upload failed. Try again.";
    return { ok: false, cloudRequired: false, reason: "other", status: stored.status, error };
  }
  return call("PUT", `${path}/file`, { fileId: id, name: file.name });
}

function todoItem(entry: SharedEntry): HTMLLIElement {
  const path = `todos/${encodeURIComponent(String(entry["id"]))}`;
  const title = String(entry["title"]);
  const done = document.createElement("input");
  done.type = "checkbox";
  done.checked = Boolean(entry["done"]);
  done.setAttribute("aria-label", `Done: ${title}`);
  done.addEventListener("change", () => edit("todos", entry, { done: done.checked }, {}));
  const li = item(
    title,
    entry,
    button("Change", () => {
      const typed = prompt("Todo", title);
      if (typed === null || typed.trim() === "") return;
      edit("todos", entry, { title: typed });
    }),
    ...fileControls(entry, path),
    button("Delete", () =>
      change(
        // The server also removes the file of the todo.
        entry["file_id"]
          ? () => onServer(() => call("DELETE", path))
          : () => deleteSharedEntry(APP, "todos", idOf(entry), caller),
        entry,
      ),
    ),
  );
  li.prepend(done);
  return li;
}

// The ID stays until an answer arrives, so a second try after a lost answer
// adds nothing twice.
function onAdd(
  formId: string,
  table: Table,
  rowOf: (data: FormData) => Record<string, unknown>,
): void {
  const form = byId(formId) as HTMLFormElement;
  let id = crypto.randomUUID();
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    change(async () => {
      const row = { id, ...rowOf(new FormData(form)) };
      const result = await addSharedEntry(APP, table, row, caller);
      id = crypto.randomUUID();
      if (result.ok) form.reset();
      return result;
    });
  });
}
onAdd("add-result", "results", (data) => ({ points: Number(data.get("points")) }));
onAdd("add-todo", "todos", (data) => ({ title: data.get("title"), done: false }));

function showWaiting(): void {
  const waiting = copy.pendingChanges();
  const count = waiting === 1 ? "1 entry waits to sync." : `${waiting} entries wait to sync.`;
  const risk = copy.persisted ? "" : " Connect soon, because this browser may delete its storage.";
  byId("waiting").textContent = waiting === 0 ? "" : count + risk;
  if (copy.status === "signed-out") void signIn();
}
copy.onChange(showWaiting);
copy.onEntries(() => next(load));
// A page without a copy learns of other people's changes at each return.
addEventListener("focus", () => copy.status === "offline-ready" || next(load));
await copy.ready;
showWaiting();
next(load);
