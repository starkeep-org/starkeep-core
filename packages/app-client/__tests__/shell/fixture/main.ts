/**
 * The fixture app's page for the shell worker's Playwright tests (STA-95). It
 * follows the authoring guide: it registers the shell worker, opens the
 * offline copy, and goes to the sign-in page when the member's session ended.
 */
import { openOfflineData, registerShellWorker } from "../../../src/browser/index.js";
import workerUrl from "../../../src/browser/worker.ts?worker&url";
import { DICE_MANIFEST } from "../../browser/fixture.js";

const basePath = "/apps/dice";
const shown = (id: string, text: string) => (document.getElementById(id)!.textContent = text);

const registered = registerShellWorker({ basePath });
const data = await openOfflineData({
  manifest: DICE_MANIFEST,
  basePath,
  proxyPath: "api/local-data",
  workerUrl,
});

/** The copy's rows; none while the copy is still opening, when calls go to the network. */
async function rows(): Promise<string[]> {
  if (data.status !== "offline-ready") return [];
  const res = await data.fetch("app-data/db/scores?select=id&order=id.asc&limit=500");
  const body = (await res.json()) as { rows?: Array<{ id: string }> };
  return (body.rows ?? []).map((r) => r.id);
}

async function render(): Promise<void> {
  shown("status", data.status);
  shown("pending", String(data.pendingChanges()));
  if (data.status === "signed-out") {
    location.assign(`${basePath}/sign-in`);
    return;
  }
  const list = document.getElementById("rows")!;
  list.replaceChildren(
    ...(await rows()).map((id) => {
      const item = document.createElement("li");
      item.textContent = id;
      return item;
    }),
  );
}

data.onChange(() => void render());
await render();

Object.assign(globalThis, {
  fixture: {
    registered: registered.then((r) => r !== null),
    status: () => data.status,
    pending: () => data.pendingChanges(),
    sync: () => data.sync(),
    insert: async (id: string) => {
      const res = await data.fetch("app-data/db/scores", {
        method: "POST",
        body: JSON.stringify({ row: { id, points: 1 } }),
      });
      await render();
      return res.status;
    },
  },
});
document.body.dataset["ready"] = "true";
