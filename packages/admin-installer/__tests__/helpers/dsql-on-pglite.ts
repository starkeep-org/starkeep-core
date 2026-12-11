/**
 * PGlite behind a wrapper that holds a test to Aurora DSQL's rules: one
 * statement per query text, so no transaction ever holds two DDL statements,
 * and `CREATE INDEX ASYNC` (which PGlite lacks) for every index.
 */
import { PGlite } from "@electric-sql/pglite";
import { Kysely, PostgresDialect, type PostgresPoolClient } from "kysely";

export interface DsqlOnPglite {
  pg: PGlite;
  db: Kysely<never>;
  /** Every statement text the runner sent, and the most rows one statement changed. */
  seen: { statements: string[]; maxRowsChanged: number };
  close(): Promise<void>;
}

export async function openDsqlOnPglite(): Promise<DsqlOnPglite> {
  const pg = new PGlite();
  await pg.waitReady;
  const seen = { statements: [] as string[], maxRowsChanged: 0 };
  const query = async (text: string, values?: unknown[]) => {
    const body = text.trim().replace(/;\s*$/, "");
    // DSQL runs one DDL statement per transaction; a text with two statements
    // would be one implicit transaction.
    if (/;\s*\S/.test(body.replace(/'[^']*'/g, "''"))) {
      throw new Error(`multiple statements in one query: ${body.slice(0, 80)}`);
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
  return {
    pg,
    db,
    seen,
    close: async () => {
      await db.destroy();
      await pg.close();
    },
  };
}
