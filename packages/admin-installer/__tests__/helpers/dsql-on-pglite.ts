/**
 * PGlite behind a wrapper that holds a test to Aurora DSQL's rules: one
 * statement per query text, so no transaction ever holds two DDL statements,
 * `CREATE INDEX ASYNC` (which PGlite lacks) for every index, no rename of an
 * index, and 10 schemas at most.
 *
 * Two texts of the catalog still read otherwise than on DSQL (seen on
 * 2026-12-12). DSQL's `indkey` of a primary key lists every column of the table,
 * such as `1 2 3 4 5 6` with `indnkeyatts` 2, and PGlite's lists the key columns
 * alone. DSQL's `relacl` prints all rights as `arwdDxt`, and PGlite's as
 * `arwdDxtm`.
 */
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect, type PostgresPoolClient } from "kysely";

export interface DsqlOnPglite {
  pg: PGlite;
  db: Kysely<never>;
  /**
   * Drop the connection before this many more changes run, so a run stops
   * there. Reads do not count: a run that stops at one leaves the same state.
   * Null for never.
   */
  changesLeft: number | null;
  /** Refuse the next statement of this kind with a conflict, as DSQL may refuse any. */
  conflictOnce: RegExp | null;
  /** Every statement text the runner sent, and the most rows one statement changed. */
  seen: { statements: string[]; maxRowsChanged: number };
  close(): Promise<void>;
}

export async function openDsqlOnPglite(): Promise<DsqlOnPglite> {
  const pg = new PGlite();
  await pg.waitReady;
  const cluster = { changesLeft: null, conflictOnce: null } as DsqlOnPglite;
  const seen = { statements: [] as string[], maxRowsChanged: 0 };
  const query = async (text: string, values?: unknown[]) => {
    const body = text.trim().replace(/;\s*$/, "");
    // DSQL runs one DDL statement per transaction; a text with two statements
    // would be one implicit transaction.
    if (/;\s*\S/.test(body.replace(/'[^']*'/g, "''"))) {
      throw new Error(`multiple statements in one query: ${body.slice(0, 80)}`);
    }
    if (/^ALTER INDEX/i.test(body)) throw new Error("unsupported statement: AlterIndex");
    if (cluster.changesLeft !== null && !/^SELECT/i.test(body) && cluster.changesLeft-- <= 0)
      throw new Error("Connection terminated unexpectedly");
    if (cluster.conflictOnce?.test(body)) {
      cluster.conflictOnce = null;
      throw Object.assign(new Error("change conflicts with another transaction (OC001)"), {
        code: "40001",
      });
    }
    if (/^CREATE SCHEMA/i.test(body)) {
      const { rows } = await pg.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_namespace
         WHERE nspname !~ '^pg_' AND nspname NOT IN ('information_schema', 'public')`,
      );
      if (rows[0]!.n >= 10)
        throw Object.assign(new Error("more than 10 schemas not allowed"), { code: "54000" });
    }
    seen.statements.push(body.replace(/\s+/g, " "));
    const result = await pg.query(body.replace(/\bINDEX ASYNC\b/g, "INDEX"), values);
    if (/^UPDATE/i.test(body)) {
      seen.maxRowsChanged = Math.max(seen.maxRowsChanged, result.affectedRows ?? 0);
    }
    return {
      rows: result.rows,
      rowCount: result.affectedRows ?? result.rows.length,
      command: body.split(/\s+/)[0]!.toUpperCase(),
    };
  };
  const db = new Kysely<never>({
    dialect: new PostgresDialect({
      pool: {
        connect: async () => ({ query, release() {} }) as unknown as PostgresPoolClient,
        end: async () => {},
      },
    }),
  });
  return Object.assign(cluster, {
    pg,
    db,
    seen,
    close: async () => {
      await db.destroy();
      await pg.close();
    },
  });
}
