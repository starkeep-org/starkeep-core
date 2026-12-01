/**
 * Sealed values for sign-in on an app's own address (STA-95).
 *
 * A sign-in to an app on its own address starts on the app's host and comes
 * back from the managed login page to the cloud's main host, because Cognito
 * accepts only the callback addresses registered on the cloud-apps client.
 * The main host holds no cookie of the sign-in, so everything the callback
 * needs rides in values the broker sealed: the `state` it hands to the managed
 * login page, the stored handoff, and the sign-out's return.
 *
 * A seal is AES-256-GCM under a key derived from the delegation signing key
 * through HKDF, so the deployment keeps one secret for this job too. Each
 * seal names its purpose as associated data, so a value sealed for one step
 * does not open at another. A sealed value carries its own expiry.
 *
 * Every failure to open returns null rather than throwing: on the sign-in
 * path a thrown error becomes an error page that reads as an outage.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import type { DelegationSigningKey } from "./delegation-tokens.js";

const IV_BYTES = 12;
const TAG_BYTES = 16;

const derived = new WeakMap<DelegationSigningKey, Buffer>();

/** The sealing key for sign-in values, derived once per signing key. */
export function signInSealKey(key: DelegationSigningKey): Buffer {
  let sealKey = derived.get(key);
  if (!sealKey) {
    const der = key.privateKey.export({ type: "pkcs8", format: "der" });
    sealKey = Buffer.from(hkdfSync("sha256", der, Buffer.alloc(0), "starkeep-sign-in-seal", 32));
    derived.set(key, sealKey);
  }
  return sealKey;
}

/** Seal `value` for `purpose`, to open until `expiresAtMs`. */
export function sealValue(
  key: Buffer,
  purpose: string,
  value: Record<string, unknown>,
  expiresAtMs: number,
): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(purpose));
  const body = Buffer.concat([
    cipher.update(JSON.stringify({ ...value, exp: expiresAtMs }), "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

/**
 * Open a value sealed for `purpose`, or null when it does not check out or
 * has expired at `nowMs`.
 */
export function openValue(
  key: Buffer,
  purpose: string,
  sealed: string,
  nowMs: number,
): Record<string, unknown> | null {
  try {
    const raw = Buffer.from(sealed, "base64url");
    if (raw.length <= IV_BYTES + TAG_BYTES) return null;
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(purpose));
    decipher.setAuthTag(raw.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    const text = Buffer.concat([
      decipher.update(raw.subarray(IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]).toString("utf8");
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.exp !== "number" || record.exp <= nowMs) return null;
    return record;
  } catch {
    return null;
  }
}
