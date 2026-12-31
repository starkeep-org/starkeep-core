/**
 * Scripted DatabaseClientFactory for handler tests. Every SQL statement the
 * handler issues must be matched by a scripted route, otherwise the fake
 * throws with the offending text — unscripted queries are test bugs, not
 * silent empty results.
 */
import { serializeHLC } from "@starkeep/protocol-primitives";
import type {
  AuroraDsqlDatabaseAdapterOptions,
  DatabaseClient,
  DatabaseClientFactory,
} from "@starkeep/storage-aurora-dsql";

export interface LoggedQuery {
  text: string;
  values: unknown[];
}

type Rows = Record<string, unknown>[];

/**
 * The answer to a record upsert that landed: the written row's id, as
 * `RETURNING "id"` gives it. An empty answer means that the write's condition
 * kept the stored row.
 */
export const writtenRecord = (q: LoggedQuery): Rows => [{ id: q.values[0] }];

export class FakeDsql implements DatabaseClientFactory {
  readonly log: LoggedQuery[] = [];
  private readonly routes: Array<{ match: RegExp; rows: (q: LoggedQuery) => Rows }> = [];

  on(match: RegExp, rows: Rows | ((q: LoggedQuery) => Rows)): this {
    this.routes.push({ match, rows: typeof rows === "function" ? rows : () => rows });
    return this;
  }

  /**
   * A route consulted only after every `on(...)` route has missed.
   *
   * For defaults a helper wants to supply without shadowing what a test
   * registers later — `on` routes match in registration order, so a default
   * registered by a helper would otherwise win over the test's own answer.
   */
  otherwise(match: RegExp, rows: Rows | ((q: LoggedQuery) => Rows)): this {
    this.fallbacks.push({ match, rows: typeof rows === "function" ? rows : () => rows });
    return this;
  }
  private readonly fallbacks: Array<{ match: RegExp; rows: (q: LoggedQuery) => Rows }> = [
    // No stored choice, so every account may use every app. A test about the
    // apps of an account answers with `on(ACCOUNT_APPS, …)`.
    { match: ACCOUNT_APPS, rows: () => [] },
  ];

  /** Logged queries whose SQL matches. */
  calls(match: RegExp): LoggedQuery[] {
    return this.log.filter((q) => match.test(q.text));
  }

  private terminateOnEnd = false;

  /**
   * Answer each statement a macrotask later, and make `end()` reject every
   * statement the client has not answered yet, the way `pg` does.
   *
   * By default `end()` does nothing, so a handler that closes its client while
   * a query is still running passes here and crashes in Lambda. With this on, a
   * route that returns an un-awaited query from inside the handler's `try`
   * fails: the `finally` closes the client first (STA-79).
   */
  terminateInFlightOnEnd(): this {
    this.terminateOnEnd = true;
    return this;
  }

  private answer(text: string, values: unknown[] | undefined): { rows: Rows } {
    const q: LoggedQuery = { text, values: values ?? [] };
    this.log.push(q);
    for (const route of [...this.routes, ...this.fallbacks]) {
      if (route.match.test(text)) return { rows: route.rows(q) };
    }
    throw new Error(`FakeDsql: unscripted SQL: ${text}`);
  }

  async createClient(_options: AuroraDsqlDatabaseAdapterOptions): Promise<DatabaseClient> {
    if (!this.terminateOnEnd) {
      return {
        query: async (text, values) => this.answer(text, values),
        end: async () => {},
      };
    }
    const inFlight = new Set<(err: Error) => void>();
    return {
      query: (text, values) =>
        new Promise((resolve, reject) => {
          inFlight.add(reject);
          setImmediate(() => {
            if (!inFlight.delete(reject)) return;
            try {
              resolve(this.answer(text, values));
            } catch (err) {
              reject(err);
            }
          });
        }),
      end: async () => {
        for (const reject of inFlight) reject(new Error("Connection terminated"));
        inFlight.clear();
      },
    };
  }
}

/** The read of the stored row before an app's own write to any of its tables. */
export const READ_BEFORE_WRITE = /from \(select 1\) as "one" left join "app_data"/;

/**
 * A fake pre-scripted with the queries every authenticated request makes: the
 * caller's access_grants rows and the cloud-clock seed reads.
 *
 * The two label routes are here rather than per-test because the **sync
 * exchange** scans `record_labels` on every Drive-channel round — labels ride
 * that channel alongside records — so any test that touches /sync/exchange
 * needs them whether or not it is about labels.
 *
 * Both are scoped to the *sync* shapes specifically (the full-table scan
 * ordered by primary key, and the watermark fold). Routes match in
 * registration order, first match wins, so a broader pattern here would
 * shadow the `.on(...)` a label test registers for hydration or the reverse
 * query — which is exactly what it did on the first attempt.
 */
