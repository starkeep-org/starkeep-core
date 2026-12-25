import type { HLCClock } from "@starkeep/protocol-primitives";
import {
  FIELD_HLCS_COLUMN,
  appSyncableObjectKey,
  appSyncableObjectPrefix,
  deserializeHLC,
  serializeHLC,
} from "@starkeep/protocol-primitives";
import type { ObjectStorageAdapter } from "@starkeep/storage-adapter";
import type {
  AppSyncableNamespaceStore,
  AppSyncableApplier,
  AppSyncableRowEntry,
  AppSyncableWriteConditions,
  ChangeNotifier,
} from "@starkeep/sync-engine";
import type { AppFileEntry, AppSpecificOperations, ApiSubject, RowWriteResult } from "../types.js";
import { parseQuery, type AppTables } from "../query/parse.js";
import { checkValue } from "../query/values.js";
import { SYSTEM_COLUMN_NAMES } from "./columns.js";
import {
  QueryParseError,
  type ParsedQuery,
  type ParsedQueryResult,
  type QueryTableSchema,
} from "../query/types.js";
import { validateTableName } from "./validation.js";
import {
  FILE_RECORDS_TABLE,
  RESERVED_TABLE_NAMES,
  fileIndexCreatedAtProblem,
  isSerializedHLC,
} from "./reserved.js";

export interface AppSpecificFactoryOptions {
  namespace: AppSyncableNamespaceStore;
  applier: AppSyncableApplier;
  fileStorage: ObjectStorageAdapter;
  /**
   * Builds a URL the caller can hand back to a browser to fetch the file.
   * Optional — when omitted, `fileUrl()` returns null.
   */
  buildFileUrl?: (key: string, mimeType: string, expiresIn: number) => string;
  clock: HLCClock;
  /**
   * Optional notifier. When provided, every successful app-specific write
   * (row insert/update/delete, file put/delete) emits a `local-change-recorded`
   * event tagged with the calling app's id so the sync supervisor can nudge
   * the owning per-app engine. Omit if you don't want app-specific writes to
   * wake the sync loop (e.g. cloud-server use where there is no supervisor).
   */
  changeNotifier?: ChangeNotifier;
  /**
   * The user whose files these are: the segment every key carries
   * (`apps/<appId>/<userId>/syncable/...`). On a node, the library's bound
   * user, or `LOCAL_USER_SEGMENT` before binding; in the cloud, the request's
   * subject. An accessor, because a node's library can be bound while it runs.
   */
  userId: () => string;
}

/**
 * A file-index row the server cannot read. The fault is in the server's own
 * data, not in the request, so both data servers answer it with 500 where
 * every other `listFiles` failure answers 400.
 */
export class CorruptFileIndexRowError extends Error {
  override readonly name = "CorruptFileIndexRowError";
}

/**
 * A file-index row's `created_at` as an ISO instant.
 *
 * The index has one format, the HLC the registering node stamped. Both
 * appliers refuse a row in any other format (`requireWellFormedFileIndexRow`),
 * so this check fires only for a row stored before that refusal existed or
 * written around the applier, and it fails the listing loudly.
 */
function fileIndexInstant(key: string, value: unknown): string {
  const problem = fileIndexCreatedAtProblem(key, value);
  if (problem !== null) throw new CorruptFileIndexRowError(problem);
  return new Date(deserializeHLC(value as string).wallTime).toISOString();
}

/**
 * Check a caller's write options before they reach the applier. An option of
 * the wrong type is a caller error, and silently treating `"true"` as absent
 * would turn a guarded write into an unguarded one.
 */
function writeConditions(options: {
  readonly ifAbsent?: unknown;
  readonly ifUpdatedAt?: unknown;
}): AppSyncableWriteConditions {
  const conditions: { ifAbsent?: boolean; ifUpdatedAt?: string } = {};
  if (options.ifAbsent !== undefined) {
    if (typeof options.ifAbsent !== "boolean") throw new Error("ifAbsent must be a boolean");
    conditions.ifAbsent = options.ifAbsent;
  }
  if (options.ifUpdatedAt !== undefined) {
    if (!isSerializedHLC(options.ifUpdatedAt)) {
      throw new Error("ifUpdatedAt must be a row's updated_at, as a read returned it");
    }
    conditions.ifUpdatedAt = options.ifUpdatedAt;
  }
  return conditions;
}

/**
 * Builds the per-request `appSpecific` view. Returns a factory shaped to
 * plug directly into `createCommonDataApi({ getAppSpecific })`.
 *
 * All row mutations are applied directly via the applier, which uses LWW on
 * `updated_at`. The same applier the pull path uses is called here, making
 * the code path identical regardless of whether a change originated locally
 * or arrived from a remote.
 */
