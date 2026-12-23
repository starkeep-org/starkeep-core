/**
 * Browser keys (STA-95): the keys an offline-ready app's browser copy signs
 * its exchanges with, and the checks on one.
 *
 * The browser makes a non-extractable ECDSA P-256 key and keeps the private
 * half in its own storage. The app's server registers the public half for the
 * signed-in member at `POST /apps/<appId>/browser/keys`, under the app's
 * signature and the member's token, so the key binds to one member and one
 * app. A browser cannot attest its key as a phone does, so the binding rests
 * on the session that registered it.
 *
 * Every exchange then needs the member's live session cookie as well as the
 * key's signature, so a signed-out member's key stops at once. A key that no
 * exchange used for {@link BROWSER_KEY_IDLE_LIFETIME_MS} stops working, and
 * the app's client registers a new one. "Disable", "Sign out all devices" and
 * removal from `starkeep-users` delete the member's keys from admin-web and
 * the CLI (`@starkeep/operator`'s `browser-keys.ts`), and an app's uninstall
 * deletes the app's keys.
 *
 * The rows live in `platform.browser_keys`, outside the owner-scope compiler,
 * because the broker finds a key by the id a request names before the row
 * names a user. Every read here therefore returns the row, and the caller
 * compares its user and app with the request's.
 */
import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import {
  BROWSER_KEY_IDLE_LIFETIME_MS,
  mobileSignedMessage,
  CLOUD_TABLES,
} from "@starkeep/protocol-primitives";
import { postgresCompiler, type DatabaseClient } from "@starkeep/storage-aurora-dsql";
import type { RequestScope } from "./request-scope.js";

const TABLE = "platform.browser_keys";

/** Bound on how often an exchange rewrites a key's `last_used_at_ms`. */
export const BROWSER_KEY_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

/** The largest public key a registration may carry, base64. A P-256 SPKI is 124 characters. */
const MAX_PUBLIC_KEY_CHARS = 1024;

const KEY_ID_PATTERN = /^[0-9a-f]{64}$/;

/** One registered browser key. */
export interface BrowserKeyRecord {
  readonly keyId: string;
  readonly userId: string;
  readonly appId: string;
  /** SubjectPublicKeyInfo, DER, base64. */
  readonly publicKey: string;
  readonly createdAtMs: number;
  readonly lastUsedAtMs: number;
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

function recordOf(raw: Record<string, unknown>): BrowserKeyRecord {
  return {
    keyId: String(raw.key_id),
    userId: String(raw.user_id),
    appId: String(raw.app_id),
    publicKey: String(raw.public_key),
    // `bigint` comes back from `pg` as a string.
    createdAtMs: Number(raw.created_at_ms),
    lastUsedAtMs: Number(raw.last_used_at_ms),
  };
}

/** Whether a key still admits an exchange at `nowMs`. */
export function isBrowserKeyLive(record: BrowserKeyRecord, nowMs: number): boolean {
  return nowMs - record.lastUsedAtMs < BROWSER_KEY_IDLE_LIFETIME_MS;
}

/**
 * The key a registration names, normalized, or the reason it is refused. The
 * key must be an EC P-256 SubjectPublicKeyInfo, DER, base64: the form
 * WebCrypto's `exportKey("spki", ...)` produces.
 */
export function parseBrowserPublicKey(
  value: unknown,
): { ok: true; keyId: string; publicKey: string } | { ok: false; message: string } {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_PUBLIC_KEY_CHARS) {
    return { ok: false, message: "publicKey must be a base64 SubjectPublicKeyInfo" };
  }
  let key: KeyObject;
  try {
    key = createPublicKey({ key: Buffer.from(value, "base64"), format: "der", type: "spki" });
  } catch {
    return { ok: false, message: "publicKey must be a base64 SubjectPublicKeyInfo" };
  }
  if (key.asymmetricKeyType !== "ec" || key.asymmetricKeyDetails?.namedCurve !== "prime256v1") {
    return { ok: false, message: "publicKey must be an ECDSA P-256 key" };
  }
  // Re-exported, so one key has one id however its encoder spelled it.
  const spki = key.export({ type: "spki", format: "der" });
  return {
    ok: true,
    keyId: createHash("sha256").update(spki).digest("hex"),
    publicKey: spki.toString("base64"),
  };
}

/**
 * Whether the app's installed manifest asks for an offline copy
 * (`infraRequirements.offline.replica`, ACCESS-258). The installer stores the
 * validated manifest in `platform.app_registry`, which every role may read, so
 * the flag is the one the cloud operator approved, never the one a page
 * bundles. A missing row or an unreadable manifest counts as no.
 */
export async function keepsOfflineCopy(client: DatabaseClient, appId: string): Promise<boolean> {
  const compiled = compiler
    .selectFrom(CLOUD_TABLES.appRegistry)
    .select("manifest")
    .where("app_id", "=", appId)
    .compile();
  const result = await client.query(compiled.sql, [...compiled.parameters]);
  const manifest = (result.rows[0] as { manifest?: unknown } | undefined)?.manifest;
  if (typeof manifest !== "string") return false;
  try {
    const parsed = JSON.parse(manifest) as {
      infraRequirements?: { offline?: { replica?: unknown } };
    } | null;
    return parsed?.infraRequirements?.offline?.replica === true;
  } catch {
    return false;
  }
}