export function fakeDsqlWithGrants(
  grantRows: Array<{ type_id: string; access: string }> = [],
  /**
   * Stored availability rows, if the test needs any.
   *
   * A parameter rather than a `.on(...)` a test adds afterwards, because routes
   * match in **registration order** and this helper registers first — a default
   * here would shadow any per-test override, which is the trap this file
   * already warns about for the label routes. Passing them in is the only way
   * to both default the common case (no rows: everything reads as instant) and
   * let a test say otherwise.
   */
  availabilityRows: Rows = [],
  /**
   * Rows the record-level dedup lookup should find, if the test needs any.
   *
   * A parameter for the same reason as `availabilityRows`: routes match in
   * registration order and this helper registers first, so a default here
   * would shadow any per-test `.on(...)` — and the dedup query's SQL is also
   * matched by the broad `select * from "common_data"."records"` pattern most
   * registration tests use, which makes the shadowing silent rather than loud.
   */
  dedupRows: Rows = [],
): FakeDsql {
  return (
    new FakeDsql()
      .on(/from "platform"\."access_grants"/, grantRows)
      // Every record listing now reads availability in one batched query. Empty
      // by default: no stored row means the default (instant), which is the
      // ordinary state of an object nothing has moved.
      //
      // Scoped to the select-*-by-key shape specifically. A looser pattern would
      // also swallow the restore rate limit's aggregate below and hand it a row
      // list where it expects a count — which would "work" by accident, since the
      // missing column reads as zero.
      .on(/select \* from "common_data"\."object_availability"/, availabilityRows)
      // The restore rate limit's in-flight aggregate. No rows = nothing in
      // flight, which is what every test that isn't about the limit wants.
      .on(/count\(.*\) .*from "common_data"\."object_availability"/, [])
      // Issuing a restore records the new state.
      .on(/insert into "common_data"\."object_availability"/, [])
      // The cloud-clock seed, from the records' and labels' node watermarks.
      .on(/from "common_data"\."node_watermarks_(?:records|labels)" where "node_id" like/, [])
      // Record-level dedup runs on every registration now, not just for
      // children. Empty by default: no existing record for these bytes, which is
      // the ordinary case. Tests that exercise dedup override it.
      .on(/from "common_data"\."records" where "content_hash" =/, dedupRows)
      .on(/from "common_data"\."record_labels" order by "record_id"/, [])
      // DELETE /data/records/:id cascades to labels on every record delete,
      // since DSQL has no foreign keys to do it. Returns no rows; tests that
      // assert on the cascade read `db.calls(...)`, which logs every statement
      // regardless of which route answered it.
      .on(/update "common_data"\."record_labels" set "deleted_at"/, [])
      // A record delete tombstones the record's metadata row, and a restore lifts
      // the stamp again, in whichever category table holds it. No rows either way.
      .on(/update "common_data"\."record_\w+_metadata" set "deleted_at"/, [])
      // The reaper's hard delete, at the end of the retention window.
      .on(/delete from "common_data"\."record_\w+_metadata"/, [])
      // Every listing of originals in a stand-in category asks for the page's
      // stand-ins, to build each item's size summary. None by default; a test
      // about stand-ins answers with `on(STAND_INS_OF_PAGE, …)`, which wins.
      .otherwise(STAND_INS_OF_PAGE, [])
      // The lazy reads check whether a common-data file is in S3, starting from
      // Drive's bytes watermark. None by default, so every key takes a HEAD,
      // which the S3 mock answers.
      .otherwise(/from "app_data"\."starkeep_drive___starkeep_byte_coverage"/, [])
      // Every synced write is a transaction that raises its node watermarks,
      // and every coverage read comes from them. None by default: no author
      // has landed anything. A test about coverage answers with `on(...)`.
      // Every upload route and every Drive walk over a missing file asks which
      // records carry `starkeep/no-cloud`. None by default; a test about the
      // refusal answers with `on(NO_CLOUD_LABELS, [noCloudLabelRow(id)])` and
      // the marked record by id.
      .otherwise(NO_CLOUD_LABELS, [])
      .otherwise(/^(?:BEGIN|COMMIT|ROLLBACK)$/, [])
      .otherwise(NODE_WATERMARK_RAISE, [])
      .otherwise(NODE_WATERMARK_READ, [])
  );
}

