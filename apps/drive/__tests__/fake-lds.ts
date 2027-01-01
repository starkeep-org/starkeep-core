/**
 * A fake of the computer's data server, for tests that run Drive's real routes.
 *
 * Most of this suite replaces `src/lib/drive-client.ts` with spies, which shows
 * what a route does with an answer the test made up. Some scenarios turn on
 * what the client itself makes of the data server's answer: a refused
 * connection, a missing registry, a page cut at the server's limit. Those tests
 * keep the real client and the real routes, and point the client's `fetch` at
 * this fake instead.
 *
 * The fake answers the way `apps/local-data-server/server.ts` answers, for the
 * routes Drive calls: a page of at most 500 records with a cursor, in id order
 * or by last change, the count per type,
 * the state of each file's bytes on either side, the cloud proxy's refusals word for word, the restore refusal, the file-url
 * refusal and the public-share forwarding. It checks no signature.
 *
 * `installDriveRegistry()` writes the one registry row Drive reads, so the
 * client finds its secret; without it, the client behaves as on a computer
 * whose data server has never run.
 */
import { DatabaseSync } from "node:sqlite";
import { rmSync, writeFileSync } from "node:fs";
import { configPath, dataDbPath } from "@starkeep/app-client";
import { NO_COMMON_DATA, NO_COMMON_DATA_MESSAGE } from "@starkeep/protocol-primitives";
import {
  DummyDriver,
  Kysely,
  SqliteAdapter,
  SqliteIntrospector,
  SqliteQueryCompiler,
} from "kysely";

// Compile-only, as in `src/lib/drive-client.ts`: node:sqlite runs the statements.
const compiler = new Kysely<{
  platform_app_registry: { app_id: string; status: string; hmac_secret: string };
}>({
  dialect: {
    createAdapter: () => new SqliteAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new SqliteIntrospector(db),
    createQueryCompiler: () => new SqliteQueryCompiler(),
  },
});

/** The data server's page ceiling (`MAX_LIMIT` in `@starkeep/common-data-api`). */
export const LDS_MAX_LIMIT = 500;

export interface FakeRecord {
  id: string;
  kind: string;
  type: string;
  category: string;
  origin_app_id: string;
  created_at: string;
  updated_at: string;
  version: number;
  content_hash: string | null;
  object_storage_key: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  original_filename: string | null;
  parent_id: string | null;
  deleted_at: string | null;
}

export function fakeRecord(over: Partial<FakeRecord> & { id: string }): FakeRecord {
  return {
    kind: "data",
    type: "image/png",
    category: "image",
    origin_app_id: "starkeep-photos",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    version: 1,
    content_hash: "h",
    object_storage_key: `common-data/u/image/${over.id}`,
    mime_type: null,
    size_bytes: 1000,
    original_filename: `${over.id}.png`,
    parent_id: null,
    deleted_at: null,
    ...over,
  };
}

export interface FakeShare {
  id: string;
  linkToken: string;
  source: { kind: "record"; recordId: string };
  serves: "stand-in" | "original";
  title: string;
  createdAtMs: number;
  expiresAtMs: number | null;
}

/**
 * How the cloud looks from this computer: no cloud configured, a cloud that
 * cannot be reached, a cloud the computer is signed in to, or the same with an
 * account that has no common data.
 */
export type CloudState = "none" | "unreachable" | "signed-in" | "no-common-data";

export class FakeLds {
  /** False: the data server is stopped, so every request is refused. */
  running = true;
  cloud: CloudState = "none";
  /** True: `/sync/status` fails, as on a data server that stops between two requests. */
  statusFails = false;
  local: FakeRecord[] = [];
  cloudRecords: FakeRecord[] = [];
  shares: FakeShare[] = [];
  /** The admin-web switch, as the cloud reads it. */
  mayPublish = true;
  /** The main address the cloud names with its links; an older cloud names none. */
  mainBaseUrl: string | undefined;
  /** Records whose bytes are on this computer; the rest need the cloud. */
  bytesHere = new Set<string>();
  /**
   * What the cloud finds when it looks for a file in its storage. A file not
   * named here is there. Only a request with `include=stand-in-urls` looks: the
   * plain list says "instant" for every file, as the real one does.
   */
  cloudFiles = new Map<string, "awaiting-upload" | "check-fails" | "archived">();
  /** Every request the data server passed on to the cloud, as path and query. */
  cloudRequests: URL[] = [];

