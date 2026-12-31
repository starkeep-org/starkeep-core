/**
 * Statement-sequence tests for the per-app install/uninstall DDL.
 *
 * DSQL is structurally unavailable below Tier 3, so the pg Pool and the DSQL
 * token signer are module-mocked; everything else (Kysely composition, probe
 * branching, grant derivation) is the real code. The fake pool records every
 * statement and answers the EXISTS-probes from a configurable state, which is
 * exactly the seam the DDL's idempotency logic branches on.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";

const state = {
  pgRoleExists: false,
  iamMappingExists: false,
  statements: [] as string[],
  /** Statements with their bound parameters, for the few assertions about values. */
  queries: [] as Array<{ text: string; params: unknown[] }>,
  /** Rows a SELECT answers with, by a substring of its text; first match wins. */
  answers: [] as Array<{ match: string; rows: Record<string, unknown>[] }>,
  /**
   * True for a cluster whose shared schema predates `platform.retained_app_data`:
   * a statement naming the table fails with 42P01, as DSQL's would.
   */
  retainedTableMissing: false,
  /** Statements sent with their own `query_timeout`, and that timeout. */
  queryTimeouts: [] as Array<{ text: string; ms: number | undefined }>,
  /** Errors the connection probe throws, one per probe, before it answers. */
  probeErrors: [] as Error[],
  /** Errors the next statements after the probe throw, one per statement. */
  statementErrors: [] as Error[],
};

vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    async getDbConnectAdminAuthToken() {
      return "fake-admin-token";
    }
  },
}));

vi.mock("pg", () => {
  class FakePool {
    async query(config: string | { text: string; query_timeout?: number }, params?: unknown[]) {
      if (typeof config === "string") return handleQuery(config, params);
      state.queryTimeouts.push({ text: config.text, ms: config.query_timeout });
      const probeError = state.probeErrors.shift();
      if (probeError) throw probeError;
      return handleQuery(config.text, params);
    }
    async connect() {
      return {
        query: async (text: string, params?: unknown[]) => handleQuery(text, params),
        release() {},
      };
    }
    async end() {}
    on() {
      return this;
    }
  }
  function handleQuery(text: string, params?: unknown[]) {
    const normalized = text.replace(/\s+/g, " ").trim();
    state.statements.push(normalized);
    state.queries.push({ text: normalized, params: params ?? [] });
    const statementError = normalized === "SELECT 1" ? undefined : state.statementErrors.shift();
    if (statementError) throw statementError;
    if (state.retainedTableMissing && normalized.includes('"platform"."retained_app_data"')) {
      throw Object.assign(new Error('relation "platform.retained_app_data" does not exist'), {
        code: "42P01",
      });
    }
    if (text.includes("FROM pg_roles")) {
      return { rows: [{ exists: state.pgRoleExists }], rowCount: 1 };
    }
    if (text.includes("FROM sys.iam_pg_role_mappings")) {
      return { rows: [{ exists: state.iamMappingExists }], rowCount: 1 };
    }
    // The ledger of a cloud whose app tables moved.
    if (normalized.includes("FROM information_schema.tables")) {
      return { rows: [{ n: 1 }], rowCount: 1 };
    }
    if (normalized.includes("FROM platform.schema_migrations")) {
      return { rows: [{ id: "0003_app_data", finished_at: "2026-12-12" }], rowCount: 1 };
    }
    if (/^select/i.test(normalized)) {
      const answer = state.answers.find((a) => normalized.includes(a.match));
      if (answer) {
        const { rows } = answer;
        return { rows, rowCount: rows.length };
      }
    }
    return { rows: [], rowCount: 0 };
  }
  // createDsqlPool subclasses pg.Client; FakePool never constructs one.
  return { default: { Pool: FakePool, Client: class {} }, Pool: FakePool };
});

import {
  countRetainedAppDataDsql,
  runAppDataDeleteDdl,
  runAppInstallDdl,
  runAppUninstallDdl,
  type DsqlDdlOptions,
} from "../src/dsql-ddl";
import { validateManifest } from "@starkeep/admin-manifest";
import {
  FILE_RECORDS_COLUMNS,
  FILE_RECORDS_TABLE_INFO,
  appSyncableTableInfo,
} from "@starkeep/common-data-api";
import { pgColumnType } from "@starkeep/protocol-primitives";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DSQL_CONNECT_TIMEOUT_MS } from "../src/dsql-pool";

const photosManifest = validateManifest(
  JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../admin-manifest/__tests__/fixtures/photos.manifest.json", import.meta.url),
      ),
      "utf8",
    ),
  ),
).manifest!;

const opts: DsqlDdlOptions = {
  hostname: "fake.dsql.us-east-1.on.aws",
  region: "us-east-1",
  stackPrefix: "starkeep",
  accountId: "111122223333",
  credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
};

beforeEach(() => {
  state.pgRoleExists = false;
  state.answers = [];
  state.retainedTableMissing = false;
  state.iamMappingExists = false;
  state.statements = [];
  state.queries = [];
  state.queryTimeouts = [];
  state.probeErrors = [];
  state.statementErrors = [];
});

