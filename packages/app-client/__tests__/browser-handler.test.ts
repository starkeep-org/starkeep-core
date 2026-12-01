/**
 * The data proxy's row routes, answered from a browser node's replica
 * (STA-95). The node runs here over Node's SQLite driver; the browser tests
 * run the same node over the WebAssembly build.
 */
import { describe, expect, it } from "vitest";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import { answerFromReplica, createBrowserNode } from "../src/browser/index.js";
import type { OfflineRequest } from "../src/browser/handler.js";

const declaration = {
  tables: [
    {
      name: "scores",
      columns: [
        { name: "id", type: "text", primaryKey: true, notNull: true },
        { name: "player", type: "text" },
        { name: "points", type: "integer" },
      ],
    },
  ],
} as const;

async function node() {
  return createBrowserNode({
    driver: nodeSqliteDriver,
    path: ":memory:",
    appId: "dice",
    declaration: declaration as never,
    userId: "user-1",
  });
}

function req(method: string, path: string, body?: unknown, search = ""): OfflineRequest {
  return {
    method,
    path,
    search: new URLSearchParams(search),
    body: body === undefined ? "" : JSON.stringify(body),
  };
}

describe("the row API from the replica", () => {
  it("writes, patches, reads and deletes rows with the data servers' answers", async () => {
    const n = await node();
    const view = n.view;
    expect(
      await answerFromReplica(
        view,
        req("POST", "app-data/db/scores", { row: { id: "a", player: "Ann", points: 3 } }),
      ),
    ).toEqual({ status: 200, body: { ok: true, changes: 1 } });
    await answerFromReplica(
      view,
      req("POST", "app-data/db/scores", { row: { id: "b", player: "Bo", points: 7 } }),
    );
    expect(
      await answerFromReplica(
        view,
        req("PATCH", "app-data/db/scores", { where: { id: "a" }, patch: { points: 9 } }),
      ),
    ).toEqual({ status: 200, body: { changes: 1 } });
    const read = await answerFromReplica(
      view,
      req("GET", "app-data/db/scores", undefined, "order=points.desc&select=id,points"),
    );
    expect(read?.status).toBe(200);
    expect((read?.body as { rows: unknown[] }).rows).toEqual([
      { id: "a", points: 9 },
      { id: "b", points: 7 },
    ]);
    expect(
      await answerFromReplica(view, req("DELETE", "app-data/db/scores", { where: { id: "b" } })),
    ).toEqual({ status: 200, body: { changes: 1 } });
    const after = await answerFromReplica(
      view,
      req("GET", "app-data/db/scores", undefined, "select=id"),
    );
    expect((after?.body as { rows: unknown[] }).rows).toEqual([{ id: "a" }]);
    await n.close();
  });

  it("answers the data servers' refusals: a missing row, a missing body field, an unknown table", async () => {
    const n = await node();
    expect(
      (
        await answerFromReplica(
          n.view,
          req("PATCH", "app-data/db/scores", { where: { id: "zz" }, patch: { points: 1 } }),
        )
      )?.status,
    ).toBe(404);
    expect(await answerFromReplica(n.view, req("POST", "app-data/db/scores", {}))).toEqual({
      status: 400,
      body: { error: "row is required" },
    });
    expect((await answerFromReplica(n.view, req("GET", "app-data/db/nope")))?.status).toBe(400);
    await n.close();
  });

  it("leaves every other route to the network", async () => {
    const n = await node();
    for (const path of [
      "app-data/files",
      "app-data/files/presign",
      "data/records/r1/file-url",
      "health",
    ]) {
      expect(await answerFromReplica(n.view, req("GET", path)), path).toBeNull();
    }
    await n.close();
  });

  it("keeps one node id across reopens of the same replica", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "browser-node-"));
    try {
      const path = join(dir, "replica.sqlite3");
      const open = () =>
        createBrowserNode({
          driver: nodeSqliteDriver,
          path,
          appId: "dice",
          declaration: declaration as never,
          userId: "user-1",
        });
      const first = await open();
      await answerFromReplica(first.view, req("POST", "app-data/db/scores", { row: { id: "a" } }));
      const author = (
        await answerFromReplica(
          first.view,
          req("GET", "app-data/db/scores", undefined, "select=id,node_id"),
        )
      )?.body as { rows: Array<{ node_id: string }> };
      await first.close();
      const second = await open();
      await answerFromReplica(second.view, req("POST", "app-data/db/scores", { row: { id: "b" } }));
      const both = (
        await answerFromReplica(
          second.view,
          req("GET", "app-data/db/scores", undefined, "select=id,node_id&order=id.asc"),
        )
      )?.body as { rows: Array<{ node_id: string }> };
      expect(both.rows[1]!.node_id).toBe(author.rows[0]!.node_id);
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
