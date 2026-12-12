/**
 * The broker's way into the database as an app: assume the app's role, and
 * connect as the app's database role. The broker (`api-handler.ts`) uses it for
 * every request, and the session authorizer for its one read as Starkeep Drive.
 *
 * The broker's own guards on what a statement may touch wrap the factory in
 * `api-handler.ts`.
 */
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { DsqlSigner } from "@aws-sdk/dsql-signer";
import pg from "pg";
import type {
  AuroraDsqlDatabaseAdapterOptions,
  DatabaseClient,
  DatabaseClientFactory,
} from "@starkeep/storage-aurora-dsql";

// The session tag naming the user a per-app session acts for. Mirror of
// SESSION_USER_TAG in packages/admin-installer/src/iam.ts, which the trust and
// broker policies restrict the broker to; kept in sync by hand because this
// handler is a separately-deployed artifact.
const SESSION_USER_TAG = "starkeep:userId";

// ---------------------------------------------------------------------------
// Per-app credential cache (STS sessions ~15 min, refreshed at 14 min)
// ---------------------------------------------------------------------------

/** The app role and the user a session was assumed for. */
interface AppSessionKey {
  readonly appId: string;
  readonly accountId: string;
  readonly userId: string | null;
}

/**
 * One app session. The fields change in place when `renewAppCreds` replaces
 * a refused session, so every adapter built on the object signs with the
 * session it holds at the time of the call.
 */
export interface CachedCreds {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiresAt: number; // ms epoch
  readonly session: AppSessionKey;
}

/** Keyed by app and user: each user's session carries that user's tag. */
const credentialCache = new Map<string, CachedCreds>();
const CRED_REFRESH_BUFFER_MS = 60_000; // refresh 60s before expiry

/**
 * Credentials for one app's role, acting for one user.
 *
 * The session carries the `starkeep:userId` tag, and the per-app boundary and
 * runtime policy scope every common-data and app-file object to it, so S3 itself
 * refuses one user's session another user's objects — the IAM layer under
 * the broker's own key checks. `userId` null is a session that names no user,
 * which reaches no user's objects: the health check and the S3-event path,
 * which write only database rows.
 */
export async function getAppCreds(
  appId: string,
  accountId: string,
  userId: string | null,
): Promise<CachedCreds> {
  const cacheKey = credentialCacheKey(appId, userId);
  const cached = credentialCache.get(cacheKey);
  if (cached && cached.expiresAt - Date.now() > CRED_REFRESH_BUFFER_MS) {
    return cached;
  }

  const stackPrefix = process.env.STACK_PREFIX;
  const region = process.env.AWS_REGION ?? "us-east-1";
  if (!stackPrefix) {
    throw new Error("STACK_PREFIX env var is required");
  }

  const appRoleArn = `arn:aws:iam::${accountId}:role/${stackPrefix}-app-${appId}-role`;

  // Single-hop AssumeRole: the CDS Lambda exec role's broker-power policy
  // permits sts:AssumeRole on ${prefix}-app-*, and every per-app role's
  // trust policy lists the CDS role as a principal. No Manager involvement.
  const sts = new STSClient({ region });
  const appResult = await sts.send(
    new AssumeRoleCommand({
      RoleArn: appRoleArn,
      RoleSessionName: `lambda-app-${appId}-${Date.now()}`,
      DurationSeconds: 900,
      ...(userId !== null ? { Tags: [{ Key: SESSION_USER_TAG, Value: userId }] } : {}),
    }),
  );
  const ac = appResult.Credentials;
  if (!ac?.AccessKeyId || !ac.SecretAccessKey || !ac.SessionToken || !ac.Expiration) {
    throw new Error(`Failed to assume app role for ${appId}`);
  }

  const creds: CachedCreds = {
    accessKeyId: ac.AccessKeyId,
    secretAccessKey: ac.SecretAccessKey,
    sessionToken: ac.SessionToken,
    expiresAt: ac.Expiration.getTime(),
    session: { appId, accountId, userId },
  };
  credentialCache.set(cacheKey, creds);
  return creds;
}

function credentialCacheKey(appId: string, userId: string | null): string {
  return `${appId}\u0000${userId ?? ""}`;
}

/**
 * Replace a session that a service refused as invalid or expired: drop the
 * cache entry that still holds it, assume the app's role again, and copy the
 * new session into `creds`, so the request's other adapters sign with it too.
 *
 * An uninstall deletes the app's role, and a reinstall creates it again under
 * the same name with a new principal id. The old role's sessions stop working
 * at once, while the cache would keep handing them out for up to 14 minutes
 * (STA-305). A `creds` that no longer holds `refusedToken` was renewed
 * already, by another client of the same request.
 */