// STA-308: the probe forces the connect, and a server that stops answering
// after the handshake must not hold it for the pool's six-minute statement
// limit on each of the connect retry's attempts.
describe("the connection probe", () => {
  it("waits no longer for its answer than a connect may take (APP-LIFE-319)", async () => {
    await countRetainedAppDataDsql(opts, "photos");
    expect(state.queryTimeouts).toEqual([{ text: "SELECT 1", ms: DSQL_CONNECT_TIMEOUT_MS }]);
  });

  // STA-308: the connect retry sits inside the statements' transient retry.
  // A cluster that never answers must spend the connect retry's budget once,
  // not once per attempt of the outer retry (about 97 minutes before).
  it("gives up after the connect retry's own attempts when the cluster never answers", async () => {
    state.probeErrors = Array.from({ length: 200 }, () => new Error("Query read timeout"));
    await expect(withoutWaits(() => countRetainedAppDataDsql(opts, "photos"))).rejects.toThrow(
      "Query read timeout",
    );
    expect(state.queryTimeouts).toHaveLength(30);
  });

  // A driver timeout carries no name or code, so the retry log names it by
  // its message: the run's log then tells a stalled connect from a stalled probe.
  it("names a timeout that carries no code in each retry line", async () => {
    state.probeErrors = [new Error("Query read timeout")];
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await withoutWaits(() => countRetainedAppDataDsql(opts, "photos"));
      const lines = log.mock.calls.map((args) => String(args[0]));
      expect(lines).toContainEqual(
        expect.stringContaining("attempt 1 transient-connection-error (Query read timeout)"),
      );
    } finally {
      log.mockRestore();
    }
  });

  it("still opens a new connection when a statement after the connect drops (APP-LIFE-319)", async () => {
    state.statementErrors = [Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })];
    await withoutWaits(() => countRetainedAppDataDsql(opts, "photos"));
    expect(state.queryTimeouts).toHaveLength(2);
  });
});

/** Run `fn` with every retry backoff firing at once. */
async function withoutWaits<T>(fn: () => Promise<T>): Promise<T> {
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation(((cb: () => void) => realSetTimeout(cb, 0)) as typeof setTimeout);
  try {
    return await fn();
  } finally {
    spy.mockRestore();
  }
}

function stmts(): string[] {
  // Drop the connection probe; the sequence under test starts after connect.
  return state.statements.filter((s) => s !== "SELECT 1");
}

async function installPhotos() {
  const ir = photosManifest.infraRequirements;
  await runAppInstallDdl(
    opts,
    "photos",
    ir.fileAccess,
    ir.fileAccessAll,
    ir.appSpecificSyncable.tables,
    ir.appSpecificSyncable.files,
  );
}