export function createAppSpecificFactory(
  options: AppSpecificFactoryOptions,
): (subject: ApiSubject) => AppSpecificOperations | null {
  const { namespace, applier, fileStorage, buildFileUrl, clock, changeNotifier, userId } = options;

  return (subject) => {
    if (subject.subjectType !== "app") return null;
    const appId = subject.subjectId;
    const ns = namespace.get(appId);
    if (!ns) return null;

    function emitLocalChange(): void {
      changeNotifier?.emit({
        eventType: "local-change-recorded",
        recordIds: [],
        timestamp: clock.now(),
        originAppId: appId,
      });
    }
    // Framework-reserved tables (e.g. `_starkeep_sync_records`) live in
    // ns.tables so the applier and pull scanner see them, but apps must not
    // be able to address them through insertRow/updateRow/etc.
    const declaredTables = new Set(ns.tableNames.filter((t) => !RESERVED_TABLE_NAMES.has(t)));

    function resolveTable(table: string): void {
      validateTableName(table);
      if (RESERVED_TABLE_NAMES.has(table)) {
        throw new Error(
          `Table "${table}" is reserved by the sync runtime and not writable by apps`,
        );
      }
      if (!declaredTables.has(table)) {
        throw new Error(`App "${appId}" did not declare app-syncable table "${table}"`);
      }
    }

    async function upsertFileRecord(
      key: string,
      meta: {
        contentHash: string;
        mimeType: string;
        sizeBytes: number;
        originalFilename?: string | null;
      },
    ): Promise<void> {
      const ts = clock.now();
      const tsStr = serializeHLC(ts);
      const row: Record<string, unknown> = {
        id: key,
        object_storage_key: key,
        content_hash: meta.contentHash,
        mime_type: meta.mimeType,
        size_bytes: meta.sizeBytes,
        original_filename: meta.originalFilename ?? null,
        origin_app_id: appId,
        created_at: tsStr,
        updated_at: tsStr,
        deleted_at: null,
      };
      const entry: AppSyncableRowEntry = {
        timestamp: ts,
        appId,
        table: FILE_RECORDS_TABLE,
        op: "insert",
        row,
      };
      await applier.apply(entry);
    }

    /**
     * The table description the parser validates against.
     *
     * Built from the namespace registry rather than from a manifest, because
     * the data servers never see a manifest. A registry row written before
     * column types existed reports `columns: null`, and the parser narrows what
     * it will answer accordingly — see `QueryTableSchema.columns`.
     */
    function schemaFor(table: string): QueryTableSchema {
      const info = ns!.tables.find((t) => t.name === table)!;
      return {
        name: table,
        pkColumns: info.pkColumns,
        columns: info.columns ?? null,
        // App tables carry no platform edges, so there is nothing to hydrate.
        includable: [],
      };
    }

    /**
     * The app's tables, as joins and subqueries see them.
     *
     * The same guard as the path: a reserved or undeclared table is not
     * reachable through a join either.
     */
    const queryTables: AppTables = {
      names: [...declaredTables],
      schemaOf(table) {
        try {
          resolveTable(table);
        } catch (err) {
          throw new QueryParseError(err instanceof Error ? err.message : String(err));
        }
        return schemaFor(table);
      },
    };

    /**
     * Check an app's row values against the columns it declared, and return the
     * row in the canonical form each value's declared type defines.
     *
     * A declared type is only worth having if something enforces it, and the
     * write path is the only place it *can* be enforced: once a value is in the
     * table, the query grammar's promise that `due < $x` compares instants
     * rather than characters depends on every writer having emitted the
     * canonical form. Leaving that to app discipline puts a correctness
     * property in the one place the platform cannot check it.
     *
     * **Returning the checked value rather than only its verdict** is what makes
     * `boolean` writable. `checkValue` accepts `true`, `false`, `0` and `1` and
     * normalizes all four to a JavaScript boolean, which is the one form both
     * appliers know how to bind — the same normalization the read path has
     * always applied to a predicate value. An earlier version called
     * `checkValue` for its error message and passed the caller's row through
     * untouched, so a `true` reached SQLite's driver, which binds no boolean.
     *
     * Only declared columns are checked. An undeclared key is left to the
     * applier, which fails on it as it always has — narrowing that is a
     * separate decision with its own migration. The one exception is the
     * platform's {@link FIELD_HLCS_COLUMN}: the table has it, so the applier
     * would store the app's value. SQLite takes the name in any case.
     */
    function validateRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
      if (Object.keys(row).some((name) => name.toLowerCase() === FIELD_HLCS_COLUMN)) {
        throw new Error(`"${FIELD_HLCS_COLUMN}" is not a column of "${table}"`);
      }
      const info = ns!.tables.find((t) => t.name === table);
      if (!info) return row;
      const normalized: Record<string, unknown> = { ...row };
      for (const [name, value] of Object.entries(row)) {
        const columns = info.columns;
        const column = columns.find((c) => c.name === name);
        if (!column) continue;
        // The sync runtime writes its own columns and does not answer to the
        // app's declarations for them.
        if (SYSTEM_COLUMN_NAMES.has(name)) continue;
        const checked = checkValue(column, value);
        if (!checked.ok) {
          throw new Error(`${table}: ${checked.message}`);
        }
        normalized[name] = checked.value;
      }
      return normalized;
    }

    function requireQueryCapable(): QueryCapableApplier {
      const capable = applier as QueryCapableApplier;
      if (typeof capable.runQuery !== "function") {
        throw new Error("The configured applier does not support queries");
      }
      return capable;
    }

    /**
     * Read the reserved `_starkeep_sync_records` index row for `key`, bypassing
     * the `resolveTable` guard that (correctly) blocks apps from addressing the
     * reserved table through the normal query path. Returns null when no live
     * (non-tombstoned) row exists; the query path always excludes tombstones.
     *
     * The query is built here rather than parsed from parameters because this
     * is the framework reading its own bookkeeping, not an app asking a
     * question — there is no caller input to validate.
     */
    async function readFileRecord(key: string): Promise<Record<string, unknown> | null> {
      const result = await requireQueryCapable().runQuery(appId, FILE_RECORDS_TABLE, {
        mode: "rows",
        table: FILE_RECORDS_TABLE,
        select: null,
        joins: [],
        where: [{ column: "id", predicate: { op: "eq", value: key } }],
        order: [{ column: "id", direction: "asc", nulls: "last" }],
        limit: 1,
        pageToken: null,
        include: [],
      });
      return result.mode === "rows" ? (result.rows[0] ?? null) : null;
    }

    async function tombstoneFileRecord(key: string): Promise<void> {
      const ts = clock.now();
      const tsStr = serializeHLC(ts);
      // Soft-delete via the standard LWW applier delete path. The applier
      // also bumps updated_at on the row so the tombstone propagates.
      const entry: AppSyncableRowEntry = {
        timestamp: ts,
        appId,
        table: FILE_RECORDS_TABLE,
        op: "delete",
        row: { updated_at: tsStr },
        where: { id: key },
      };
      await applier.apply(entry);
    }

    /**
     * Apply an app's own row write and report what it did. The conditions,
     * even empty ones, ask the applier to say why a write changed nothing.
     * Only a write that changed a row wakes the sync loop.
     */
    async function applyAppWrite(
      entry: AppSyncableRowEntry,
      conditions: AppSyncableWriteConditions,
    ): Promise<RowWriteResult> {
      const outcome = await applier.apply(entry, conditions);
      if (!outcome) {
        throw new Error("The configured applier reports no outcome for an app's own write");
      }
      if (outcome.changes > 0) emitLocalChange();
      return outcome;
    }

    function ensureFilesEnabled(): void {
      if (!ns!.filesEnabled) {
        throw new Error(`App "${appId}" did not opt in to syncable files`);
      }
    }

    return {
      async insertRow(table, row, options = {}) {
        resolveTable(table);
        const conditions = writeConditions(options);
        const checked = validateRow(table, row);
        const ts = clock.now();
        const entry: AppSyncableRowEntry = {
          timestamp: ts,
          appId,
          table,
          op: "insert",
          row: { ...checked, updated_at: serializeHLC(ts), deleted_at: null },
        };
        return applyAppWrite(entry, conditions);
      },

      async updateRow(table, where, patch, options = {}) {
        resolveTable(table);
        const conditions = writeConditions({ ifUpdatedAt: options.ifUpdatedAt });
        // Both halves: a patch writes values and a `where` compares them, and a
        // value that does not match its column would mean one thing on SQLite's
        // dynamic typing and another on Postgres. Both halves are normalized
        // too, since a `where` comparing an un-normalized value against a
        // normalized column matches nothing.
        const checkedPatch = validateRow(table, patch);
        const checkedWhere = validateRow(table, where);
        const ts = clock.now();
        const entry: AppSyncableRowEntry = {
          timestamp: ts,
          appId,
          table,
          op: "update",
          row: { ...checkedPatch, updated_at: serializeHLC(ts) },
          where: checkedWhere,
        };
        return applyAppWrite(entry, conditions);
      },

      async deleteRow(table, where, options = {}) {
        resolveTable(table);
        const conditions = writeConditions({ ifUpdatedAt: options.ifUpdatedAt });
        const checkedWhere = validateRow(table, where);
        const ts = clock.now();
        const entry: AppSyncableRowEntry = {
          timestamp: ts,
          appId,
          table,
          op: "delete",
          where: checkedWhere,
        };
        return applyAppWrite(entry, conditions);
      },

      async query(table, params) {
        resolveTable(table);
        // Parse, then run. Reads go directly to the applier's store — no
        // change-log roundtrip, since a read produces no entry.
        const parsed = parseQuery(schemaFor(table), params, { tables: queryTables });
        return requireQueryCapable().runQuery(appId, table, parsed);
      },

      async registerFile(
        subKey: string,
        meta: {
          contentHash: string;
          mimeType: string;
          sizeBytes: number;
          originalFilename?: string | null;
        },
      ) {
        // Records the index row for bytes already uploaded out-of-band (the
        // direct-to-S3 presign flow), so the file becomes visible to statFile
        // and cross-channel sync without the server ever holding the bytes.
        ensureFilesEnabled();
        const key = appSyncableObjectKey(appId, userId(), subKey);
        await upsertFileRecord(key, meta);
        emitLocalChange();
        return { key };
      },

      async getFile(subKey) {
        ensureFilesEnabled();
        const key = appSyncableObjectKey(appId, userId(), subKey);
        const result = await fileStorage.get(key);
        if (!result) return null;
        const data =
          result.data instanceof Uint8Array
            ? result.data
            : new Uint8Array(result.data as ArrayBuffer);
        return { bytes: data, mimeType: result.contentType ?? "application/octet-stream" };
      },

      async statFile(subKey: string) {
        // Existence + metadata from the index row — no S3 round-trip and no
        // byte download. The index is the authoritative existence signal.
        ensureFilesEnabled();
        const key = appSyncableObjectKey(appId, userId(), subKey);
        const row = await readFileRecord(key);
        if (!row) return null;
        return {
          mimeType: (row["mime_type"] as string) ?? "application/octet-stream",
          sizeBytes: Number(row["size_bytes"] ?? 0),
          contentHash: (row["content_hash"] as string) ?? "",
        };
      },

      async deleteFile(subKey) {
        ensureFilesEnabled();
        const key = appSyncableObjectKey(appId, userId(), subKey);
        await fileStorage.delete(key);
        await tombstoneFileRecord(key);
        emitLocalChange();
      },

      async listFiles(opts) {
        ensureFilesEnabled();
        const keyPrefix = appSyncableObjectPrefix(appId, userId());
        const subPrefix = opts?.prefix ?? "";
        // The same checks and the same forms a sub-key gets, so a prefix cannot
        // reach outside the app's own namespace either, and a fully qualified
        // prefix lists what a fully qualified key would name.
        const listPrefix =
          subPrefix === "" ? keyPrefix : appSyncableObjectKey(appId, userId(), subPrefix);
        // The framework reading its own index, as `readFileRecord` does: the
        // app names only a prefix and a page, never the reserved table. The
        // query still goes through the parser, so the limit's default and cap
        // and the page token's checks are the table query's own.
        const params: { where: string; order: string; limit?: string; page_token?: string } = {
          where: JSON.stringify({ id: { prefix: listPrefix } }),
          order: JSON.stringify([{ col: "id" }]),
        };
        if (opts?.limit !== undefined) params.limit = opts.limit;
        if (opts?.pageToken !== undefined) params.page_token = opts.pageToken;
        const parsed = parseQuery(schemaFor(FILE_RECORDS_TABLE), params);
        const result = await requireQueryCapable().runQuery(appId, FILE_RECORDS_TABLE, parsed);
        if (result.mode !== "rows") throw new Error("listFiles: expected rows");
        const files: AppFileEntry[] = result.rows.map((row) => ({
          subKey: String(row["id"]).slice(keyPrefix.length),
          sizeBytes: Number(row["size_bytes"] ?? 0),
          mimeType: (row["mime_type"] as string | null) ?? "application/octet-stream",
          originalFilename: (row["original_filename"] as string | null) ?? null,
          createdAt: fileIndexInstant(String(row["id"]), row["created_at"]),
        }));
        return { files, truncated: result.truncated, pageToken: result.pageToken };
      },

      async fileUrl(subKey, opts) {
        ensureFilesEnabled();
        const key = appSyncableObjectKey(appId, userId(), subKey);
        // Existence via the index (no byte download); presign only if present.
        const row = await readFileRecord(key);
        if (!row) return null;
        const mimeType = (row["mime_type"] as string) ?? "application/octet-stream";
        const expiresIn = opts?.expiresIn ?? 3600;
        return buildFileUrl ? buildFileUrl(key, mimeType, expiresIn) : null;
      },
    };
  };
}

/** Optional capability for appliers that can execute read queries. */
interface QueryCapableApplier extends AppSyncableApplier {
  runQuery(appId: string, table: string, query: ParsedQuery): Promise<ParsedQueryResult>;
}
