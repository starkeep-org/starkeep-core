/**
 * Run `fn` with retry on AccessDenied. Used to absorb IAM PutRolePolicy
 * propagation delay after Manager attaches a temp-install policy: AWS docs
 * say propagation can take a couple of minutes worst case, and individual
 * (action, resource) pairs propagate independently — so each fresh action
 * needs its own probe before we hand control to whichever downstream
 * subsystem will exercise it.
 *
 * Default budget: 24 attempts, exp backoff capped at 10s → ~215s worst case.
 * The budget has to actually cover the "couple of minutes" propagation window
 * above: a freshly attached temp policy can still have no effect after 85s, so
 * a ~90s budget would give up just short of propagation. Backoff means the
 * success path stays fast — the larger ceiling only costs time when an action
 * is genuinely still propagating.
 *
 * AccessDenied is detected across four error shapes we've seen:
 *   - AWS SDK v3:  err.name === "AccessDeniedException" / "AccessDenied"
 *                  or err.message contains "AccessDenied".
 *   - DSQL via pg: the postgres driver surfaces dsql:DbConnectAdmin denial
 *                  as `error: unable to accept connection, access denied`
 *                  with hint `User: ... is not authorized to perform:
 *                  dsql:DbConnectAdmin ...`. Match the lowercase phrase
 *                  and the "not authorized to perform" hint.
 *   - Fresh principal: a *just-created* IAM role's assumed-session creds are
 *                  not yet recognized globally, so the first S3 call on them
 *                  fails `InvalidAccessKeyId: The AWS Access Key Id you
 *                  provided does not exist in our records.` This is the same
 *                  eventual-consistency class as PutRolePolicy propagation
 *                  (the principal exists, its identity just hasn't converged),
 *                  so it belongs on the same retry budget. A session minted
 *                  right after the role was deleted and created again under
 *                  the same name can stay refused for good (STA-307), so a
 *                  caller on a recreated role retries through
 *                  `retryingSession`, which assumes a new session after each
 *                  refusal.
 *
 * The loop also retries transient socket errors (`isTransientConnectionError`).
 * A propagation wait can run four minutes, and a local network blip in that
 * window, such as `read EADDRNOTAVAIL`, says nothing about the policy. Every
 * caller wraps an idempotent call, so replaying it after a socket error is safe.
 */

export interface RetryOpts {
  maxAttempts?: number;
  maxDelayMs?: number;
  /** Start no attempt later than this, for calls that take long themselves. Default: no limit. */
  maxElapsedMs?: number;
  /**
   * Also retry a call that AWS throttled, after this wait. Default: a throttled
   * call fails. When the budget ends, the last error that was no throttle is
   * thrown, because the throttle only hid that error.
   */
  throttledDelayMs?: number;
}

export function isAccessDeniedError(err: unknown): boolean {
  const e = err as { name?: string; message?: string; hint?: string };
  const name = e?.name;
  const message = e?.message ?? "";
  const hint = e?.hint ?? "";
  if (name === "AccessDeniedException" || name === "AccessDenied") return true;
  if (message.includes("AccessDenied")) return true;
  if (message.toLowerCase().includes("access denied")) return true;
  if (hint.includes("not authorized to perform")) return true;
  // Just-created IAM principal not yet globally recognized (see header).
  if (name === "InvalidAccessKeyId") return true;
  if (message.includes("does not exist in our records")) return true;
  return false;
}

/**
 * Whether AWS refused a call for its rate, after the SDK's own few attempts, or
 * because Cognito still works on another change to the same user pool.
 */
function isThrottledError(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return (
    e?.$metadata?.httpStatusCode === 429 ||
    [
      "TooManyRequestsException",
      "ThrottlingException",
      "Throttling",
      "ConcurrentModificationException",
    ].includes(e?.name ?? "")
  );
}

/**
 * Transient DSQL/socket failures that warrant a reconnect-and-retry rather than
 * failing the whole install/uninstall. DSQL connections can stall or drop
 * mid-DDL — observed as a raw `read ETIMEDOUT` on the TLS socket that pg
 * surfaces as an EventEmitter `error` (crashing the process if unhandled) or a
 * rejected query. These are node socket-level `code`s and the pg driver's
 * connection-terminated messages; distinct from AccessDenied (IAM propagation),
 * which has its own retry above.
 */
export function isTransientConnectionError(err: unknown): boolean {
  const e = err as { code?: string; message?: string; errors?: unknown[] };
  const code = e?.code ?? "";
  const message = (e?.message ?? "").toLowerCase();
  const transientCodes = [
    "ETIMEDOUT",
    "ECONNRESET",
    "EPIPE",
    "ECONNREFUSED",
    "ENETUNREACH",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EADDRNOTAVAIL",
  ];
  if (transientCodes.includes(code)) return true;
  if (message.includes("connection terminated")) return true;
  if (message.includes("timeout")) return true;
  if (message.includes("etimedout") || message.includes("econnreset")) return true;
  // AggregateError / wrapped socket errors (e.g. happy-eyeballs ETIMEDOUT).
  if (Array.isArray(e?.errors)) return e.errors.some(isTransientConnectionError);
  // A failed cloud migration wraps the database's error (STA-295).
  const cause = (err as { cause?: unknown } | null)?.cause;
  if (cause !== undefined && cause !== err) return isTransientConnectionError(cause);
  return false;
}