describe("install DDL for the photos manifest", () => {
  it("creates the PG role via probe-then-create and maps the IAM role to it", async () => {
    await installPhotos();
    const s = stmts();
    const probeIdx = s.findIndex((t) => t.includes("FROM pg_roles"));
    const createIdx = s.findIndex((t) => t === 'CREATE ROLE "starkeep_app_photos" LOGIN');
    expect(probeIdx).toBeGreaterThanOrEqual(0);
    expect(createIdx).toBeGreaterThan(probeIdx);
    // The admin connection owns the tables, so it needs no membership in the role.
    expect(s.some((t) => t.startsWith('GRANT "starkeep_app_photos" TO'))).toBe(false);
    expect(s).toContain(
      `AWS IAM GRANT "starkeep_app_photos" TO 'arn:aws:iam::111122223333:role/starkeep-app-photos-role'`,
    );
    // A cold install has nothing to revoke, and AWS IAM REVOKE errors when the
    // mapping is absent.
    expect(s.some((t) => t.startsWith("AWS IAM REVOKE"))).toBe(false);
  });

  it("skips CREATE ROLE when the pg_roles probe reports the role existing", async () => {
    state.pgRoleExists = true;
    await installPhotos();
    expect(stmts().some((t) => t.startsWith("CREATE ROLE"))).toBe(false);
  });

  // Right after a new binding, the database can refuse a new sign-in for a
  // moment, and an update runs this DDL while members use the app.
  // `ensureAppSignIn` binds again when the mapping turns out to hold a deleted
  // role.
  it("leaves an existing IAM mapping alone (APP-LIFE-513)", async () => {
    state.pgRoleExists = true;
    state.iamMappingExists = true;
    await installPhotos();
    expect(stmts().filter((t) => t.startsWith("AWS IAM"))).toEqual([]);
  });

  // A default privilege or a right on every table would reach other apps'
  // tables, which share the schema.
  it("grants the names of app_data, and no right beyond the app's own tables", async () => {
    await installPhotos();
    const s = stmts();
    expect(s).toContain("GRANT USAGE ON SCHEMA app_data TO starkeep_app_photos");
    expect(s.some((t) => /CREATE SCHEMA|DEFAULT PRIVILEGES|ALL TABLES/.test(t))).toBe(false);
    const onAppData = s.filter((t) => /^GRANT .* ON app_data\./.test(t));
    expect(onAppData.length).toBeGreaterThan(0);
    for (const grant of onAppData)
      expect(grant).toMatch(/ ON app_data\."photos__[a-z_]+" TO starkeep_app_photos$/);
  });

  it("grants common_data.records read + write (photos is readwrite)", async () => {
    await installPhotos();
    const s = stmts();
    expect(
      s.some((t) => t.includes("GRANT USAGE ON SCHEMA common_data TO starkeep_app_photos")),
    ).toBe(true);
    expect(
      s.some((t) => t.includes("GRANT SELECT ON common_data.records TO starkeep_app_photos")),
    ).toBe(true);
    expect(
      s.some((t) =>
        t.includes("GRANT INSERT, UPDATE, DELETE ON common_data.records TO starkeep_app_photos"),
      ),
    ).toBe(true);
  });

  it("mirrors the common_data.records grants on the records' node watermarks", async () => {
    await installPhotos();
    const s = stmts();
    expect(s).toContain(
      "GRANT SELECT ON common_data.node_watermarks_records TO starkeep_app_photos",
    );
    expect(s).toContain(
      "GRANT INSERT, UPDATE, DELETE ON common_data.node_watermarks_records TO starkeep_app_photos",
    );
  });

  it("grants a metadata table per declared category, and only those", async () => {
    await installPhotos();
    const s = stmts();
    // Photos declares image AND video types (a camera roll is both), so both
    // metadata tables are granted — and nothing else is.
    for (const table of ["record_image_metadata", "record_video_metadata"]) {
      expect(
        s.some((t) => t.includes(`GRANT SELECT ON common_data.${table}`)),
        table,
      ).toBe(true);
      expect(
        s.some((t) => t.includes(`GRANT INSERT, UPDATE ON common_data.${table}`)),
        table,
      ).toBe(true);
    }
    expect(s.some((t) => t.includes("record_audio_metadata"))).toBe(false);
    expect(s.some((t) => t.includes("record_document_metadata"))).toBe(false);
  });

  it("upserts one access_grants row per declared type", async () => {
    await installPhotos();
    const grantInserts = stmts().filter((t) =>
      t.includes('insert into "platform"."access_grants"'),
    );
    const typeCount = photosManifest.infraRequirements.fileAccess.reduce(
      (n, e) => n + e.types.length,
      0,
    );
    expect(grantInserts).toHaveLength(typeCount); // 9 types for photos
    for (const t of grantInserts) {
      expect(t).toContain('on conflict ("app_id", "type_id") do update');
    }
  });

  it("creates app syncable tables with reserved HLC columns, async index, and DML grant", async () => {
    await installPhotos();
    const s = stmts();
    const createTable = s.find((t) =>
      t.includes('create table if not exists "app_data"."photos__image_enriched"'),
    );
    expect(createTable).toBeDefined();
    expect(createTable).toContain('"updated_at" text not null');
    expect(createTable).toContain('"deleted_at" text');
    // The owner leads: each user's rows are a library of their own.
    expect(createTable).toContain('"user_id" text not null');
    expect(createTable).toContain('primary key ("user_id", "record_id")');
    expect(
      s.some((t) =>
        t.includes('CREATE INDEX ASYNC IF NOT EXISTS "photos__image_enriched$user_id$updated_at"'),
      ),
    ).toBe(true);
    expect(
      s.some((t) =>
        t.includes('GRANT SELECT, INSERT, UPDATE, DELETE ON app_data."photos__image_enriched"'),
      ),
    ).toBe(true);
  });

  it("creates the indexes a manifest declares, and names them from the columns", async () => {
    await runAppInstallDdl(
      opts,
      "notes",
      [],
      false,
      [
        {
          name: "tasks",
          columns: [
            { name: "id", type: "text", notNull: true, primaryKey: true },
            { name: "project_id", type: "text", notNull: false, primaryKey: false },
            { name: "due", type: "timestamp", notNull: false, primaryKey: false },
          ],
          indexes: [{ columns: ["project_id", "due"] }],
        },
      ],
      false,
    );
    const s = stmts();
    // ASYNC because DSQL builds the index in the background; IF NOT EXISTS
    // because install is re-runnable. No USING — DSQL refuses the access
    // method outright.
    const created = s.find((t) => t.includes('"notes__tasks$user_id$project_id$due"'));
    expect(created).toBeDefined();
    expect(created).toContain("CREATE INDEX ASYNC IF NOT EXISTS");
    expect(created).toContain('ON app_data."notes__tasks"("user_id", "project_id", "due")');
    expect(created).not.toContain("USING");
    expect(created).not.toContain("UNIQUE");
  });

  it("carries column types into the namespace registry row", async () => {
    await installPhotos();
    const ns = stmts().find((t) => t.includes('insert into "platform"."app_syncable_namespaces"'));
    expect(ns).toBeDefined();
    // The parser validates a filter value against its column and runs in the
    // data servers, which never see a manifest. This row is where it reads
    // the types from.
    const values = state.queries.find((q) => q.text === ns)?.params ?? [];
    const tablesJson = values.find((v) => typeof v === "string" && v.includes("pkColumns"));
    expect(tablesJson).toBeDefined();
    const tables = JSON.parse(String(tablesJson)) as Array<{
      name: string;
      columns?: Array<{ name: string; type: string }>;
    }>;
    const enriched = tables.find((t) => t.name === "image_enriched");
    expect(enriched?.columns?.some((c) => c.name === "record_id" && c.type === "text")).toBe(true);
    // The protocol's own columns are described too, because `order=updated_at.desc`
    // is a question about a real column.
    expect(enriched?.columns?.some((c) => c.name === "updated_at")).toBe(true);
  });

  it("creates the reserved file-records table when files sync is enabled, and registers the namespace", async () => {
    await installPhotos();
    const s = stmts();
    expect(
      s.some(
        (t) =>
          t.includes('"app_data"."photos___starkeep_sync_records"') && t.startsWith("create table"),
      ),
    ).toBe(true);
    const ns = s.find((t) => t.includes('insert into "platform"."app_syncable_namespaces"'));
    expect(ns).toBeDefined();
    expect(ns).toContain('on conflict ("app_id") do update');
  });

  it("types the reserved table from the one mapping, not from a ternary of its own", async () => {
    await installPhotos();
    const create = stmts().find(
      (t) =>
        t.startsWith("create table") && t.includes('"app_data"."photos___starkeep_sync_records"'),
    )!;
    // Every column's physical type is whatever `pgColumnType` says for its
    // declared type — the assertion the hand-written ternary this replaced
    // could not satisfy, because it named `bigint` for a column declared
    // `integer` while the SQLite installer's twin named `integer`.
    for (const column of FILE_RECORDS_COLUMNS) {
      expect(create).toContain(`"${column.name}" ${pgColumnType(column.type)}`);
    }
    // Spelled out for the column the disagreement was about. A file over 2 GiB
    // is ordinary, and int4 would cap one here.
    expect(create).toContain('"size_bytes" bigint');
  });
});