  async handle(input: string, init?: RequestInit): Promise<Response> {
    // What undici throws when nothing listens on the port.
    if (!this.running) throw new TypeError("fetch failed");
    const url = new URL(input);
    const path = url.pathname;
    const method = init?.method ?? "GET";

    if (path === "/data/records" && method === "GET") {
      const deleted = url.searchParams.get("deleted");
      return this.page(
        this.local.filter((r) =>
          deleted === "include" ? true : deleted === "only" ? r.deleted_at : !r.deleted_at,
        ),
        url,
        (r) => ({ state: this.bytesHere.has(r.id) ? "instant" : "absent" }),
      );
    }
    if (path === "/sync/status" && method === "GET") {
      if (this.statusFails) return Response.json({ error: "stopping" }, { status: 500 });
      return Response.json(
        this.cloud === "none"
          ? {}
          : {
              library:
                this.cloud === "no-common-data"
                  ? { syncs: false, reason: "no-common-data" }
                  : { syncs: true },
            },
      );
    }
    if (path === "/data/trash" && method === "GET") {
      return Response.json({
        retention_days: 30,
        default_retention_days: 30,
        knows_library_value: true,
      });
    }

    const restore = path.match(/^\/data\/records\/([^/]+)\/restore$/);
    if (restore && method === "POST") {
      const record = this.local.find((r) => r.id === decodeURIComponent(restore[1]!));
      if (!record) return Response.json({ error: "Record not found" }, { status: 404 });
      if (!record.deleted_at) {
        return Response.json(
          {
            error: "NotDeleted",
            detail: "this record is not deleted, so there is nothing to restore",
          },
          { status: 409, statusText: "Conflict" },
        );
      }
      record.deleted_at = null;
      return Response.json({ restored: true, ids: [record.id] });
    }

    const one = path.match(/^\/data\/records\/([^/]+)$/);
    if (one && method === "GET") {
      const record = this.local.find((r) => r.id === decodeURIComponent(one[1]!));
      if (!record) return Response.json({ error: "Record not found" }, { status: 404 });
      return Response.json({ record });
    }

    const fileUrl = path.match(/^\/data\/records\/([^/]+)\/file-url$/);
    if (fileUrl && method === "GET") {
      const id = decodeURIComponent(fileUrl[1]!);
      const record = this.local.find((r) => r.id === id);
      if (!record) return Response.json({ error: "Record not found" }, { status: 404 });
      if (this.bytesHere.has(id)) {
        return Response.json({
          url: `http://127.0.0.1:9820/data/files/token-${id}`,
          source: "local",
          mimeType: record.mime_type,
          sizeBytes: record.size_bytes,
          expiresIn: 3600,
        });
      }
      if (this.cloud === "none") {
        return Response.json(
          { error: "File not on this node, and this node does not sync with a cloud" },
          { status: 404, statusText: "Not Found" },
        );
      }
      return Response.json(
        { error: "File not on this node, and the fetch from the cloud failed" },
        { status: 502, statusText: "Bad Gateway" },
      );
    }

    // Everything below goes to the cloud through the data server's proxy.
    const cloudPath =
      path === "/cloud/data/records"
        ? path.slice("/cloud".length)
        : path === "/data/public-shares" || /^\/data\/public-shares\/[^/]+$/.test(path)
          ? path
          : null;
    if (cloudPath === null) {
      return Response.json(
        { error: `fake data server: no route ${method} ${path}` },
        { status: 404 },
      );
    }
    if (this.cloud === "none") {
      return Response.json(
        { error: "Cloud is not configured (no apiGatewayUrl / STARKEEP_CLOUD_URL)" },
        { status: 503, statusText: "Service Unavailable" },
      );
    }
    if (this.cloud === "unreachable") {
      return Response.json(
        { error: "cloud request failed: fetch failed" },
        { status: 502, statusText: "Bad Gateway" },
      );
    }
    this.cloudRequests.push(url);
    if (this.cloud === "no-common-data") {
      return Response.json(
        { error: NO_COMMON_DATA_MESSAGE, code: NO_COMMON_DATA },
        { status: 403, statusText: "Forbidden" },
      );
    }
    return this.cloudAnswer(cloudPath, method, url, init);
  }