export type BrowserKeyRegistration =
  | { readonly ok: true; readonly keyId: string }
  | { readonly ok: false; readonly status: number; readonly message: string };

/**
 * Register a browser key for the person and the app of `scope`, from the
 * request body `{ publicKey }`. Registering the same key again for the same member and app
 * succeeds and renews the key's idle clock; a key held by another member or
 * app is refused. The member's expired keys for the app are deleted on the
 * way, so the rows of browsers that cleared their storage do not pile up.
 */
export async function registerBrowserKey(
  client: DatabaseClient,
  scope: RequestScope,
  args: { body: unknown; nowMs: number },
): Promise<BrowserKeyRegistration> {
  const { appId, personId: userId } = scope;
  const parsed = parseBrowserPublicKey((args.body as { publicKey?: unknown } | null)?.publicKey);
  if (!parsed.ok) return { ok: false, status: 400, message: parsed.message };

  await run(
    client,
    compiler
      .deleteFrom(TABLE)
      .where("user_id", "=", userId)
      .where("app_id", "=", appId)
      .where("last_used_at_ms", "<=", args.nowMs - BROWSER_KEY_IDLE_LIFETIME_MS)
      .compile(),
  );
  await run(
    client,
    compiler
      .insertInto(TABLE)
      .values({
        key_id: parsed.keyId,
        user_id: userId,
        app_id: appId,
        public_key: parsed.publicKey,
        created_at_ms: args.nowMs,
        last_used_at_ms: args.nowMs,
      })
      .onConflict((oc) => oc.column("key_id").doNothing())
      .compile(),
  );
  const existing = await findBrowserKey(client, parsed.keyId);
  if (!existing || existing.userId !== userId || existing.appId !== appId) {
    return { ok: false, status: 409, message: "This key is registered to someone else" };
  }
  if (existing.lastUsedAtMs < args.nowMs) {
    await run(
      client,
      compiler
        .updateTable(TABLE)
        .set({ last_used_at_ms: args.nowMs })
        .where("key_id", "=", parsed.keyId)
        .compile(),
    );
  }
  console.log(
    JSON.stringify({
      event: "browser-key-registered",
      keyId: parsed.keyId,
      appId,
      userId,
    }),
  );
  return { ok: true, keyId: parsed.keyId };
}

async function findBrowserKey(
  client: DatabaseClient,
  keyId: string,
): Promise<BrowserKeyRecord | null> {
  const rows = await run(
    client,
    compiler.selectFrom(TABLE).selectAll().where("key_id", "=", keyId).compile(),
  );
  return rows[0] ? recordOf(rows[0]) : null;
}

/**
 * A live key by id, or null. An expired key is deleted here, so the next
 * registration starts clean. The caller compares the key's user and app with
 * the request's.
 */
export async function loadBrowserKey(
  client: DatabaseClient,
  keyId: string,
  nowMs: number,
): Promise<BrowserKeyRecord | null> {
  if (!KEY_ID_PATTERN.test(keyId)) return null;
  const record = await findBrowserKey(client, keyId);
  if (!record) return null;
  if (!isBrowserKeyLive(record, nowMs)) {
    await run(client, compiler.deleteFrom(TABLE).where("key_id", "=", keyId).compile());
    return null;
  }
  return record;
}

/** Renew a key's idle clock after an admitted exchange, at most once an hour. */
export async function touchBrowserKey(
  client: DatabaseClient,
  record: BrowserKeyRecord,
  nowMs: number,
): Promise<void> {
  if (nowMs - record.lastUsedAtMs < BROWSER_KEY_TOUCH_INTERVAL_MS) return;
  await run(
    client,
    compiler
      .updateTable(TABLE)
      .set({ last_used_at_ms: nowMs })
      .where("key_id", "=", record.keyId)
      .compile(),
  );
}

/**
 * Whether `signature` is the key's signature over the request, for `channel`.
 * The message is the mobile branch's; the encoding is IEEE P1363 (`r || s`,
 * 64 bytes), which is what WebCrypto's `sign` produces, not DER.
 */
export function verifyBrowserSignature(
  record: Pick<BrowserKeyRecord, "publicKey">,
  args: {
    channel: string;
    method: string;
    subPath: string;
    timestampMs: number;
    body: Buffer;
    signature: string;
  },
): boolean {
  try {
    const message = mobileSignedMessage(
      args.channel,
      args.method,
      args.subPath,
      args.timestampMs,
      args.body,
    );
    const key = createPublicKey({
      key: Buffer.from(record.publicKey, "base64"),
      format: "der",
      type: "spki",
    });
    return verify(
      "sha256",
      message,
      { key, dsaEncoding: "ieee-p1363" },
      Buffer.from(args.signature, "base64"),
    );
  } catch {
    return false;
  }
}