describe("the cloud's bytes-watermark table", () => {
  // The sync responder stores, per author, how far every file it wants is in
  // S3. Each channel keeps its own, which only its app's role may write, so
  // no app's role can move another channel's value.
  it("is the app's own and granted to the app's role only", async () => {
    await installPhotos();
    const s = stmts();
    expect(
      s.some(
        (t) =>
          t.startsWith("create table if not exists") &&
          t.includes('"app_data"."photos___starkeep_byte_coverage"'),
      ),
    ).toBe(true);
    expect(s).toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON app_data."photos___starkeep_byte_coverage" TO starkeep_app_photos',
    );
    // Never to PUBLIC, and never in `common_data`.
    expect(s.some((t) => t.includes("_starkeep_byte_coverage") && t.includes("PUBLIC"))).toBe(
      false,
    );
    expect(s.some((t) => t.includes('"common_data"."_starkeep_byte_coverage"'))).toBe(false);
  });

  it("is never registered as a syncable table", async () => {
    await installPhotos();
    const ns = stmts().find((t) => t.includes('insert into "platform"."app_syncable_namespaces"'))!;
    const registered = state.queries.find((q) => q.text === ns)!;
    expect(JSON.stringify(registered.params)).not.toContain("_starkeep_byte_coverage");
  });

  it("is created for Drive, whose channel carries the common-data files", async () => {
    await runAppInstallDdl(opts, "starkeep-drive", [], true, [], false);
    const s = stmts();
    expect(s.some((t) => t.includes('"app_data"."starkeep_drive___starkeep_byte_coverage"'))).toBe(
      true,
    );
    expect(s).toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON app_data."starkeep_drive___starkeep_byte_coverage" TO starkeep_app_starkeep_drive',
    );
  });

  // The data server reads Drive's watermark on any app's request, to tell
  // whether a common-data file is in S3 before it signs a URL. Reading only: a
  // forged watermark would make phones skip uploads.
  it("lets every app's role read Drive's, and write none of it", async () => {
    await runAppInstallDdl(opts, "starkeep-drive", [], true, [], false);
    const s = stmts();
    expect(s).toContain(
      'GRANT SELECT ON app_data."starkeep_drive___starkeep_byte_coverage" TO PUBLIC',
    );
    expect(
      s.some(
        (t) =>
          t.includes("PUBLIC") &&
          /INSERT|UPDATE|DELETE/.test(t) &&
          t.includes("_starkeep_byte_coverage"),
      ),
    ).toBe(false);
  });

  it("opens no other app's table to PUBLIC", async () => {
    await installPhotos();
    expect(stmts().some((t) => t.includes("app_data") && t.includes("PUBLIC"))).toBe(false);
  });
});

