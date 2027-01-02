/**
 * A stand-in for the cloud's app shared data: the addresses below
 * `/apps/<appId>/app-data/sets`, for one app and a list of people.
 *
 * The stand-in checks the app's signature and the person's token, as the cloud
 * does. Queries, value checks and the answers of a write come from the
 * platform's own code over SQLite in memory. The rule about who may change an
 * entry is the stand-in's own. {@link FakeSharedDataOptions.entries} puts the cloud's
 * own code and PGlite in the place of both. The same holds for entries that belong
 * together and for numbers.
 *
 * It keeps shared files in memory, under the platform's limits, and serves each
 * link with the platform's headers. A link ends after five minutes, and the
 * stand-in never cleans up. {@link FakeSharedData.serveFiles} puts the links at
 * an address that a browser reaches.
 *
 * It answers one request at a time, so it shows nothing about two requests at
 * the same moment.
 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  APP_ID_HEADER,
  APP_SERVER_HEADER,
  APP_SIG_HEADER,
  APP_SIG_MAX_SKEW_MS,
  APP_TS_HEADER,
  USER_TOKEN_HEADER,
  canonicalSignedPath,
  type AppCredentials,
} from "@starkeep/app-client";
import { sharedFileHeaders } from "@starkeep/app-client/content-disposition";
import {
  createAppSpecificFactory,
  queryParamsFrom,
  type EntryLink,
  refuseMisplacedConditions,
  rowWriteResponse,
} from "@starkeep/common-data-api";
import {
  APP_NOT_ALLOWED,
  APP_SERVER_ONLY,
  AUTHOR_COLUMN,
  ENTRY_TOO_LARGE,
  EVERYONE_SET_ID,
  FILES_FULL,
  FILE_NOT_ARRIVED,
  FILE_TOO_LARGE,
  NOT_AUTHOR,
  NO_SUCH_FILE,
  PARENT_DELETED,
  SHARED_ENTRY_MAX_BYTES,
  SHARED_FILES_MAX_BYTES,
  SHARED_FILE_CONFIRM_MINUTES,
  SHARED_FILE_LINK_SECONDS,
  SHARED_FILE_MAX_BYTES,
  createHLCClock,
  sharedEntryBytes,
} from "@starkeep/protocol-primitives";
import {
  EntryTooLarge,
  MockObjectStorageAdapter,
  NotTheAuthor,
  ParentDeleted,
  appRowFields,
  classifySkippedWrite,
} from "@starkeep/storage-adapter";
import {
  SqliteAppSyncableApplier,
  appSyncableNamespaceTables,
  appSyncableTableName,
  createAppSyncableTables,
  type SyncableTableDeclaration,
} from "@starkeep/storage-sqlite";
import { nodeSqliteDriver } from "@starkeep/storage-sqlite/node";

import type { FakeSharedEntries } from "./fake-shared-entries.js";

/** A shared table, as a manifest's `appSharedData.tables` declares it. */
export type FakeSharedTable = SyncableTableDeclaration & {
  readonly changeBy: "author" | "everyone";
  /** The stand-in deletes an entry together with the one to which it belongs. */
  readonly belongsTo?: readonly EntryLink[];
  /** The stand-in numbers the entries in this field. */
  readonly numberedBy?: string;
};

export interface FakePerson {
  readonly id: string;
  /** The name that an admin typed, or null. */
  name: string | null;
  /** Whether an admin lets the person use the app. */
  mayUseApp: boolean;
  readonly admin: boolean;
}

export interface FakeSharedData {
  /** Credentials for `@starkeep/app-client`. The address exists only in {@link FakeSharedData.fetch}. */
  readonly creds: AppCredentials;
  readonly people: readonly FakePerson[];
  /** The ID token of a person, for the `userToken` of a call. */
  tokenOf(personId: string): string;
  /** Answers a request as the cloud would. A test puts it in the place of `fetch`. */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /** Serves the links of shared files at a port of this computer, for a page in a browser. */
  serveFiles(): Promise<void>;
  close(): void;
}

export interface FakeSharedDataOptions {
  readonly appId: string;
  readonly tables: readonly FakeSharedTable[];
  readonly people: readonly FakePerson[];
  /** Whether the manifest declares `files: "everyone"`. */
  readonly files?: boolean;
  /**
   * The entries of a fake cloud, which then hold this stand-in's entries too. The
   * cloud's own code judges each change. A browser's copy of the same fake cloud
   * shows what an app's server changes here, and the other way round.
   */
  readonly entries?: FakeSharedEntries;
}

