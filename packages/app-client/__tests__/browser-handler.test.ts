/**
 * The data proxy's row routes, answered from a browser node's replica
 * (STA-95). The node runs here over Node's SQLite driver; the browser tests
 * run the same node over the WebAssembly build.
 */
import { describe, expect, it } from "vitest";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";
import { answerFromReplica } from "../src/browser/handler.js";
import { createBrowserNode } from "../src/browser/node.js";
import { writes } from "../src/browser/writes.js";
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
    search,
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

  it("refuses an entry that is too large for the cloud, as the data servers do (APP-DATA-1160)", async () => {
    const n = await node();
    const send = (method: string, body: unknown) =>
      answerFromReplica(n.view, req(method, "app-data/db/scores", body));
    const refusal = {
      status: 400,
      body: { error: "One text of an entry may hold at most 1 MB", code: "entry-too-large" },
    };
    const player = "x".repeat(1_000_001);
    expect(await send("POST", { row: { id: "a", player } })).toEqual(refusal);
    expect((await send("POST", { row: { id: "a", player: "Ann" } }))?.status).toBe(200);
    expect(await send("PATCH", { where: { id: "a" }, patch: { player } })).toEqual(refusal);
    const read = await answerFromReplica(
      n.view,
      req("GET", "app-data/db/scores", undefined, "select=id,player"),
    );
    expect((read?.body as { rows: unknown[] }).rows).toEqual([{ id: "a", player: "Ann" }]);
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

describe("the common-record routes from the replica", () => {
  /** The app's installed access, as the session probe answers it. */
  const access = {
    grants: [{ typeId: "image/jpeg", access: "readwrite" as const }],
    labelKeys: ["faces"],
  };

  async function withRecord(withAccess: boolean, path = ":memory:", contentHash = "h1") {
    const { createDataRecord, createHLCClock } = await import("@starkeep/protocol-primitives");
    const n = await createBrowserNode({
      driver: nodeSqliteDriver,
      path,
      appId: "dice",
      declaration: declaration as never,
      userId: "user-1",
      ...(withAccess ? { access } : {}),
    });
    // A record as Drive's channel delivers it: a row, its bytes elided.
    const record = createDataRecord(
      {
        type: "image/jpeg",
        originAppId: "photos",
        contentHash,
        objectStorageKey: `common-data/image/aa/${contentHash}`,
        sizeBytes: 10,
        originalFilename: "a.jpg",
      },
      createHLCClock({ nodeId: "cloud" }),
    );
    await n.adapter.put(record);
    return { n, id: record.id };
  }

  it("[SHARED-545] answers what changed since a value, one item per original", async () => {
    const { createDataRecord, createHLCClock } = await import("@starkeep/protocol-primitives");
    const { n, id } = await withRecord(true);
    const ask = async (body: unknown) => {
      const answer = await answerFromReplica(
        n.view,
        req("POST", "data/records/changes", body),
        n.commonRecords,
      );
      expect(answer?.status).toBe(200);
      return answer!.body as { records: Array<{ id: string }>; deleted: string[]; next: string };
    };
    const { next } = await ask({ since: null });
    const phone = createHLCClock({ nodeId: "phone", wallClockFunction: () => 1_000 });
    const photo = (name: string, over = {}) =>
      createDataRecord(
        {
          type: "image/jpeg",
          originAppId: "photos",
          contentHash: name,
          objectStorageKey: name,
          sizeBytes: 10,
          originalFilename: name,
          ...over,
        },
        phone,
      );
    // Older than the record the copy already holds, and from another device.
    const late = photo("late.jpg");
    const hidden = photo("hidden.jpg");
    await n.adapter.put(late);
    await n.adapter.put(
      photo("small.jpg", { parentId: id, standInRole: "canonical", fidelity: 9 }),
    );
    await n.adapter.put(hidden);
    await n.adapter.upsertLabels([
      {
        recordId: hidden.id,
        recordType: hidden.type,
        appId: "dice",
        key: "faces",
        value: "",
        hlc: phone.now(),
      },
    ]);
    const answer = await ask({ since: next, notLabel: "dice/faces" });
    expect(answer.records.map((r) => r.id)).toEqual([late.id]);
    await n.adapter.delete(late.id, phone.now());
    expect((await ask({ since: answer.next })).deleted).toEqual([late.id]);
    await n.close();
  });

  it("[SHARED-549] a page whose first value came from the network misses nothing the copy receives later", async () => {
    const { buildAccessGrants } = await import("@starkeep/protocol-primitives");
    const { planChanges, readChanges } = await import("@starkeep/common-data-api");
    const { n } = await withRecord(true);
    // The network already holds a record that the copy still lacks.
    const { n: network, id: late } = await withRecord(true, ":memory:", "h2");
    const grants = buildAccessGrants(
      [{ typeId: "image/jpeg", access: "readwrite", metadataWrite: false }],
      { allAccess: false },
    );
    let { next } = await readChanges(network.adapter, planChanges(grants, '{"since":null}'));

    // From here on the copy answers, because it opened after the first request.
    const ask = async (method: string, path: string, body?: unknown) =>
      (await answerFromReplica(n.view, req(method, path, body), n.commonRecords))!;
    const shown = new Set<string>();
    const readList = async () => {
      const { body } = await ask("GET", "data/records");
      for (const { id } of (body as { records: Array<{ id: string }> }).records) shown.add(id);
    };
    await readList();
    expect(shown).not.toContain(late);
    await n.adapter.put((await network.adapter.get(late))!);

    const change = async (since: string | null) => {
      const { status, body } = await ask("POST", "data/records/changes", { since });
      return { status, ...(body as { records: Array<{ id: string }>; next: string }) };
    };
    const first = await change(next);
    if (first.status === 400) {
      ({ next } = await change(null));
      await readList();
    } else for (const { id } of first.records) shown.add(id);
    expect(shown).toContain(late);
    expect(await change(next)).toMatchObject({ status: 200, records: [] });
    await n.close();
    await network.close();
  });

  it("[SHARED-545] counts a question about changes as no write", () => {
    expect(writes({ method: "POST", path: "data/records/changes" })).toBe(false);
    expect(writes({ method: "GET", path: "data/records" })).toBe(false);
    expect(writes({ method: "POST", path: "data/labels" })).toBe(true);
    expect(writes({ method: "DELETE", path: "data/records/changes" })).toBe(true);
  });

  it("reads and writes records, metadata and labels under the app's declared access", async () => {
    const { n, id } = await withRecord(true);
    const ask = (method: string, path: string, body?: unknown, search = "") =>
      answerFromReplica(n.view, req(method, path, body, search), n.commonRecords);

    const list = await ask("GET", "data/records", undefined, "include=labels");
    expect(list?.status).toBe(200);
    expect((list?.body as { records: unknown[] }).records).toMatchObject([
      { id, availability: { state: "absent" }, path: null, labels: [] },
    ]);
    expect(await ask("GET", `data/records/${id}`)).toMatchObject({
      status: 200,
      body: { record: { id } },
    });
    expect(
      await ask("POST", `data/records/${id}/metadata`, {
        typeId: "image/jpeg",
        metadata: { width: 640 },
      }),
    ).toEqual({ status: 200, body: { ok: true } });
    expect(await ask("GET", `data/records/${id}/metadata/image`)).toMatchObject({
      status: 200,
      body: { metadata: { width: 640 } },
    });
    expect(
      await ask("POST", "data/labels", { labels: [{ recordId: id, key: "faces", value: "Ann" }] }),
    ).toEqual({ status: 200, body: { written: 1 } });
    expect(
      await ask("POST", "data/labels/values", {
        labels: [{ recordId: id, key: "faces", values: ["Bo"] }],
      }),
    ).toEqual({ status: 200, body: { replaced: 1 } });
    const where = encodeURIComponent(JSON.stringify({ app_id: "dice", key: "faces" }));
    const labels = await ask("GET", "data/labels", undefined, `where=${where}`);
    expect((labels?.body as { rows: Array<{ value: string }> }).rows.map((r) => r.value)).toEqual([
      "Bo",
    ]);
    expect(
      await ask("POST", "data/labels/retract", { labels: [{ recordId: id, key: "faces" }] }),
    ).toEqual({ status: 200, body: { retracted: 1 } });
    expect(await ask("DELETE", `data/records/${id}`)).toEqual({
      status: 200,
      body: { deleted: true, ids: [id] },
    });
    expect((await ask("GET", `data/records/${id}`))?.status).toBe(404);
    expect(await ask("GET", `data/records/${id}/file-url`)).toBeNull();
    await n.close();
  });

  it("answers a malformed body as the caller's error", async () => {
    const { n } = await withRecord(true);
    const bad = { method: "POST", path: "data/labels", search: "", body: "{" };
    expect((await answerFromReplica(n.view, bad, n.commonRecords))?.status).toBe(400);
    await n.close();
  });

  it("leaves the common-record routes to the network until it knows the app's access", async () => {
    const { n } = await withRecord(false);
    expect(n.commonRecords).toBeNull();
    expect(await answerFromReplica(n.view, req("GET", "data/records"), n.commonRecords)).toBeNull();
    expect(
      await answerFromReplica(
        n.view,
        req("POST", "data/labels", { labels: [{ recordId: "r1", key: "faces" }] }),
        n.commonRecords,
      ),
    ).toBeNull();
    await n.close();
  });

  it("checks writes against the access it was last given, not an earlier one", async () => {
    const { n, id } = await withRecord(true);
    const label = () =>
      answerFromReplica(
        n.view,
        req("POST", "data/labels", { labels: [{ recordId: id, key: "faces", value: "Ann" }] }),
        n.commonRecords,
      );
    expect((await label())?.status).toBe(200);
    // The install now grants a read only, and no label key.
    n.setAccess({ grants: [{ typeId: "image/jpeg", access: "read" }], labelKeys: [] });
    expect((await label())?.status).toBe(400);
    const meta = await answerFromReplica(
      n.view,
      req("POST", `data/records/${id}/metadata`, { typeId: "image/jpeg", metadata: { w: 1 } }),
      n.commonRecords,
    );
    expect(meta?.status).toBe(403);
    expect(
      (await answerFromReplica(n.view, req("DELETE", `data/records/${id}`), n.commonRecords))
        ?.status,
    ).toBe(403);
    // The record stays readable under the read grant.
    expect(
      (await answerFromReplica(n.view, req("GET", `data/records/${id}`), n.commonRecords))?.status,
    ).toBe(200);
    await n.close();
  });

  it("keeps the last access it learned in the replica, for an open that learns none", async () => {
    const { mkdtempSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(join(tmpdir(), "browser-node-"));
    try {
      const path = join(dir, "replica.sqlite3");
      const first = await withRecord(true, path);
      await first.n.close();
      const second = await createBrowserNode({
        driver: nodeSqliteDriver,
        path,
        appId: "dice",
        declaration: declaration as never,
        userId: "user-1",
      });
      const answer = await answerFromReplica(
        second.view,
        req("POST", "data/labels", {
          labels: [{ recordId: first.id, key: "faces", value: "Ann" }],
        }),
        second.commonRecords,
      );
      expect(answer?.status).toBe(200);
      await second.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