describe("the cloud's node-watermark table", () => {
  it("is the app's own, keyed by owner, table and author, for the app's role only", async () => {
    await installPhotos();
    const s = stmts();
    const create = s.find(
      (t) =>
        t.startsWith("create table if not exists") &&
        t.includes('"app_data"."photos___starkeep_node_watermarks"'),
    );
    expect(create).toMatch(
      /constraint "photos___starkeep_node_watermarks\$pk" primary key \("user_id", "table_name", "node_id"\)/,
    );
    expect(s).toContain(
      'GRANT SELECT, INSERT, UPDATE, DELETE ON app_data."photos___starkeep_node_watermarks" TO starkeep_app_photos',
    );
    expect(s.some((t) => t.includes("_starkeep_node_watermarks") && t.includes("PUBLIC"))).toBe(
      false,
    );
  });

  it("backfills once per synced table, the reserved file table included, after the table exists", async () => {
    await installPhotos();
    const s = stmts();
    const created = s.findIndex((t) =>
      t.includes('create table if not exists "app_data"."photos___starkeep_node_watermarks"'),
    );
    const backfills = s
      .map((t, i) => ({ t, i }))
      .filter(({ t }) =>
        t.startsWith('insert into "app_data"."photos___starkeep_node_watermarks"'),
      );
    const tables = [
      ...photosManifest.infraRequirements.appSpecificSyncable.tables.map((t) => t.name),
      "_starkeep_sync_records",
    ];
    expect(backfills.map(({ t }) => /from "app_data"\."photos__([^"]+)"/.exec(t)?.[1])).toEqual(
      tables,
    );
    for (const { t, i } of backfills) {
      expect(i).toBeGreaterThan(created);
      expect(t).toContain('group by "user_id", "node_id"');
      expect(t).toContain(
        'do update set "updated_at" = "excluded"."updated_at" where "excluded"."updated_at" > "app_data"."photos___starkeep_node_watermarks"."updated_at"',
      );
    }
  });

  it("is never registered as a syncable table", async () => {
    await installPhotos();
    const q = state.queries.find((x) => x.text.includes('"platform"."app_syncable_namespaces"'));
    expect(JSON.stringify(q?.params)).not.toContain("_starkeep_node_watermarks");
  });
});

describe("install DDL for Drive (fileAccessAll)", () => {
  it("writes zero access_grants rows but grants every category metadata table", async () => {
    await runAppInstallDdl(opts, "starkeep-drive", [], true, [], false);
    const s = stmts();
    expect(s.some((t) => t.includes('insert into "platform"."access_grants"'))).toBe(false);
    // Full write on common_data.records
    expect(
      s.some((t) =>
        t.includes(
          "GRANT INSERT, UPDATE, DELETE ON common_data.records TO starkeep_app_starkeep_drive",
        ),
      ),
    ).toBe(true);
    // Every grantable category's metadata table is granted (spot-check a few)
    for (const cat of ["image", "video", "document"]) {
      expect(
        s.some((t) => t.includes(`GRANT INSERT, UPDATE ON common_data.record_${cat}_metadata`)),
        cat,
      ).toBe(true);
    }
    // No namespace row: Drive has no app-specific syncable data
    expect(s.some((t) => t.startsWith('insert into "platform"."app_syncable_namespaces"'))).toBe(
      false,
    );
  });
});

describe("read-only app install DDL", () => {
  it("grants SELECT but never INSERT/UPDATE/DELETE on common_data.records", async () => {
    await runAppInstallDdl(
      opts,
      "viewer",
      [{ types: ["document/pdf"], access: "read", metadataWrite: false, rationale: "t" }],
      false,
    );
    const s = stmts();
    expect(s.some((t) => t.includes("GRANT SELECT ON common_data.records"))).toBe(true);
    expect(s.some((t) => t.includes("GRANT INSERT, UPDATE, DELETE ON common_data.records"))).toBe(
      false,
    );
    // The records' node watermarks mirror that: a role that cannot land a
    // record cannot raise its entry at the database layer.
    expect(s).toContain(
      "GRANT SELECT ON common_data.node_watermarks_records TO starkeep_app_viewer",
    );
    expect(
      s.some((t) =>
        /GRANT [^;]*(INSERT|UPDATE|DELETE)[^;]* ON common_data\.node_watermarks_records/.test(t),
      ),
    ).toBe(false);
    // Metadata: read yes, write no (no readwrite, no metadataWrite)
    expect(s.some((t) => t.includes("GRANT SELECT ON common_data.record_document_metadata"))).toBe(
      true,
    );
    expect(
      s.some((t) => t.includes("GRANT INSERT, UPDATE ON common_data.record_document_metadata")),
    ).toBe(false);
  });

  it("metadata_write without readwrite still grants metadata-table writes (thumbnail-worker shape)", async () => {
    await runAppInstallDdl(
      opts,
      "thumbs",
      [{ types: ["image/jpeg"], access: "read", metadataWrite: true, rationale: "t" }],
      false,
    );
    const s = stmts();
    expect(s.some((t) => t.includes("GRANT INSERT, UPDATE, DELETE ON common_data.records"))).toBe(
      false,
    );
    expect(
      s.some((t) => t.includes("GRANT INSERT, UPDATE ON common_data.record_image_metadata")),
    ).toBe(true);
  });
});