/** The read of which apps an account may use. */
export const ACCOUNT_APPS = /from "platform"\."accounts"/;

/** An account that may use these apps alone, as {@link ACCOUNT_APPS} reads it. */
export const onlyApps = (...appIds: string[]): Rows =>
  (appIds.length > 0 ? appIds : [null]).map((app_id) => ({ all_apps: false, app_id }));

/** A node watermark raise, on the common-data tables or an app's. */
export const NODE_WATERMARK_RAISE =
  /^insert into "(?:common_data"\."node_watermarks_(?:records|labels)|app_data"\."\w+__starkeep_node_watermarks)" /;

/** A coverage read of the node watermarks, on the common-data tables or an app's. */
export const NODE_WATERMARK_READ =
  /^select .* from "(?:common_data"\."node_watermarks_(?:records|labels)|app_data"\."\w+__starkeep_node_watermarks)"/;

/** The reverse label read that lists the user's `starkeep/no-cloud` records. */
export const NO_CLOUD_LABELS =
  /from "common_data"\."record_labels" where "deleted_at" is null and "app_id" = \$1 and "key" = \$2/;

/** A live `starkeep/no-cloud` label row on `recordId`. */
export function noCloudLabelRow(recordId: string): Record<string, unknown> {
  return {
    record_id: recordId,
    app_id: "starkeep",
    key: "no-cloud",
    value: "",
    record_type: "image/jpeg",
    created_at: TEST_HLC,
    updated_at: TEST_HLC,
    node_id: "test",
    deleted_at: null,
  };
}

/** The page-wide stand-in lookup behind every listing's size summary. */
export const STAND_INS_OF_PAGE =
  /from "common_data"\."records" where "parent_id" in \(.*\) and "stand_in_role" in/;

/**
 * The children lookup a delete makes to find what cascades. Tests register it
 * ahead of any broader `select * from "common_data"."records"` route, which would
 * otherwise answer it with the record itself.
 */
export const CHILDREN_OF =
  /from "common_data"\."records" where "parent_id" = \$1 and "deleted_at" is null/;

const TEST_HLC = serializeHLC({ wallTime: Date.UTC(2026, 0, 1), counter: 0, nodeId: "test" });

/** A common_data.records row in the adapter's PostgresRow shape. */
export function recordRow(
  partial: { id: string; type: string } & Partial<Record<string, unknown>>,
): Record<string, unknown> {
  return {
    created_at: TEST_HLC,
    updated_at: TEST_HLC,
    deleted_at: null,
    version: 1,
    content_hash: "a".repeat(64),
    object_storage_key: `common-data/test-user/image/aa/${"a".repeat(64)}`,
    mime_type: "application/octet-stream",
    size_bytes: 3,
    original_filename: null,
    origin_app_id: "some-app",
    parent_id: null,
    stand_in_role: null,
    fidelity: null,
    stand_in_slot: null,
    ...partial,
  };
}

/** The columns a Kysely insert names, zipped with its values. */
function inserted(q: LoggedQuery): Record<string, unknown> {
  const columns = /\(([^)]+)\) values/
    .exec(q.text)![1]!
    .split(", ")
    .map((c) => c.slice(1, -1));
  return Object.fromEntries(columns.map((c, i) => [c, q.values[i]]));
}

/** Script `delegation.authorizations` as a table. Answers its rows by ID. */
export function keepAuthorizations(db: FakeDsql): Map<string, Record<string, unknown>> {
  const rows = new Map<string, Record<string, unknown>>();
  db.on(/insert into "delegation"\."authorizations"/, (q) => {
    const row = inserted(q);
    rows.set(row.id as string, row);
    return [];
  });
  db.on(/select .* from "delegation"\."authorizations" where "id" = \$1/, (q) => {
    const row = rows.get(q.values[0] as string);
    return row ? [row] : [];
  });
  db.on(/update "delegation"\."authorizations"/, (q) => {
    const id = q.values[5] as string;
    const row = rows.get(id);
    if (!row || row.code_hash !== null) return [];
    Object.assign(row, {
      mode: q.values[0],
      days: q.values[1],
      code_hash: q.values[2],
      code_expires_at_ms: q.values[3],
      expires_at_ms: q.values[4],
    });
    return [row];
  });
  db.on(/delete from "delegation"\."authorizations" where "id" = \$1/, (q) => {
    const row = rows.get(q.values[0] as string);
    rows.delete(q.values[0] as string);
    return row ? [row] : [];
  });
  db.on(/delete from "delegation"\."authorizations" where "expires_at_ms" <=/, []);
  return rows;
}