interface FakeFile {
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly contentHash: string;
  readonly uploader: string;
  readonly startedAt: number;
  bytes: Buffer | null;
  kept: boolean;
}

/** What a link does: it takes the bytes of a file, or serves them under a name. */
interface FakeLink {
  readonly id: string;
  readonly endsAt: number;
  readonly name: string | null;
}

type Row = Record<string, unknown>;

const HOST = "https://cloud.invalid";
/** Where the links of files point until {@link FakeSharedData.serveFiles} gives them a port. */
const FILE_HOST = "https://files.invalid";

export function createFakeSharedData(options: FakeSharedDataOptions): FakeSharedData {
  const { appId, people } = options;
  const hmacSecret = randomUUID();
  const tokens = new Map<string, FakePerson>(people.map((person) => [randomUUID(), person]));
  const rules = new Map(options.tables.map((table) => [table.name, table.changeBy]));

  const tables = options.tables.map((table) => ({
    ...table,
    columns: [...table.columns, { name: "created_by", type: "text" as const, notNull: true }],
  }));
  const db = nodeSqliteDriver.open(":memory:");
  createAppSyncableTables(db, appId, tables);
  const infos = appSyncableNamespaceTables(db, appId, { tables });
  const namespace = {
    appId,
    tables: infos,
    tableNames: infos.map((info) => info.name),
    filesEnabled: false,
  };
  const store = {
    get: (id: string) => (id === appId ? namespace : null),
    list: () => [namespace],
  };
  const rows = createAppSpecificFactory({
    namespace: store,
    applier: new SqliteAppSyncableApplier(db, store),
    fileStorage: new MockObjectStorageAdapter(),
    clock: createHLCClock({ nodeId: "stand-in" }),
    userId: () => EVERYONE_SET_ID,
  })({ subjectType: "app", subjectId: appId })!;

  /** The stored entry with this key, deleted or not, or undefined without one. */
  function heldOf(table: string, key: Row): Row | undefined {
    const info = infos.find((candidate) => candidate.name === table);
    if (!info) return undefined;
    const values = info.pkColumns.map((column) => key[column]);
    if (values.some((value) => typeof value !== "string" && typeof value !== "number"))
      return undefined;
    const where = info.pkColumns.map((column) => `"${column}" = ?`).join(" AND ");
    return db
      .prepare(`SELECT * FROM "${appSyncableTableName(appId, table)}" WHERE ${where}`)
      .get(...(values as (string | number)[])) as Row | undefined;
  }

  const linksOf = (table: string) =>
    options.tables.find((candidate) => candidate.name === table)?.belongsTo ?? [];

  /** Whether an entry with these values belongs to a deleted one. */
  const belongsToDeleted = (table: string, after: Row) =>
    linksOf(table).some(({ table: parent, field }) => {
      const key = infos.find((candidate) => candidate.name === parent)!.pkColumns[0]!;
      return (heldOf(parent, { [key]: after[field] })?.["deleted_at"] ?? null) !== null;
    });

  /** Delete what belongs to a deleted entry. */
  async function deleteParts(table: string, key: Row): Promise<void> {
    const id = key[infos.find((candidate) => candidate.name === table)!.pkColumns[0]!] as string;
    for (const { name, pkColumns } of infos) {
      for (const { field } of linksOf(name).filter((link) => link.table === table)) {
        const parts = db
          .prepare(
            `SELECT * FROM "${appSyncableTableName(appId, name)}"
             WHERE "${field}" = ? AND deleted_at IS NULL`,
          )
          .all(id) as Row[];
        for (const part of parts) {
          await rows.deleteRow(name, Object.fromEntries(pkColumns.map((c) => [c, part[c]])));
        }
      }
    }
  }

  /** The number that an entry keeps or gets, under the name of its field. Empty without one. */
  function numberOf(table: string, held: Row | undefined): Row {
    const field = options.tables.find((candidate) => candidate.name === table)?.numberedBy;
    if (field === undefined) return {};
    const highest = db
      .prepare(`SELECT max("${field}") AS number FROM "${appSyncableTableName(appId, table)}"`)
      .get() as { number: number | null };
    return { [field]: held?.[field] ?? (highest.number ?? 0) + 1 };
  }

  /** Whether an entry with these values is larger than the cloud takes. */
  function isTooLarge(table: string, after: Row): boolean {
    const info = infos.find((candidate) => candidate.name === table);
    if (!info) return false;
    const columns = [...info.pkColumns, ...appRowFields(info)].filter((c) => c !== AUTHOR_COLUMN);
    return sharedEntryBytes(columns.map((column) => after[column])) > SHARED_ENTRY_MAX_BYTES;
  }

  async function answerRows(
    method: string,
    table: string,
    url: URL,
    body: string,
    person: FakePerson,
  ): Promise<Response> {
    if (method === "GET") {
      const result = await rows.query(table, queryParamsFrom(url.searchParams));
      return Response.json(
        result.mode === "rows"
          ? { rows: result.rows, truncated: result.truncated, page_token: result.pageToken }
          : { groups: result.groups, truncated: result.truncated },
      );
    }
    if (method !== "POST" && method !== "PATCH" && method !== "DELETE") {
      return refusal(405, "Method not allowed");
    }
    const sent = JSON.parse(body || "{}") as {
      row?: Row;
      where?: Row;
      patch?: Row;
      ifAbsent?: boolean;
      ifUpdatedAt?: string;
    };
    refuseMisplacedConditions(method, sent);
    const key = method === "POST" ? sent.row : sent.where;
    if (!key) return refusal(400, `${method === "POST" ? "row" : "where"} is required`);
    if (method === "PATCH" && !sent.patch) return refusal(400, "where and patch are required");

    const held = heldOf(table, key);
    const author = held ? String(held[AUTHOR_COLUMN]) : null;
    const mayChange =
      rules.get(table) !== "author" ||
      author === null ||
      author === person.id ||
      (method === "DELETE" && person.admin);
    if (!mayChange) {
      return refusal(403, "Only the person who added the entry may change it", NOT_AUTHOR);
    }

    const { ifAbsent, ifUpdatedAt } = sent;
    const { created_by: _author, ...patch } = sent.patch ?? {};
    const op = method === "POST" ? "insert" : "update";
    const skipped = classifySkippedWrite(op, held, { ifAbsent, ifUpdatedAt });
    const goesOn = skipped === "superseded" || (op === "insert" && skipped === "missing");
    if (method !== "DELETE" && goesOn && isTooLarge(table, { ...held, ...key, ...patch })) {
      const limit = SHARED_ENTRY_MAX_BYTES / 1024;
      return refusal(400, `An entry may hold at most ${limit} KiB`, ENTRY_TOO_LARGE);
    }
    if (method !== "DELETE" && goesOn && belongsToDeleted(table, { ...held, ...key, ...patch })) {
      return refusal(409, new ParentDeleted().message, PARENT_DELETED);
    }
    const number = numberOf(table, held);
    const added = { ...key, ...number, created_by: author ?? person.id };
    const result =
      method === "POST"
        ? await rows.insertRow(table, added, { ifAbsent })
        : method === "PATCH"
          ? await rows.updateRow(table, key, { ...patch, ...number }, { ifUpdatedAt })
          : await rows.deleteRow(table, key, { ifUpdatedAt });
    if (method === "DELETE" && (heldOf(table, key)?.["deleted_at"] ?? null) !== null) {
      await deleteParts(table, key);
    }
    const answer = rowWriteResponse(method, result);
    return Response.json(answer.body, { status: answer.status });
  }

  async function answerFrom(
    entries: FakeSharedEntries,
    method: string,
    table: string,
    url: URL,
    body: string,
    { id: personId, admin: mayDeleteAny }: FakePerson,
  ): Promise<Response> {
    const request = { method, query: url.searchParams, body: body || "{}" };
    const answer = await entries.as(appId, { personId, mayDeleteAny }).answer(table, request);
    return answer
      ? Response.json(answer.body, { status: answer.status })
      : refusal(405, "Method not allowed");
  }

  const files = new Map<string, FakeFile>();
  const links = new Map<string, FakeLink>();
  let fileHost = FILE_HOST;

  function linkTo(id: string, name: string | null): string {
    const secret = randomUUID();
    links.set(secret, { id, name, endsAt: Date.now() + SHARED_FILE_LINK_SECONDS * 1000 });
    return `${fileHost}/${secret}`;
  }

  /** What S3 answers behind a link. */
  function followLink(method: string, url: URL, body: Buffer, checksum: string | null): Response {
    const link = links.get(url.pathname.slice(1));
    if (!link || link.endsAt < Date.now()) return new Response("AccessDenied", { status: 403 });
    const file = files.get(link.id);
    if (link.name === null) {
      const hash = createHash("sha256").update(body);
      const fits =
        file && body.length === file.sizeBytes && hash.digest("hex") === file.contentHash;
      const announced = file && Buffer.from(file.contentHash, "hex").toString("base64");
      if (method !== "PUT" || !fits || checksum !== announced) {
        return new Response("AccessDenied", { status: 403 });
      }
      file.bytes = body;
      return new Response(null, { status: 200 });
    }
    if (method !== "GET") return new Response("AccessDenied", { status: 403 });
    if (!file?.bytes) return new Response("NoSuchKey", { status: 404 });
    const { contentType, disposition } = sharedFileHeaders(file.mimeType, link.name);
    return new Response(new Uint8Array(file.bytes), {
      headers: { "Content-Type": contentType, "Content-Disposition": disposition },
    });
  }

  /** The four requests about shared files, at `path` below their address. */
  function answerFiles(method: string, path: string, body: string, person: FakePerson): Response {
    const sent = JSON.parse(body || "{}") as Row;
    if (method === "POST" && path === "") {
      const { mimeType, sizeBytes, contentHash } = sent as Partial<FakeFile>;
      if (typeof mimeType !== "string" || typeof sizeBytes !== "number" || !contentHash) {
        return refusal(400, "mimeType, sizeBytes and contentHash are required");
      }
      if (sizeBytes > SHARED_FILE_MAX_BYTES) {
        const limit = SHARED_FILE_MAX_BYTES / 1024 ** 2;
        return refusal(400, `A shared file may hold at most ${limit} MB`, FILE_TOO_LARGE);
      }
      const held = [...files.values()].reduce((sum, file) => sum + file.sizeBytes, 0);
      if (held + sizeBytes > SHARED_FILES_MAX_BYTES) {
        const limit = SHARED_FILES_MAX_BYTES / 1024 ** 3;
        return refusal(409, `The shared files of an app may hold at most ${limit} GB`, FILES_FULL);
      }
      const id = randomUUID();
      const started = { uploader: person.id, startedAt: Date.now(), bytes: null, kept: false };
      files.set(id, { mimeType, sizeBytes, contentHash, ...started });
      const checksum = Buffer.from(contentHash, "hex").toString("base64");
      const headers = { "x-amz-checksum-sha256": checksum };
      return Response.json({ id, url: linkTo(id, null), headers });
    }
    if (method === "POST" && path === "/links") {
      const asked = sent["files"] as { id: string; name: string }[];
      const kept = asked.filter(({ id }) => files.get(id)?.kept);
      return Response.json({ links: kept.map(({ id, name }) => ({ id, url: linkTo(id, name) })) });
    }
    const [, id = "", rest = ""] = /^\/([^/]+)(\/keep)?$/.exec(path) ?? [];
    const file = files.get(id);
    if (method === "POST" && rest === "/keep") {
      const minutes = file ? (Date.now() - file.startedAt) / 60_000 : 0;
      const late = !file?.kept && minutes > SHARED_FILE_CONFIRM_MINUTES;
      if (!file || file.uploader !== person.id || late) {
        return refusal(404, "No such file", NO_SUCH_FILE);
      }
      if (!file.bytes) {
        return refusal(409, "The bytes of the file have not arrived", FILE_NOT_ARRIVED);
      }
      file.kept = true;
      return Response.json({ id, mimeType: file.mimeType, sizeBytes: file.sizeBytes });
    }
    if (method === "DELETE" && rest === "") {
      // The cloud forgets a removed file after two hours. The stand-in remembers the ID.
      if (!file && !removed.has(id)) return refusal(404, "No such file", NO_SUCH_FILE);
      files.delete(id);
      removed.add(id);
      return Response.json({ id });
    }
    return refusal(404, "Not found");
  }
  const removed = new Set<string>();

  function answerPeople(url: URL): Response {
    const ids = url.searchParams.get("ids");
    const shown =
      ids === null
        ? people.filter((person) => person.mayUseApp && person.name !== null)
        : ids.split(",").map((id) => people.find((p) => p.id === id) ?? { id, name: null });
    return Response.json(shown.map(({ id, name }) => (name === null ? { id } : { id, name })));
  }

  async function answer(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.origin === new URL(fileHost).origin) {
      const bytes = Buffer.from(await request.arrayBuffer());
      const checksum = request.headers.get("x-amz-checksum-sha256");
      return followLink(request.method, url, bytes, checksum);
    }
    const mount = `/apps/${appId}`;
    if (url.origin !== HOST || !url.pathname.startsWith(`${mount}/`)) {
      throw new TypeError(`The stand-in does not know ${request.url}`);
    }
    const path = url.pathname.slice(mount.length);
    const body = await request.text();
    const signed = signedBy(request, `${path}${url.search}`, body);
    if (!signed) {
      return refusal(401, "Invalid app signature");
    }
    const person = tokens.get(request.headers.get(USER_TOKEN_HEADER) ?? "");
    if (!person) return refusal(401, "Invalid or expired end-user token");
    if (!person.mayUseApp) {
      return refusal(403, "Your account may not use this app", APP_NOT_ALLOWED);
    }

    if (path === "/app-data/sets" && request.method === "GET") {
      return Response.json({ sets: [{ id: EVERYONE_SET_ID, kind: "everyone" }] });
    }
    const set = `/app-data/sets/${EVERYONE_SET_ID}`;
    if (path === `${set}/people` && request.method === "GET") return answerPeople(url);
    if (path === `${set}/files` || path.startsWith(`${set}/files/`)) {
      if (!options.files) return refusal(404, "This app keeps no shared files");
      if (signed !== "app-server") {
        return refusal(403, "Only the app's own server reaches shared files", APP_SERVER_ONLY);
      }
      return answerFiles(request.method, path.slice(`${set}/files`.length), body, person);
    }
    const table = path.startsWith(`${set}/db/`) ? path.slice(`${set}/db/`.length) : "";
    if (table === "" || table.includes("/")) return refusal(404, "Not found");
    try {
      const name = decodeURIComponent(table);
      return options.entries
        ? await answerFrom(options.entries, request.method, name, url, body, person)
        : await answerRows(request.method, name, url, body, person);
    } catch (err) {
      if (err instanceof NotTheAuthor) return refusal(403, err.message, NOT_AUTHOR);
      if (err instanceof ParentDeleted) return refusal(409, err.message, err.code);
      if (err instanceof EntryTooLarge) return refusal(400, err.message, ENTRY_TOO_LARGE);
      return refusal(400, err instanceof Error ? err.message : String(err));
    }
  }

  /** Whether the app signed the request, and whether its own server code marked it. */
  function signedBy(
    request: Request,
    signedPath: string,
    body: string,
  ): "app-server" | "app" | null {
    const ts = Number(request.headers.get(APP_TS_HEADER));
    if (request.headers.get(APP_ID_HEADER) !== appId) return null;
    if (!(Math.abs(Date.now() - ts) <= APP_SIG_MAX_SKEW_MS)) return null;
    const sent = Buffer.from(request.headers.get(APP_SIG_HEADER) ?? "", "hex");
    const signs = (prefix: string): boolean => {
      const text = `${prefix}${appId}:${request.method}:${canonicalSignedPath(signedPath)}:${ts}:`;
      const expected = createHmac("sha256", hmacSecret).update(`${text}${body}`).digest();
      return sent.length === expected.length && timingSafeEqual(sent, expected);
    };
    if (request.headers.has(APP_SERVER_HEADER) && signs("app-server:")) return "app-server";
    return signs("") ? "app" : null;
  }

  /** S3 answers a page of any address, and lets its script send the checksum. */
  const server = createServer((req, res) => {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, PUT",
      "Access-Control-Allow-Headers": "*",
    };
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const checksum = req.headers["x-amz-checksum-sha256"];
      const url = new URL(req.url ?? "/", fileHost);
      const answer =
        req.method === "OPTIONS"
          ? new Response(null, { status: 204 })
          : followLink(
              req.method ?? "GET",
              url,
              Buffer.concat(chunks),
              typeof checksum === "string" ? checksum : null,
            );
      answer.headers.forEach((value, name) => res.setHeader(name, value));
      res.writeHead(answer.status, cors);
      void answer.arrayBuffer().then((bytes) => res.end(Buffer.from(bytes)));
    });
  });

  let last: Promise<unknown> = Promise.resolve();
  return {
    creds: { appId, hmacSecret, dataServerUrl: `${HOST}/apps/${appId}` },
    people,
    tokenOf(personId) {
      for (const [token, person] of tokens) if (person.id === personId) return token;
      throw new Error(`The stand-in knows no person ${personId}`);
    },
    fetch(input, init) {
      const next = last.then(() => answer(new Request(input, init)));
      last = next.catch(() => undefined);
      return next;
    },
    async serveFiles() {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      server.unref();
      fileHost = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    },
    close() {
      server.close();
      nodeSqliteDriver.close(db);
    },
  };
}

function refusal(status: number, error: string, code?: string): Response {
  return Response.json(code === undefined ? { error } : { error, code }, { status });
}
