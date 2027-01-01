// The page of League. Every text from another member goes through a text node,
// so no name and no todo can add markup to the page. A <bdi> around each one
// keeps a text that runs from right to left from moving the words beside it.
(() => {
  const base = document.body.dataset.base;
  const status = document.getElementById("status");
  let names = {};
  let links = {};
  let me;
  let onComputer = false;
  let shown;

  async function call(method, path, body) {
    const res = await fetch(`${base}/api/${path}`, {
      method,
      ...(body
        ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }
        : {}),
    });
    const result = await res.json();
    // A computer has no sign-in page of the app, so it gets a reason instead.
    if (res.status === 401 && !result.reason) {
      location.assign(`${base}/sign-in`);
      return new Promise(() => {});
    }
    return result;
  }

  function isolated(text) {
    const el = document.createElement("bdi");
    el.textContent = text;
    return el;
  }
  const nameOf = (id) => isolated(names[id] ?? (id === me ? "you" : "another member"));

  // Why a computer shows no entries.
  const CLOSED = {
    "not-allowed": "Your account may not use League.",
    "sign-in": "Sign in to Starkeep on this computer.",
    "not-loaded": "This computer has not received the entries yet.",
  };

  // The last change on this computer that the cloud did not take.
  function sayRefused(refused) {
    const line = document.getElementById("refused");
    if (!refused) return line.replaceChildren();
    const time = new Date(refused.refusedAt).toLocaleTimeString([], { timeStyle: "short" });
    const what = refused.table === "results" ? "a result" : "a todo";
    const why =
      refused.code === "not-author"
        ? "Only the member who added a result can change it."
        : `Reason: ${refused.code}.`;
    const text = `Starkeep took back your change to ${what} (${time}). ${why} `;
    line.replaceChildren(
      text,
      button("OK", () => change("DELETE", `refused/${refused.id}`)),
    );
  }

  // What the page says about a refusal. `entry` is the one that the member
  // tried to change, and null for a list or a new entry.
  function sayRefusal(result, entry) {
    if (result.reason === "not-author" && entry && names[entry.created_by]) {
      status.replaceChildren("Only ", nameOf(entry.created_by), " can change this result.");
      return;
    }
    const texts = {
      changed: "Somebody changed this entry. This is the new version.",
      missing: "Somebody deleted this entry.",
      "not-author": "Only the member who added this result can change it.",
      ...CLOSED,
    };
    status.textContent = result.cloudRequired
      ? "League needs Starkeep in the cloud."
      : (texts[result.reason] ?? result.error);
  }

  // With `onlyNews`, a page without news stays as it is.
  async function load(onlyNews = false) {
    const loaded = await call("GET", "entries");
    const text = JSON.stringify(loaded);
    if (onlyNews && text === shown) return;
    if (CLOSED[status.dataset.reason]) status.textContent = "";
    status.dataset.reason = loaded.reason ?? "";
    shown = text;
    onComputer = loaded.onComputer;
    if (!loaded.ok) {
      if (CLOSED[loaded.reason]) {
        for (const id of ["people", "refused", "results", "todos"]) {
          document.getElementById(id).replaceChildren();
        }
      }
      return sayRefusal(loaded, null);
    }
    const { people, results, todos } = loaded.value;
    me = loaded.value.me;
    names = loaded.value.names;
    sayRefused(loaded.value.refused);
    links = loaded.value.links;
    const members = people.flatMap((id, i) => [
      i === 0 ? "People: " : ", ",
      nameOf(id),
      ...(id === me ? [" (you)"] : []),
    ]);
    document.getElementById("people").replaceChildren(...members);
    document.getElementById("results").replaceChildren(...results.map(resultItem));
    document.getElementById("todos").replaceChildren(...todos.map(todoItem));
  }

  // One step at a time: the window gets the focus back when a prompt closes, and
  // that load must not show the lists from before the change.
  let last = Promise.resolve();
  function next(run) {
    last = last.then(run).catch(() => {
      status.textContent = "Starkeep did not answer. Try again.";
    });
  }

  function act(run) {
    next(() => {
      status.textContent = "";
      return run();
    });
  }

  // Sends one change, loads the lists again, and then says why it was refused.
  const change = (method, path, body, entry) =>
    act(async () => {
      const result = await call(method, path, body);
      await load();
      if (!result.ok) sayRefusal(result, entry);
    });

  function button(label, onClick) {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = label;
    el.addEventListener("click", onClick);
    return el;
  }

  function item(text, entry, ...controls) {
    const li = document.createElement("li");
    const label = document.createElement("span");
    label.append(isolated(text), " (", nameOf(entry.created_by), ") ");
    li.append(label, ...controls);
    return li;
  }

  // Every entry gets both buttons, also another member's result: Starkeep
  // decides who may change it.
  function resultItem(entry) {
    const path = `results/${encodeURIComponent(entry.id)}`;
    return item(
      `${entry.points} points`,
      entry,
      button("Change", () => {
        const points = prompt("Points", entry.points);
        if (points === null || points.trim() === "") return;
        change("PATCH", path, { points: Number(points), ifUpdatedAt: entry.updated_at }, entry);
      }),
      button("Delete", () => change("DELETE", path, undefined, entry)),
    );
  }

  // The link of a todo's file with "Remove file", or "Attach file".
  function fileControls(entry, path) {
    if (onComputer) return [];
    if (entry.file_id) {
      const link = document.createElement("a");
      link.append(isolated(entry.file_name));
      const url = links[entry.file_id];
      if (url) link.href = url;
      return [link, button("Remove file", () => change("DELETE", `${path}/file`))];
    }
    const input = document.createElement("input");
    input.type = "file";
    input.hidden = true;
    input.setAttribute("aria-label", `File for ${entry.title}`);
    input.addEventListener("change", () => {
      const [file] = input.files;
      if (file) act(() => attach(path, file));
    });
    return [input, button("Attach file", () => input.click())];
  }

  // The bytes go to the storage and never through League's server.
  async function attach(path, file) {
    const digest = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
    const contentHash = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    let result = await call("POST", "files", {
      mimeType: file.type,
      sizeBytes: file.size,
      contentHash,
    });
    if (result.ok) {
      const { id, upload } = result.value;
      const stored = await fetch(upload.url, {
        method: "PUT",
        headers: upload.headers,
        body: file,
      });
      result = stored.ok
        ? await call("PUT", `${path}/file`, { fileId: id, name: file.name })
        : { ok: false, error: "The upload failed. Try again." };
    }
    await load();
    if (!result.ok) sayRefusal(result, null);
  }

  function todoItem(entry) {
    const path = `todos/${encodeURIComponent(entry.id)}`;
    const done = document.createElement("input");
    done.type = "checkbox";
    done.checked = Boolean(entry.done);
    done.setAttribute("aria-label", `Done: ${entry.title}`);
    done.addEventListener("change", () => change("PATCH", path, { done: done.checked }, entry));
    const li = item(
      entry.title,
      entry,
      button("Change", () => {
        const title = prompt("Todo", entry.title);
        if (title === null || title.trim() === "") return;
        change("PATCH", path, { title, ifUpdatedAt: entry.updated_at }, entry);
      }),
      ...fileControls(entry, path),
      button("Delete", () => change("DELETE", path, undefined, entry)),
    );
    li.prepend(done);
    return li;
  }

  // The ID stays until an answer arrives, so a second try after a lost answer
  // adds nothing twice.
  function onAdd(formId, table, rowOf) {
    const form = document.getElementById(formId);
    let id = crypto.randomUUID();
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      act(async () => {
        const result = await call("POST", table, { id, ...rowOf(new FormData(form)) });
        id = crypto.randomUUID();
        if (result.ok) form.reset();
        await load();
        if (!result.ok) sayRefusal(result, null);
      });
    });
  }
  onAdd("add-result", "results", (data) => ({ points: Number(data.get("points")) }));
  onAdd("add-todo", "todos", (data) => ({ title: data.get("title"), done: false }));

  // This load leaves the last message on the page.
  addEventListener("focus", () => next(() => load()));
  // On a computer, news arrives with a sync, also while the page stands open.
  setInterval(() => onComputer && next(() => load(true)), 2_000);
  next(() => load());
})();