describe("the label-key registry", () => {
  /** Install with an explicit key set — the photos fixture declares none. */
  async function installWithKeys(keys: Array<{ key: string; description: string }>) {
    const ir = photosManifest.infraRequirements;
    await runAppInstallDdl(
      opts,
      "photos",
      ir.fileAccess,
      ir.fileAccessAll,
      ir.appSpecificSyncable.tables,
      ir.appSpecificSyncable.files,
      keys,
    );
  }

  it("upserts one row per declared key, carrying its description", async () => {
    await installWithKeys([
      { key: "thumbnail", description: "A derived thumbnail" },
      { key: "crop", description: "A user-made crop" },
    ]);
    const s = stmts();
    const inserts = s.filter((t) => t.includes('insert into "platform"."app_label_keys"'));
    expect(inserts).toHaveLength(2);
    // Upsert, not plain insert: a reinstall must not fail on the existing row,
    // and an edited description has to land.
    expect(
      inserts.every((t) => t.includes('on conflict ("app_id", "key") do update set "description"')),
    ).toBe(true);
  });

  it("revokes keys the manifest no longer declares", async () => {
    // An upgrade that drops a key has to actively delete it, not merely stop
    // re-adding it — the write path reads this table to reject undeclared keys.
    await installWithKeys([{ key: "thumbnail", description: "kept" }]);
    const stale = stmts().find(
      (t) => t.includes('delete from "platform"."app_label_keys"') && t.includes('"key" not in'),
    );
    expect(stale, "no stale-key cleanup was issued").toBeTruthy();
    expect(stale).toContain('"app_id" =');
  });

  it("revokes every key when a manifest declares none", async () => {
    await installWithKeys([]);
    const s = stmts();
    const del = s.find((t) => t.includes('delete from "platform"."app_label_keys"'));
    expect(del, "an app that declares no keys must still clear old ones").toBeTruthy();
    // Unqualified by key — there is no surviving key to exclude.
    expect(del).not.toContain('"key" not in');
    expect(s.some((t) => t.includes('insert into "platform"."app_label_keys"'))).toBe(false);
  });

  it("scopes the stale-key cleanup to one app", async () => {
    // The delete is the dangerous statement here: unscoped, an install would
    // wipe every other app's declarations. (Values are bound, so what is
    // checkable in the statement text is that the predicate is there at all.)
    await installWithKeys([{ key: "thumbnail", description: "d" }]);
    const deletes = stmts().filter((t) => t.includes('delete from "platform"."app_label_keys"'));
    expect(deletes.length).toBeGreaterThan(0);
    expect(deletes.every((t) => t.includes('where "app_id" ='))).toBe(true);
  });
});

describe("install DDL: the public-sharing capability", () => {
  function install(publicSharing: boolean) {
    const ir = photosManifest.infraRequirements;
    return runAppInstallDdl(
      opts,
      "photos",
      ir.fileAccess,
      ir.fileAccessAll,
      ir.appSpecificSyncable.tables,
      ir.appSpecificSyncable.files,
      ir.labelKeys,
      publicSharing,
    );
  }

  it("records the capability when the manifest declares it", async () => {
    await install(true);
    const insert = state.queries.find((q) =>
      q.text.includes('insert into "public_sharing"."app_capabilities"'),
    );
    expect(insert?.params).toEqual(["photos"]);
    expect(stmts().some((t) => t.includes('delete from "public_sharing"."app_capabilities"'))).toBe(
      false,
    );
  });

  it("leaves Starkeep Drive's capability to the admin-web switch", async () => {
    // Drive's manifest never declares the capability, so writing the row from
    // it would revoke the switch on every Drive reinstall.
    const ir = photosManifest.infraRequirements;
    await runAppInstallDdl(
      opts,
      "starkeep-drive",
      ir.fileAccess,
      ir.fileAccessAll,
      [],
      false,
      [],
      false,
    );
    expect(stmts().some((t) => t.includes('"public_sharing"."app_capabilities"'))).toBe(false);
  });

  it("revokes the capability on an install whose manifest no longer declares it", async () => {
    await install(false);
    const del = state.queries.find((q) =>
      q.text.includes('delete from "public_sharing"."app_capabilities"'),
    );
    expect(del?.text).toContain('where "app_id" =');
    expect(del?.params).toEqual(["photos"]);
  });
});