async function renewAppCreds(creds: CachedCreds, refusedToken: string): Promise<void> {
  if (creds.sessionToken !== refusedToken) return;
  const { appId, accountId, userId } = creds.session;
  const cacheKey = credentialCacheKey(appId, userId);
  if (credentialCache.get(cacheKey)?.sessionToken === refusedToken) {
    credentialCache.delete(cacheKey);
  }
  const fresh = await getAppCreds(appId, accountId, userId);
  if (creds.sessionToken !== refusedToken) return;
  creds.accessKeyId = fresh.accessKeyId;
  creds.secretAccessKey = fresh.secretAccessKey;
  creds.sessionToken = fresh.sessionToken;
  creds.expiresAt = fresh.expiresAt;
}

/**
 * Whether a connect failed because the database refused the session's token
 * itself, as DSQL does for a session of a deleted role: "unable to accept
 * connection, access denied" with the hint "The security token included in
 * the request is invalid." An expired session reads "is expired".
 */
function isRefusedSessionToken(err: unknown): boolean {
  const e = err as { message?: string; hint?: string; detail?: string };
  const text = [e?.message, e?.hint, e?.detail].filter(Boolean).join(" ").toLowerCase();
  return /security token included in the request is (invalid|expired)/.test(text);
}

/**
 * Whether STS denied an AssumeRole, as it does for a role created a moment ago
 * whose trust policy has not yet propagated. The installer's role chain
 * retries the same signature (`isPropagationError` in
 * `admin-installer/src/session.ts`); the Lambda artifact cannot import the
 * installer, so the two copies stay in step by hand.
 */
function isAssumeRoleDenied(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  const message = (err as { message?: string })?.message ?? "";
  return name === "AccessDenied" || /not authorized to perform: sts:AssumeRole/i.test(message);
}

// Account ID parsed from the Lambda invocation context's ARN. Lambda does not
// expose the function ARN as an env var — only the invocation context does
// (`context.invokedFunctionArn`), so the caller must thread it in.
export function getAccountId(invokedFunctionArn: string): string {
  const arnParts = invokedFunctionArn.split(":");
  const accountId = arnParts[4];
  if (!accountId) {
    throw new Error(`Cannot parse account ID from invokedFunctionArn: ${invokedFunctionArn}`);
  }
  return accountId;
}

// ---------------------------------------------------------------------------
// Per-app DSQL client factory
// ---------------------------------------------------------------------------

// DSQL refuses a connection whose IAM→PG role mapping isn't yet authorized with
// SQLSTATE 28000 (invalid_authorization_specification), which the pg driver
// surfaces as `error: unable to accept connection, access denied`; 28P01
// (invalid_password) is the adjacent shape. Detect both by code, falling back
// to the message when the driver doesn't attach a code to the connect error.
function isConnectAuthDenied(err: unknown): boolean {
  const e = err as { code?: string; message?: string };
  if (e?.code === "28000" || e?.code === "28P01") return true;
  return (e?.message ?? "").toLowerCase().includes("unable to accept connection");
}

export class AppDsqlClientFactory implements DatabaseClientFactory {
  constructor(
    private readonly appId: string,
    private readonly creds: CachedCreds,
    private readonly stackPrefix: string,
  ) {}

