/**
 * Cost Explorer answers that admin-web and the CLI on one computer share for
 * six hours, because AWS charges $0.01 for each request.
 *
 * The cache is one file, `~/.starkeep/cost-explorer-cache.json`, mode 0600,
 * keyed by AWS account and month. A request runs only under the lock
 * `cost-explorer`, and its holder reads the cache again inside the lock, so
 * one computer makes at most one request per month in any six hours. Only
 * answers are cached; a failed request leaves the cache as it was.
 */
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { starkeepDir } from "@starkeep/app-client";
import { CostExplorerError } from "./cost-explorer";
import { acquireLock } from "./locks";

export const COST_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const LOCK_SCOPE = "cost-explorer";
const DEFAULT_WAIT_MS = 30_000;
const DEFAULT_POLL_MS = 250;

/** One Cost Explorer answer and the time of its request. */
export interface CachedCosts {
  /** Cost by Cost Explorer's service name; null when it named no service. */
  raw: Record<string, number> | null;
  /** ISO time of the request. */
  askedAt: string;
}

interface CacheFile {
  entries: Record<string, CachedCosts>;
}

function cachePath(): string {
  return join(starkeepDir(), "cost-explorer-cache.json");
}

function keyOf(accountId: string, month: Date): string {
  return `${accountId}:${month.getFullYear()}-${String(month.getMonth() + 1).padStart(2, "0")}`;
}

function isFresh(entry: CachedCosts | undefined, now: Date): entry is CachedCosts {
  if (!entry || typeof entry.askedAt !== "string") return false;
  const age = now.getTime() - Date.parse(entry.askedAt);
  // An entry stamped in the future counts as expired.
  return age >= 0 && age < COST_CACHE_TTL_MS;
}

function readCache(): CacheFile {
  try {
    const parsed = JSON.parse(readFileSync(cachePath(), "utf8")) as Partial<CacheFile>;
    return parsed && typeof parsed.entries === "object" && parsed.entries !== null
      ? { entries: parsed.entries }
      : { entries: {} };
  } catch {
    return { entries: {} };
  }
}

function writeEntry(key: string, entry: CachedCosts, now: Date): void {
  const { entries } = readCache();
  const kept: Record<string, CachedCosts> = {};
  for (const [k, e] of Object.entries(entries)) if (isFresh(e, now)) kept[k] = e;
  kept[key] = entry;
  const path = cachePath();
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify({ entries: kept }), { mode: 0o600 });
  renameSync(temp, path);
}

/** The cached answer for the account's month while it is under six hours old. */
export function freshCachedCosts(
  accountId: string,
  month: Date,
  now: Date = new Date(),
): CachedCosts | null {
  const entry = readCache().entries[keyOf(accountId, month)];
  return isFresh(entry, now) ? entry : null;
}

export interface CachedCostExplorerOptions {
  accountId: string;
  month: Date;
  /** Makes the paid request. */
  ask: () => Promise<Record<string, number> | null>;
  now?: Date;
  waitMs?: number;
  pollMs?: number;
}

/**
 * The account's month from the cache, or from one request under the lock.
 * A caller that finds the lock held waits for the holder's answer, up to 30
 * seconds, and then fails with "Could not load cost data." rather than ask.
 */
export async function cachedCostExplorerCosts(
  options: CachedCostExplorerOptions,
): Promise<CachedCosts> {
  const { accountId, month, ask } = options;
  const now = options.now ?? new Date();
  const key = keyOf(accountId, month);
  const deadline = Date.now() + (options.waitMs ?? DEFAULT_WAIT_MS);
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;

  for (;;) {
    const cached = freshCachedCosts(accountId, month, now);
    if (cached) return cached;
    const lock = acquireLock(LOCK_SCOPE, "cost-explorer request");
    if (lock.ok) {
      try {
        // Another caller may have answered between the read and the lock.
        const inside = freshCachedCosts(accountId, month, now);
        if (inside) return inside;
        const entry: CachedCosts = { raw: await ask(), askedAt: now.toISOString() };
        writeEntry(key, entry, now);
        return entry;
      } finally {
        lock.release();
      }
    }
    if (Date.now() >= deadline) {
      throw new CostExplorerError("other", "Could not load cost data.");
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
