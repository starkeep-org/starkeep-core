/** The limits of Aurora DSQL for one transaction, for the test clients that play them on Postgres. */
import type { PGlite } from "@electric-sql/pglite";

/** The most rows that it changes in one transaction. */
export const MAX_ROWS = 3_000;

const MAX_BYTES = 10_000_000;

/**
 * What the rows that the open transaction wrote, new or changed, count towards
 * Aurora DSQL's limit of 10 MB. The database does not say how it counts. The two
 * numbers are an estimate for labels, whose texts are in two indexes as well:
 * with names as long as in the cloud, about 1,950 new labels with the longest key
 * and value fill a transaction. The estimate says nothing about metadata, which
 * no index holds.
 */
const WRITTEN_BYTES = ["records", "record_labels", "record_image_metadata"]
  .map(
    (table) =>
      `select sum(greatest(0, 17 * length(t::text) - 2540)) as bytes from common_data.${table} t
       where xmin::text = pg_current_xact_id()::text`,
  )
  .join(" union all ");

/** The refusal of a statement after which its transaction has changed more than {@link MAX_ROWS}. */
export const tooManyRows = () =>
  Object.assign(new Error("transaction row limit exceeded"), { code: "54000" });

/** The refusal that a COMMIT of the open transaction gets for its size, or null. */
export async function commitRefusal(pg: PGlite): Promise<Error | null> {
  const sums = await pg.query<{ bytes: string | null }>(WRITTEN_BYTES);
  const bytes = sums.rows.reduce((sum, row) => sum + Number(row.bytes), 0);
  if (bytes <= MAX_BYTES) return null;
  return Object.assign(new Error("transaction size limit 10mb exceeded"), { code: "54000" });
}