/**
 * DSQL optimistic-concurrency conflicts. DSQL's catalog is OCC-controlled and
 * some DDL runs partly async (`CREATE INDEX ASYNC`), so overlapping schema
 * changes surface as `schema has been updated by another transaction (OC001)`.
 * AWS's guidance for the OC* class is simply to retry the transaction — safe
 * here because the DDL bodies are idempotent, so a replay converges. Observed
 * intermittently on per-app install DDL in the Tier-3 e2e.
 *
 * NOTE: the data plane has an identical predicate in
 * packages/storage-aurora-dsql/src/occ-retry.ts (`isRetryableDsqlConflict`).
 * The two are kept as separate copies on purpose — this installer package does
 * not depend on storage-aurora-dsql, and the CDS Lambda artifact cannot import
 * this installer package at runtime. Keep them in sync when the OC* detection
 * changes.
 */
export function isRetryableDsqlConflict(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  const code = e?.code ?? "";
  const message = (e?.message ?? "").toLowerCase();
  if (code.startsWith("OC")) return true; // DSQL OCC conflict family (e.g. OC000/OC001)
  if (message.includes("updated by another transaction")) return true;
  if (message.includes("change conflicts with another transaction")) return true;
  return false;
}

/**
 * Errors that a retry loop gave up on. An enclosing loop rethrows such an
 * error at once, because nested budgets multiply: `makeDb`'s connect retry
 * runs inside the DDL's transient retry, and a cluster that never answered
 * cost five full connect budgets, about 97 minutes (STA-308). The inner loop
 * spent the budget meant for that error, so the outer one has none to add.
 */
const exhausted = new WeakSet<object>();

/**
 * The error's name and code for a log line, such as `InvalidAccessKeyId` or
 * `error/28000`, so a run's log shows which refusal each attempt met.
 *
 * pg's timeouts carry neither, so a socket or timeout error without them shows
 * its message, such as `Query read timeout`. The driver writes those messages,
 * and they hold no credential. Any other error's message stays out of the log.
 */
function errorCode(err: unknown): string {
  const e = err as { name?: string; code?: string; message?: string };
  const parts = [e?.name, e?.code].filter((p): p is string => !!p && p !== "Error");
  if (parts.length > 0) return parts.join("/");
  if (isTransientConnectionError(err) && e?.message) return e.message.slice(0, 80);
  return "?";
}

function isExhausted(err: unknown): boolean {
  return typeof err === "object" && err !== null && exhausted.has(err);
}

/**
 * Core retry loop: retry `fn` while `shouldRetry(err)` holds, with exponential
 * backoff. `retryOnAccessDenied` and `retryOnTransientDbError` are thin wrappers
 * that fix the predicate (and the diagnostic label prefix) for their case.
 */
async function retryWhile<T>(
  label: string,
  kind: (err: unknown) => string,
  shouldRetry: (err: unknown) => boolean,
  fn: () => Promise<T>,
  opts: RetryOpts,
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? 24;
  const maxDelayMs = opts.maxDelayMs ?? 10_000;
  const maxElapsedMs = opts.maxElapsedMs ?? Number.POSITIVE_INFINITY;
  const { throttledDelayMs } = opts;
  let backoff = 1000;
  let unthrottled: unknown;
  const start = Date.now();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const result = await fn();
      if (attempt > 1) {
        const elapsed = ((Date.now() - start) / 1000).toFixed(1);
        console.log(`[diag] ${label}: succeeded on attempt ${attempt} after ${elapsed}s`);
      }
      return result;
    } catch (err) {
      const elapsed = ((Date.now() - start) / 1000).toFixed(1);
      if (isExhausted(err)) {
        console.log(
          `[diag] ${label}: attempt ${attempt} met an error an inner retry gave up on, after ${elapsed}s`,
        );
        throw err;
      }
      const throttled = throttledDelayMs !== undefined && isThrottledError(err);
      if (!throttled && !shouldRetry(err)) {
        const name = (err as { name?: string })?.name;
        console.log(
          `[diag] ${label}: attempt ${attempt} non-retryable error after ${elapsed}s: ${name ?? "?"}`,
        );
        throw err;
      }
      if (!throttled) unthrottled = err;
      const delay = throttled ? throttledDelayMs : backoff;
      if (attempt === maxAttempts || Date.now() - start + delay > maxElapsedMs) {
        console.log(
          `[diag] ${label}: gave up after ${attempt} attempts / ${elapsed}s (${errorCode(err)})`,
        );
        const last = unthrottled ?? err;
        if (typeof last === "object" && last !== null) exhausted.add(last);
        throw last;
      }
      console.log(
        `[diag] ${label}: attempt ${attempt} ${throttled ? "throttled" : kind(err)} (${errorCode(err)}) at ${elapsed}s, retrying in ${(delay / 1000).toFixed(1)}s`,
      );
      await new Promise((r) => setTimeout(r, delay));
      if (!throttled) backoff = Math.min(backoff * 2, maxDelayMs);
    }
  }
  throw new Error(`unreachable: ${label}`);
}