  private cloudAnswer(path: string, method: string, url: URL, init?: RequestInit): Response {
    if (path === "/data/records") {
      const looks = (url.searchParams.get("include") ?? "").split(",").includes("stand-in-urls");
      return this.page(this.cloudRecords, url, (r) => {
        const found = this.cloudFiles.get(r.id);
        if (found === "archived") return { state: "archived" };
        if (!looks || found === undefined) return { state: "instant" };
        return found === "check-fails"
          ? { state: "instant", unchecked: true }
          : { state: "awaiting-upload" };
      });
    }
    if (path === "/data/public-shares" && method === "GET") {
      return Response.json({
        publicShares: this.shares,
        mayPublish: this.mayPublish,
        mainBaseUrl: this.mainBaseUrl,
      });
    }
    const id = decodeURIComponent(path.split("/").pop()!);
    const share = this.shares.find((s) => s.id === id);
    if (!share) return Response.json({ error: "Not found" }, { status: 404 });
    if (method === "DELETE") {
      this.shares = this.shares.filter((s) => s !== share);
      return Response.json({ deleted: id });
    }
    if (method === "PATCH") {
      if (!this.mayPublish) {
        return Response.json(
          { error: "starkeep-drive was not approved to publish public links" },
          { status: 403, statusText: "Forbidden" },
        );
      }
      const change = JSON.parse((init?.body as string | undefined) ?? "{}") as {
        rotateLink?: boolean;
      };
      if (change.rotateLink) share.linkToken = share.linkToken.split("").reverse().join("");
      return Response.json({ publicShare: share, mainBaseUrl: this.mainBaseUrl });
    }
    return Response.json({ error: "Method not allowed" }, { status: 405 });
  }

  /**
   * One page of `/data/records`, cut the way the data server cuts it: no
   * `order` means id order, `limit` is clamped to {@link LDS_MAX_LIMIT}, and
   * `page_token` names the place of the last record of the page before.
   */
  private page(
    records: FakeRecord[],
    url: URL,
    availability: (r: FakeRecord) => { state: string; unchecked?: true },
  ): Response {
    const where = JSON.parse(url.searchParams.get("where") ?? "{}") as {
      type?: string;
      id?: { in: string[] };
    };
    if (url.searchParams.get("select") === "type") {
      const counts = new Map<string, number>();
      for (const r of records) counts.set(r.type, (counts.get(r.type) ?? 0) + 1);
      const groups = [...counts].map(([type, count]) => ({ type, count }));
      const most = Math.min(Number(url.searchParams.get("limit") ?? "50"), LDS_MAX_LIMIT);
      return Response.json({ groups: groups.slice(0, most), truncated: groups.length > most });
    }
    const { type } = where;
    const ids = where.id ? new Set(where.id.in) : null;
    const limit = Math.min(Number(url.searchParams.get("limit") ?? "30"), LDS_MAX_LIMIT);
    const after = url.searchParams.get("page_token");
    const order = url.searchParams.get("order");
    if (order !== null && order !== '[{"col":"updated_at","dir":"desc"}]') {
      return Response.json({ error: `fake data server: no order ${order}` }, { status: 400 });
    }
    // Ascending in place for either order, so one comparison cuts every page.
    const place = (r: FakeRecord) =>
      order === null
        ? r.id
        : `${String(9e15 - Date.parse(r.updated_at)).padStart(16, "0")} ${r.id}`;
    const matching = records
      .filter((r) => type === undefined || r.type === type)
      .filter((r) => ids === null || ids.has(r.id))
      .filter((r) => after === null || place(r) > after)
      .sort((a, b) => (place(a) < place(b) ? -1 : 1));
    const page = matching.slice(0, limit);
    const hasMore = matching.length > limit;
    return Response.json({
      records: page.map((r) => ({ ...r, availability: availability(r) })),
      hasMore,
      nextCursor: hasMore ? place(page[page.length - 1]!) : null,
    });
  }
}

/** Write the registry row Drive reads its secret from, as an installed data server holds it. */
export function installDriveRegistry(): void {
  const db = new DatabaseSync(dataDbPath());
  try {
    const create = compiler.schema
      .createTable("platform_app_registry")
      .ifNotExists()
      .addColumn("app_id", "text", (c) => c.primaryKey())
      .addColumn("status", "text")
      .addColumn("hmac_secret", "text")
      .compile();
    db.exec(create.sql);
    const insert = compiler
      .insertInto("platform_app_registry")
      .values({ app_id: "starkeep-drive", status: "active", hmac_secret: "fake-secret" })
      .onConflict((oc) => oc.column("app_id").doNothing())
      .compile();
    db.prepare(insert.sql).run(...(insert.parameters as string[]));
  } finally {
    db.close();
  }
}

/** Remove the registry, as on a computer whose data server has never run. */
export function removeDriveRegistry(): void {
  rmSync(dataDbPath(), { force: true });
}

/** The machine's config with a cloud address, as on a computer set up with a cloud. */
export function writeCloudConfig(): void {
  writeFileSync(
    configPath(),
    JSON.stringify({ apiGatewayUrl: "https://abc123.execute-api.us-east-2.amazonaws.com" }),
  );
}

/** No config file: a computer that uses Starkeep without any cloud. */
export function removeCloudConfig(): void {
  rmSync(configPath(), { force: true });
}