  async createClient(options: AuroraDsqlDatabaseAdapterOptions): Promise<DatabaseClient> {
    const { hostname, region } = options;
    const pgUser = `${this.stackPrefix}_app_${this.appId}`.toLowerCase().replace(/-/g, "_");
    const creds = this.creds;

    const connectOnce = async (): Promise<pg.Client> => {
      const signer = new DsqlSigner({
        hostname,
        region,
        credentials: {
          accessKeyId: creds.accessKeyId,
          secretAccessKey: creds.secretAccessKey,
          sessionToken: creds.sessionToken,
        },
      });
      const token = await signer.getDbConnectAuthToken();
      const client = new pg.Client({
        host: hostname,
        port: 5432,
        database: options.database ?? "postgres",
        user: pgUser,
        password: token,
        ssl: { rejectUnauthorized: true },
      });
      // Without an 'error' listener, an async socket failure (DSQL token
      // expiry, idle timeout, network blip) emits 'error' on the Client with
      // no handler → Node throws uncaughtException → the Lambda worker dies
      // mid-invocation and API Gateway returns its default 500. Attach a
      // no-op-with-log listener so socket errors stay async failures we can
      // surface in CloudWatch instead of process-killers.
      client.on("error", (err) => {
        console.warn("[cds] pg client async error:", (err as Error).message);
      });
      try {
        await client.connect();
      } catch (err) {
        // connect() rejected — the client owns a half-open socket; close it so a
        // failed attempt doesn't leak an fd or a dangling 'error' emitter before
        // the retry mints a fresh client.
        await client.end().catch(() => {});
        throw err;
      }
      return client;
    };

    // Connect-time authorization can transiently fail right after an app is
    // installed: DSQL maps the app's IAM role to its PG role via `AWS IAM GRANT`
    // (admin-installer/src/dsql-ddl.ts), and that mapping takes time to
    // propagate into DSQL's connection authorizer. Until it does, connect()
    // rejects with SQLSTATE 28000 ("unable to accept connection, access
    // denied"). This is distinct from the query-time 28000 retry below, which
    // reconnects an already-authorized role whose DbConnect token has expired —
    // here the *first* connection is refused. Retry with bounded backoff so a
    // just-installed app becomes usable without a hard 500. The budget stays
    // well under the API Gateway ~30s integration timeout; propagation longer
    // than that is a gate-at-install concern, not something to absorb per
    // request.
    //
    // A connect refused for the session's token itself gets one renewal of
    // the session first, with no wait: the cached session may belong to a
    // role that a reinstall deleted and created again (STA-305). A refusal
    // after the renewal takes the bounded retry with the new session, which
    // covers a recreated role whose mapping DSQL has not yet propagated. A
    // renewal that STS denies, because the recreated role's trust policy has
    // not yet propagated, takes the same bounded retry and renews again.
    const createPgClient = async (): Promise<pg.Client> => {
      const maxAttempts = 6;
      const maxDelayMs = 4000;
      let delay = 500;
      let renewed = false;
      let refusedToken: string | undefined;
      const start = Date.now();
      const wait = async () => {
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, maxDelayMs);
      };
      for (let attempt = 1; ; attempt++) {
        if (refusedToken !== undefined) {
          try {
            await renewAppCreds(creds, refusedToken);
            refusedToken = undefined;
          } catch (err) {
            if (attempt >= maxAttempts || !isAssumeRoleDenied(err)) throw err;
            const elapsed = ((Date.now() - start) / 1000).toFixed(1);
            console.warn(
              `[cds] dsql connect for ${this.appId}: attempt ${attempt} could not assume the ` +
                `app's role (${(err as Error).message}) at ${elapsed}s, retrying in ${(delay / 1000).toFixed(1)}s`,
            );
            await wait();
            continue;
          }
        }
        const sessionToken = creds.sessionToken;
        try {
          const client = await connectOnce();
          if (attempt > 1) {
            const elapsed = ((Date.now() - start) / 1000).toFixed(1);
            console.log(
              `[cds] dsql connect for ${this.appId}: succeeded on attempt ${attempt} after ${elapsed}s`,
            );
          }
          return client;
        } catch (err) {
          if (!renewed && attempt < maxAttempts && isRefusedSessionToken(err)) {
            renewed = true;
            refusedToken = sessionToken;
            console.warn(
              `[cds] dsql connect for ${this.appId}: attempt ${attempt} refused the ` +
                `session's token (${(err as Error).message}), assuming the app's role again`,
            );
            continue;
          }
          if (attempt >= maxAttempts || !isConnectAuthDenied(err)) throw err;
          const elapsed = ((Date.now() - start) / 1000).toFixed(1);
          console.warn(
            `[cds] dsql connect for ${this.appId}: attempt ${attempt} refused ` +
              `(${(err as Error).message}) at ${elapsed}s, retrying in ${(delay / 1000).toFixed(1)}s`,
          );
          await wait();
        }
      }
    };

    let inner = await createPgClient();

    return {
      async query(text, values) {
        try {
          const result = await inner.query(text, values);
          return { rows: result.rows };
        } catch (err: unknown) {
          const code = (err as { code?: string })?.code;
          if (code === "28000" || code === "28P01") {
            await inner.end().catch(() => {});
            inner = await createPgClient();
            const result = await inner.query(text, values);
            return { rows: result.rows };
          }
          throw err;
        }
      },
      async end() {
        await inner.end();
      },
    };
  }
}