export async function retryOnAccessDenied<T>(
  label: string,
  fn: () => Promise<T>,
  opts: RetryOpts = {},
): Promise<T> {
  return retryWhile(
    label,
    (err) => (isAccessDeniedError(err) ? "AccessDenied" : "transient-connection-error"),
    (err) => isAccessDeniedError(err) || isTransientConnectionError(err),
    fn,
    opts,
  );
}

/**
 * Retry a run of Pulumi's CLI that AWS refused. Pulumi itself stops at the
 * first refusal, of its state in S3 or of a resource.
 *
 * A read that AWS allowed does not show that the next call is allowed. When an
 * operation follows another within seconds, AWS still answers on the rights of
 * the earlier one's temp policy. Those rights lapse, and only then do the new
 * policy's rights arrive, so calls succeed, fail and succeed again.
 *
 * S3's refusal of the state can read `Forbidden` with the status code 403 and
 * without an "AccessDenied". A socket error is not retried here, because the CLI's output
 * can name a timeout that is no failure. `fn` must be safe to repeat.
 */
export async function retryOnPulumiRefusal<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return retryWhile(
    label,
    () => "AccessDenied",
    (err) =>
      isAccessDeniedError(err) || /status ?code: 403/i.test((err as Error | null)?.message ?? ""),
    fn,
    // The budget of the reads that the installer makes before Pulumi starts.
    { maxAttempts: 45, maxDelayMs: 10_000, maxElapsedMs: 415_000 },
  );
}

/**
 * Run calls on one session at a time, under `retryOnAccessDenied`. A call
 * that meets AccessDenied drops its session, and the retry opens a new one.
 * An open that failed is dropped too, because its promise would hand every
 * retry the same failure. A session whose call met a socket error stays.
 *
 * Two cases need a new session, not a wait. A probe on a live stack
 * (2026-12-04) found that an install-infra session which met a denial right
 * after a grant went on meeting stale denials, while every session assumed
 * later succeeded (STA-297). A session of an app role that was deleted and
 * created again under the same name met `InvalidAccessKeyId` on every S3 call
 * for 274 seconds (STA-307).
 *
 * `open` should assume each hop once: the retry here bounds the wait for a
 * trust policy that has not propagated, and a nested retry would multiply the
 * two budgets.
 */
export function retryingSession<S>(
  open: () => Promise<S>,
): <T>(label: string, use: (session: S) => Promise<T>, opts?: RetryOpts) => Promise<T> {
  let current: Promise<S> | undefined;
  return (label, use, opts = {}) =>
    retryOnAccessDenied(
      label,
      async () => {
        const opening = (current ??= open());
        let session: S;
        try {
          session = await opening;
        } catch (err) {
          if (current === opening) current = undefined;
          throw err;
        }
        try {
          return await use(session);
        } catch (err) {
          if (isAccessDeniedError(err) && current === opening) {
            current = undefined;
            console.log(
              `[diag] ${label}: dropped the refused session; the next attempt assumes a new one`,
            );
          }
          throw err;
        }
      },
      opts,
    );
}

/**
 * Retry `fn` on transient DSQL failures — socket drops/timeouts AND DSQL OCC
 * conflicts — reconnecting from scratch each attempt. Callers must make `fn`
 * self-contained (open its own connection, run its statements, close) and
 * idempotent, since a mid-run failure replays the whole body. Budget is short
 * by default — these clear in seconds; a persistent failure should surface,
 * not spin.
 */
export async function retryOnTransientDbError<T>(
  label: string,
  fn: () => Promise<T>,
  opts: RetryOpts = {},
): Promise<T> {
  return retryWhile(
    label,
    () => "transient-db-error",
    (err) => isTransientConnectionError(err) || isRetryableDsqlConflict(err),
    fn,
    {
      maxAttempts: opts.maxAttempts ?? 5,
      maxDelayMs: opts.maxDelayMs ?? 5_000,
    },
  );
}

/**
 * Retry one statement that DSQL refused with a conflict (40001), on the same
 * connection: the refused statement changed nothing. For a long run of
 * statements, whose enclosing {@link retryOnTransientDbError} would otherwise
 * spend one of its few attempts on each conflict.
 */
export async function retryOnDsqlConflict<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return retryWhile(label, () => "dsql-conflict", isRetryableDsqlConflict, fn, {
    maxAttempts: 5,
    maxDelayMs: 5_000,
  });
}
