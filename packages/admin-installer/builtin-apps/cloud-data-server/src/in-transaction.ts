import { withOccRetry, type DatabaseClient } from "@starkeep/storage-aurora-dsql";

/** Run `work` in one transaction, again from its start when another writer came first. */
export function inTransaction<T>(
  label: string,
  client: DatabaseClient,
  work: () => Promise<T>,
): Promise<T> {
  return withOccRetry(label, async () => {
    await client.query("BEGIN");
    try {
      const result = await work();
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    }
  });
}
