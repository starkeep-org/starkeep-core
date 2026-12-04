/**
 * Sign-in handoffs: a session on its way from the cloud's main host to an
 * app's own address (STA-95).
 *
 * The managed login page returns every sign-in to `/auth/callback` on the
 * main host. For an app on its own address, the callback stores the session
 * here under a random single-use code and sends the browser to
 * `/auth/complete` on the app's host, which takes the row and sets the app's
 * cookies there.
 *
 * DSQL has no row-level security, so every role may touch the table, as with
 * `delegation.authorizations`. A row therefore holds nothing a reader can use:
 * the id is the SHA-256 of the code, which only the browser holds, and the
 * session is sealed under a key only the broker derives, with the id as part
 * of the associated data. A row lives 60 seconds, and taking it deletes it.
 */
import { createHash, randomBytes } from "node:crypto";
import { postgresCompiler, type DatabaseClient } from "@starkeep/storage-aurora-dsql";

/** MUST match the table `dsql-schema-init.ts` creates. */
export const SIGN_IN_HANDOFFS_TABLE = "platform.sign_in_handoffs";

/** How long the browser has to carry the code from the callback to the app's host. */
export const HANDOFF_TTL_MS = 60_000;

export interface HandoffRow {
  /** SHA-256 of the code, base64url. */
  id: string;
  /** The sealed session. */
  payload_ciphertext: string;
  created_at_ms: number;
  expires_at_ms: number;
}

type Db = Record<string, Record<string, unknown>>;
const compiler = postgresCompiler as unknown as import("kysely").Kysely<Db>;

async function run(
  client: DatabaseClient,
  compiled: { sql: string; parameters: readonly unknown[] },
): Promise<Record<string, unknown>[]> {
  const result = await client.query(compiled.sql, [...compiled.parameters]);
  return result.rows as Record<string, unknown>[];
}

function rowOf(raw: Record<string, unknown>): HandoffRow {
  return {
    id: String(raw.id),
    payload_ciphertext: String(raw.payload_ciphertext),
    // `bigint` comes back from `pg` as a string.
    created_at_ms: Number(raw.created_at_ms),
    expires_at_ms: Number(raw.expires_at_ms),
  };
}

/** A fresh handoff code, 256 random bits, and the id its row takes. */
export function newHandoffCode(): { code: string; id: string } {
  const code = randomBytes(32).toString("base64url");
  return { code, id: handoffIdOf(code) };
}

/** The row id a code names. */
export function handoffIdOf(code: string): string {
  return createHash("sha256").update(code).digest("base64url");
}

export async function insertHandoff(client: DatabaseClient, row: HandoffRow): Promise<void> {
  await run(
    client,
    compiler
      .insertInto(SIGN_IN_HANDOFFS_TABLE)
      .values({ ...row })
      .compile(),
  );
}

/**
 * Delete the row `id` names and return it as it stood, or null. Of two
 * concurrent takes of one code, at most one gets the row.
 */
export async function takeHandoff(client: DatabaseClient, id: string): Promise<HandoffRow | null> {
  const rows = await run(
    client,
    compiler
      .deleteFrom(SIGN_IN_HANDOFFS_TABLE)
      .where("id", "=", id)
      .returning(["id", "payload_ciphertext", "created_at_ms", "expires_at_ms"])
      .compile(),
  );
  return rows[0] ? rowOf(rows[0]) : null;
}

/** Delete every row whose code expired by `nowMs`: sign-ins the browser never finished. */
export async function deleteExpiredHandoffs(client: DatabaseClient, nowMs: number): Promise<void> {
  await run(
    client,
    compiler.deleteFrom(SIGN_IN_HANDOFFS_TABLE).where("expires_at_ms", "<=", nowMs).compile(),
  );
}