describe("uninstall DDL", () => {
  const uninstallPhotos = () => {
    const ir = photosManifest.infraRequirements;
    return runAppUninstallDdl(opts, "photos", "Photos", ir.fileAccess, ir.fileAccessAll);
  };

  it("deletes the app's public shares, its capability, its delegations, their OAuth rows, its job enrollments and its browser keys", async () => {
    // A public link reads through the creating app's role, so with the app
    // gone nothing could serve it, and a reinstall must not revive it. An
    // outside client's access ends with the app for the same reason.
    const links = Array.from({ length: 23 }, (_, i) => ({ id: `link-${i}` }));
    state.answers = [
      {
        match: 'from "public_sharing"."public_shares" where "app_id" =',
        get rows() {
          return links.splice(0, 10);
        },
      },
    ];
    await uninstallPhotos();
    // At most ten links in one transaction, because each takes its picture along.
    const batches = state.queries.filter((q) =>
      q.text.startsWith('delete from "public_sharing"."public_shares" where "id" in'),
    );
    expect(batches.map((q) => q.params.length)).toEqual([10, 10, 3]);
    for (const table of [
      '"public_sharing"."app_capabilities"',
      '"delegation"."grants"',
      '"delegation"."refresh_tokens"',
      '"delegation"."authorizations"',
      '"delegation"."jobs"',
      '"platform"."browser_keys"',
    ]) {
      const del = state.queries.find((q) => q.text.includes(`delete from ${table}`));
      expect(del?.text).toContain('where "app_id" =');
      expect(del?.params).toEqual(["photos"]);
    }
  });

  it("ends every view in the app, on a cloud that has the table of views (ACCESS-608)", async () => {
    const ends = () =>
      state.queries.filter((q) => q.text.startsWith('delete from "platform"."library_views"'));
    await uninstallPhotos();
    expect(ends()).toEqual([]);
    state.answers = [
      { match: 'from "information_schema"."tables"', rows: [{ table_name: "library_views" }] },
    ];
    await uninstallPhotos();
    expect(ends()).toEqual([
      { text: 'delete from "platform"."library_views" where "app_id" = $1', params: ["photos"] },
    ]);
  });

  it("leaves no old view to a reinstall, also after an uninstall by a build that knew none (ACCESS-608)", async () => {
    const ends = () =>
      state.queries.filter((q) => q.text.startsWith('delete from "platform"."library_views"'));
    const table = {
      match: 'from "information_schema"."tables"',
      rows: [{ table_name: "library_views" }],
    };
    // An update of an installed app keeps the views.
    state.answers = [
      table,
      { match: 'from "platform"."app_registry"', rows: [{ app_id: "photos" }] },
    ];
    await installPhotos();
    expect(ends()).toEqual([]);
    state.answers = [table];
    await installPhotos();
    expect(ends()).toEqual([
      { text: 'delete from "platform"."library_views" where "app_id" = $1', params: ["photos"] },
    ]);
  });

  it("revokes the app's grants and login, and keeps its tables and PG role", async () => {
    state.pgRoleExists = true;
    state.iamMappingExists = true;
    await uninstallPhotos();
    const s = stmts();
    expect(
      s.some((t) => t.includes("REVOKE ALL ON common_data.records FROM starkeep_app_photos")),
    ).toBe(true);
    expect(s.some((t) => t.includes("REVOKE ALL ON common_data.record_image_metadata"))).toBe(true);
    expect(s).toContain(
      "REVOKE ALL ON common_data.node_watermarks_records FROM starkeep_app_photos",
    );
    expect(
      s.some((t) => t.includes("REVOKE USAGE ON SCHEMA common_data FROM starkeep_app_photos")),
    ).toBe(true);
    expect(
      s.some((t) => t.includes('delete from "platform"."access_grants" where "app_id" =')),
    ).toBe(true);
    expect(s.some((t) => t.includes('delete from "platform"."app_syncable_namespaces"'))).toBe(
      true,
    );
    // A mapping left naming the deleted IAM role could be claimed by whoever
    // recreates that predictable role name.
    expect(s).toContain(
      `AWS IAM REVOKE "starkeep_app_photos" FROM 'arn:aws:iam::111122223333:role/starkeep-app-photos-role'`,
    );
    // The data stays: no schema, role or table goes.
    expect(s.some((t) => t.includes("DROP SCHEMA"))).toBe(false);
    expect(s.some((t) => t.startsWith("DROP ROLE"))).toBe(false);
    expect(s.some((t) => t.includes("DROP TABLE"))).toBe(false);
  });

  it("records the kept tables before it deletes the namespace row", async () => {
    const tablesJson = JSON.stringify([{ name: "captions", pkColumns: ["id"] }]);
    state.answers = [
      {
        match: 'from "platform"."app_syncable_namespaces"',
        rows: [{ tables_json: tablesJson, files_enabled: true }],
      },
    ];
    await uninstallPhotos();
    const insert = state.queries.findIndex((q) =>
      q.text.startsWith('insert into "platform"."retained_app_data"'),
    );
    const del = state.queries.findIndex((q) =>
      q.text.startsWith('delete from "platform"."app_syncable_namespaces"'),
    );
    expect(insert).toBeGreaterThanOrEqual(0);
    expect(del).toBeGreaterThan(insert);
    expect(state.queries[insert]!.params).toEqual(["photos", "Photos", tablesJson, true]);
  });

  it("writes no kept-data record for an app with no namespace row", async () => {
    await uninstallPhotos();
    expect(stmts().some((t) => t.includes('"platform"."retained_app_data"'))).toBe(false);
  });

  it("skips AWS IAM REVOKE when the probe reports no mapping", async () => {
    await runAppUninstallDdl(opts, "photos", "Photos", [], false);
    expect(stmts().some((t) => t.startsWith("AWS IAM REVOKE"))).toBe(false);
  });

  it("deletes the app's label DECLARATIONS but never its label rows", async () => {
    // Common data outlives the app that wrote it: reinstalling re-exposes the
    // annotations, and a reader doesn't lose them because the producer was
    // temporarily removed. Purging a departed app's claims is an explicit
    // admin action, not a side effect of uninstall.
    state.pgRoleExists = true;
    await uninstallPhotos();
    const s = stmts();
    expect(
      s.some((t) => t.includes('delete from "platform"."app_label_keys" where "app_id" =')),
    ).toBe(true);
    expect(s.some((t) => t.includes('"common_data"."record_labels"'))).toBe(false);
  });
});

