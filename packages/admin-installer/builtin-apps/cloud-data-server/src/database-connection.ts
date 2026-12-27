/**
 * What the data server does when the cloud's database does not answer
 * (STA-492, STA-449).
 *
 * `pg` waits for a connection without a limit, and a connection that never
 * opened can hold a request until the function's own limit of 30 seconds. So a
 * connection gets {@link CONNECT_LIMIT_MS}, and one that did not open gets one
 * new attempt: the database received nothing, so the attempt repeats nothing.
 *
 * When no connection opens, the request answers 503, which tells an app that
 * the work never started and that even a write is safe to repeat. That holds
 * only while the request has sent no writing statement, so each request keeps
 * a note of its first one.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type pg from "pg";
import { isTransientConnectionError } from "../../../src/retry-on-access-denied";
import type { APIGatewayResponse } from "./handler-utils.js";

/**
 * How long a connection may take, from the TCP open through TLS and the sign-in
 * to the database's first "ready". A normal one takes well under a second.
 */
export const CONNECT_LIMIT_MS = 5_000;

/** How long a closing connection may wait for the database before its socket is destroyed. */
const CLOSE_GRACE_MS = 2_000;

/** The `Retry-After` of the 503, in seconds. */
const RETRY_AFTER_SECONDS = 5;

/** No connection to the database opened, so the database received nothing. */
export class DatabaseNotReached extends Error {
  constructor(cause: unknown) {
    super(`no connection to the database opened: ${(cause as Error)?.message ?? String(cause)}`, {
      cause,
    });
    this.name = "DatabaseNotReached";
  }
}

/**
 * `connectOnce`, with one new attempt at once after a connection that did not
 * open. The attempt is spent once for all calls of the returned function, so a
 * loop that calls it again after a refused sign-in does not multiply the wait.
 * A refusal by the database passes through, because the database answered.
 */
export function withNewAttempt(
  label: string,
  connectOnce: () => Promise<pg.Client>,
): () => Promise<pg.Client> {
  let spent = false;
  const attempt = async (whenOpened?: (took: string) => void): Promise<pg.Client> => {
    const startedAt = Date.now();
    const took = () => `${((Date.now() - startedAt) / 1000).toFixed(1)}s`;
    try {
      const client = await connectOnce();
      whenOpened?.(took());
      return client;
    } catch (err) {
      if (!isTransientConnectionError(err)) throw err;
      console.warn(`${label}: no connection after ${took()} (${(err as Error).message})`);
      throw new DatabaseNotReached(err);
    }
  };
  return async () => {
    try {
      return await attempt();
    } catch (err) {
      if (spent || !(err instanceof DatabaseNotReached)) throw err;
      spent = true;
      return await attempt((took) => console.log(`${label}: a new attempt opened in ${took}`));
    }
  };
}

/**
 * Close a client. A database that went silent never finishes the close, so the
 * socket is destroyed after the grace period.
 */
export async function closeClient(client: pg.Client): Promise<void> {
  const timer = setTimeout(() => client.connection.stream.destroy(), CLOSE_GRACE_MS);
  try {
    await client.end();
  } finally {
    clearTimeout(timer);
  }
}

const currentRequest = new AsyncLocalStorage<{ sentWrite: boolean }>();

/** Run one request with its own note of whether it sent a writing statement. */
export function notingWrites<T>(request: () => Promise<T>): Promise<T> {
  return currentRequest.run({ sentWrite: false }, request);
}

/** Whether a statement starts as a SELECT. Such a statement can still call a function that writes. */
function startsAsSelect(text: string): boolean {
  return /^\s*select\b/i.test(text);
}

/**
 * Note a statement before it goes out. Everything but a SELECT counts as a
 * write, because a wrong "nothing was written" could store something twice.
 */
export function noteStatement(text: string): void {
  const request = currentRequest.getStore();
  if (request && !startsAsSelect(text)) request.sentWrite = true;
}

/** The sessions that may write. `null` is a session of the platform that names no library. */
const WRITING_SESSIONS: ReadonlySet<string | null> = new Set([null, "own", "set"]);

/**
 * Whether a session sends its statements through {@link queryReadOnly}, by what
 * it reaches. A kind that is not in the list counts as reading.
 */
export function onlyReads(reaches: string | null): boolean {
  return !WRITING_SESSIONS.has(reaches);
}

/**
 * Send one statement for a view of another person's library (STA-461), which
 * may only read. Three walls hold that, each without the others:
 *
 * 1. A text that does not start as a SELECT never leaves this function.
 * 2. The database runs the statement in a read-only transaction, where it
 *    refuses each write with 25006, also one inside a function that a SELECT
 *    calls. Aurora DSQL refuses the same setting for a whole connection.
 * 3. The extended protocol takes one statement per message, so no text can end
 *    the transaction and write after it.
 */
export async function queryReadOnly(
  client: Pick<pg.ClientBase, "query">,
  text: string,
  values?: readonly unknown[],
): Promise<{ rows: Record<string, unknown>[] }> {
  assertViewReads(text);
  const statement = { text, values: [...(values ?? [])], queryMode: "extended" };
  await client.query("BEGIN READ ONLY");
  let rows: Record<string, unknown>[];
  try {
    rows = (await client.query(statement)).rows as Record<string, unknown>[];
  } catch (err) {
    // The statement's own error matters, also when the connection is gone.
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  }
  await client.query("COMMIT");
  return { rows };
}

/** Refuse a statement of a view that does not start as a SELECT, before anything sends it. */
export function assertViewReads(text: string): void {
  if (!startsAsSelect(text)) {
    throw new Error(`a view only reads, so it cannot send: ${text.trim().slice(0, 40)}`);
  }
}

/**
 * A runner that starts each work after the one before it has ended. Two reads
 * of one view must not run at once on one connection: the end of the first
 * transaction would leave the second read outside of any.
 */
export function oneAfterTheOther(): <T>(work: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const run = last.then(work);
    last = run.catch(() => {});
    return run;
  };
}

/** The 503 for a request that reached no database and wrote nothing, or null for any other failure. */
export function databaseNotReachedAnswer(err: unknown): APIGatewayResponse | null {
  if (!(err instanceof DatabaseNotReached)) return null;
  if (currentRequest.getStore()?.sentWrite !== false) return null;
  return {
    statusCode: 503,
    headers: {
      "Content-Type": "application/json",
      "Retry-After": String(RETRY_AFTER_SECONDS),
    },
    body: JSON.stringify({ error: "The cloud isn't answering. Try again." }),
  };
}
