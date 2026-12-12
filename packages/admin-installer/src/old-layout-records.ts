/**
 * Which files the database still knows, for the cleanup of the old layout
 * (STA-295). A member's deletion marks the record and leaves the cloud's file,
 * so a missing copy of a file that any record names is a lost one.
 */
import { CLOUD_TABLES } from "@starkeep/protocol-primitives";
import type { SqlRunner } from "./dsql-migrations/state";

const KEYS_PER_QUERY = 500;

/** Those of `keys` that any member's record names, live or in the Trash (F53). */
export async function commonDataKeysInUse(
  run: SqlRunner,
  keys: readonly string[],
): Promise<string[]> {
  const inUse = new Set<string>();
  for (let i = 0; i < keys.length; i += KEYS_PER_QUERY) {
    const asked = keys.slice(i, i + KEYS_PER_QUERY);
    const { rows } = await run(
      `SELECT object_storage_key FROM ${CLOUD_TABLES.records}
       WHERE object_storage_key IN (${asked.map((_, n) => `$${n + 1}`).join(", ")})`,
      asked,
    );
    for (const row of rows) inUse.add(String(row.object_storage_key));
  }
  return [...inUse];
}