describe("install over kept data", () => {
  it("deletes the kept-data record once the namespace row names the tables", async () => {
    state.answers = [
      { match: 'from "information_schema"."tables"', rows: [{ table_name: "retained_app_data" }] },
    ];
    await installPhotos();
    const s = stmts();
    const namespace = s.findIndex((t) =>
      t.startsWith('insert into "platform"."app_syncable_namespaces"'),
    );
    const record = s.findIndex((t) => t.startsWith('delete from "platform"."retained_app_data"'));
    expect(record).toBeGreaterThan(namespace);
    // Adopted, not recreated: every create in the install is IF NOT EXISTS.
    expect(s.some((t) => t.includes("DROP SCHEMA"))).toBe(false);
  });

  // A deployment whose cloud data server predates the kept-data table can hold
  // no kept data, so an install there has no record to delete and must not
  // fail on the missing table. Only the uninstall needs the table.
  it("completes on a cluster whose shared schema predates the kept-data table", async () => {
    state.retainedTableMissing = true;
    await expect(installPhotos()).resolves.toBeUndefined();
    expect(stmts().some((t) => t.startsWith('delete from "platform"."retained_app_data"'))).toBe(
      false,
    );
  });
});

describe("delete-data DDL", () => {
  it("drops the app's tables, the mapping and the role, and deletes the record last", async () => {
    state.answers = [
      {
        match: "c.relacl",
        rows: [
          // A table that a later manifest no longer declared is the app's too.
          { name: "photos__dropped", acl: "{admin=arwdDxt/admin,starkeep_app_photos=arwd/admin}" },
          { name: "photos__image_enriched", acl: "{starkeep_app_photos=arwd/admin}" },
          { name: "photos__b__notes", acl: "{starkeep_app_photos__b=arwd/admin}" },
          {
            name: "starkeep_drive___starkeep_byte_coverage",
            acl: "{starkeep_app_starkeep_drive=arwd/admin,=r/admin}",
          },
        ],
      },
    ];
    state.pgRoleExists = true;
    state.iamMappingExists = true;
    await runAppDataDeleteDdl(opts, "photos");
    const s = stmts();
    expect(s.filter((t) => t.startsWith("DROP TABLE"))).toEqual([
      'DROP TABLE IF EXISTS app_data."photos__dropped"',
      'DROP TABLE IF EXISTS app_data."photos__image_enriched"',
    ]);
    const drop = s.indexOf('DROP TABLE IF EXISTS app_data."photos__image_enriched"');
    const revoke = s.indexOf(
      `AWS IAM REVOKE "starkeep_app_photos" FROM 'arn:aws:iam::111122223333:role/starkeep-app-photos-role'`,
    );
    const dropRole = s.indexOf('DROP ROLE "starkeep_app_photos"');
    const record = s.findIndex((t) => t.startsWith('delete from "platform"."retained_app_data"'));
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(revoke).toBeGreaterThan(drop);
    expect(dropRole).toBeGreaterThan(revoke);
    expect(record).toBeGreaterThan(dropRole);
    expect(s.some((t) => t.includes("DROP SCHEMA"))).toBe(false);
    // The role's last grant, without which DROP ROLE fails.
    const usage = s.indexOf('REVOKE ALL ON SCHEMA app_data FROM "starkeep_app_photos"');
    expect(usage).toBeGreaterThan(drop);
    expect(dropRole).toBeGreaterThan(usage);
  });

  it("is a no-op replay when the role and mapping are already gone", async () => {
    await runAppDataDeleteDdl(opts, "photos");
    const s = stmts();
    expect(s.some((t) => t.startsWith("AWS IAM REVOKE"))).toBe(false);
    expect(s.some((t) => t.startsWith("DROP ROLE"))).toBe(false);
  });
});

describe("counting kept cloud data", () => {
  it("counts live rows per table and the files, and reports a missing table as zero", async () => {
    const columns = [{ name: "id", type: "text" as const, primaryKey: true, notNull: true }];
    const tables = [
      appSyncableTableInfo("captions", columns),
      appSyncableTableInfo("gone", columns),
      FILE_RECORDS_TABLE_INFO,
    ];
    state.answers = [
      {
        match: 'from "platform"."retained_app_data"',
        rows: [
          {
            app_id: "photos",
            name: "Photos",
            tables_json: JSON.stringify(tables),
            files_enabled: true,
            retained_at: "2026-11-17T10:00:00Z",
          },
        ],
      },
      {
        match: "c.relacl",
        rows: [{ name: "photos__captions" }, { name: "photos___starkeep_sync_records" }],
      },
      {
        match: 'from "app_data"."photos___starkeep_sync_records"',
        rows: [{ n: "3", bytes: "4096" }],
      },
      { match: 'from "app_data"."photos__captions"', rows: [{ n: "12" }] },
    ];
    const counts = await countRetainedAppDataDsql(opts, "photos");
    expect(counts).toMatchObject({
      tables: [
        { name: "captions", rowCount: 12 },
        { name: "gone", rowCount: 0 },
      ],
      totalRows: 12,
      files: { count: 3, totalBytes: 4096 },
    });
    expect(stmts().filter((t) => t.includes('from "app_data"."photos__captions"'))[0]).toContain(
      '"deleted_at" is null',
    );
  });

  it("answers null when the cloud keeps no data for the app", async () => {
    expect(await countRetainedAppDataDsql(opts, "photos")).toBeNull();
  });
});
