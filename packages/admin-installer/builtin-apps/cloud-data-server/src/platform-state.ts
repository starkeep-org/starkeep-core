/**
 * What the cloud data server checks before it serves a request: the
 * maintenance flag, the database's migrations, and the device's sync version
 * (STA-295, plan D9, D10, D13).
 *
 * - While the cloud operator's update holds the flag, every route except the
 *   two health routes answers 503 "upgrading" with `Retry-After: 30`
 *   (CLOUD-SETUP-214, R27).
 * - When the database lacks a migration this build needs, or holds one that
 *   changed stored data and that this build does not know, every route except
 *   the health routes answers 503, and the container logs the command once
 *   instead of a database error (MIGRATE-021).
 * - A sync exchange or file request on another sync version answers 426 with
 *   the side to update, before any read or write (SYNC-082, R20).
 *
 * The flag and the ledger come from one read, cached for 10 seconds per
 * container. A failed read serves the request as before the ledger, because
 * the database's own error then answers it.
 */
import {
  BASELINE_ID,
  CLOUD_STORE,
  aheadMessage,
  behindMessage,
  compareLedger,
} from "@starkeep/storage-adapter";
import {
  SYNC_PROTOCOL_VERSION,
  SYNC_VERSION_HEADER,
  UPGRADING_BODY,
  UPGRADING_RETRY_AFTER_SECONDS,
  readSyncVersion,
  syncVersionRefusal,
} from "@starkeep/protocol-primitives";
import {
  CLOUD_MIGRATION_CATALOG,
  type CloudCatalogEntry,
} from "../../../src/dsql-migrations/catalog";
import {
  readCloudLedger,
  readMaintenance,
  type CloudLedgerRow,
  type MaintenanceRow,
  type SqlRunner,
} from "../../../src/dsql-migrations/state";
import type { APIGatewayResponse } from "./handler-utils.js";

export interface PlatformState {
  maintenance: MaintenanceRow | null;
  /** The ledger's rows, or null for a database without a ledger. */
  ledger: CloudLedgerRow[] | null;
}

export async function readPlatformState(run: SqlRunner): Promise<PlatformState> {
  const ledger = await readCloudLedger(run);
  return { ledger, maintenance: ledger === null ? null : await readMaintenance(run) };
}

export interface PlatformStateCache {
  /**
   * The state from the last read, no older than the cache period. After a
   * failed read, the state the read before it returned, or null when none
   * succeeded yet.
   */
  get(): Promise<PlatformState | null>;
}

/**
 * The platform state, read at most once per cache period per container. A
 * failed read keeps the last state and waits out the period like a successful
 * one, so a database fault costs one failed read per period, not one per
 * request. A container that never read the state gives null, and its requests
 * are served without the checks that need the state.
 */
export function createPlatformStateCache(options: {
  read: () => Promise<PlatformState>;
  ttlMs?: number;
  now?: () => number;
}): PlatformStateCache {
  const ttl = options.ttlMs ?? 10_000;
  const now = options.now ?? Date.now;
  let cached: { at: number; state: PlatformState | null } | null = null;
  return {
    async get() {
      if (cached && now() - cached.at < ttl) return cached.state;
      const at = now();
      try {
        cached = { at, state: await options.read() };
      } catch (err) {
        console.warn("[platform-state] reading the maintenance flag and the ledger failed:", err);
        cached = { at, state: cached?.state ?? null };
      }
      return cached.state;
    },
  };
}

let cache: PlatformStateCache | null = null;
let readerForTests: (() => Promise<PlatformState>) | null = null;

/** The platform's state through this container's cache, read with `read` when the cache is stale. */
export function cachedPlatformState(
  read: () => Promise<PlatformState>,
): Promise<PlatformState | null> {
  if (readerForTests) return readerForTests().catch(() => null);
  cache ??= createPlatformStateCache({ read });
  return cache.get();
}

/** Test seam: answer every read from `read`, or go back to the database and a fresh cache. */
export function __setPlatformStateReaderForTests(
  read: (() => Promise<PlatformState>) | null,
): void {
  readerForTests = read;
  cache = null;
}

/** Whether a request is one of the two health checks, which every state serves. */
export function isHealthRoute(method: string, rawPath: string): boolean {
  return method === "GET" && (rawPath === "/health" || /^\/apps\/[^/]+\/health$/.test(rawPath));
}

/** The sync version fields both health routes report beside their own (SYNC-081). */
export function syncHealthFields(): { syncProtocolVersion: number } {
  return { syncProtocolVersion: SYNC_PROTOCOL_VERSION };
}

/**
 * The upgrades without which this build cannot serve. One that runs after the
 * deploy is not among them, so a cloud serves while it waits for one.
 */
const neededUpgrades = (catalog: readonly CloudCatalogEntry[]) =>
  catalog.filter((m) => !m.afterDeploy);

/**
 * The newest upgrade this build needs the database to hold, which the public
 * health check reports. The operator's update reads it to tell whether the
 * running code can serve before an upgrade that did not run
 * (CLOUD-SETUP-233): {@link platformRefusal} refuses members without it.
 */
export function databaseUpgradeField(): { databaseUpgrade: string } {
  return { databaseUpgrade: neededUpgrades(CLOUD_MIGRATION_CATALOG).at(-1)?.id ?? BASELINE_ID };
}

const loggedOnce = new Set<string>();

/** Test seam: forget which lines this container logged. */
export function __resetPlatformLogForTests(): void {
  loggedOnce.clear();
}

function logOnce(line: string): void {
  if (loggedOnce.has(line)) return;
  loggedOnce.add(line);
  console.error(`[platform-state] ${line}`);
}

/**
 * The answer that the platform's state gives instead of the route, or null
 * when the route may run.
 */
export function platformRefusal(
  state: PlatformState | null,
  catalog: readonly CloudCatalogEntry[] = CLOUD_MIGRATION_CATALOG,
): APIGatewayResponse | null {
  if (state === null) return null;
  if (state.maintenance) {
    return {
      statusCode: 503,
      headers: {
        "Content-Type": "application/json",
        "Retry-After": String(UPGRADING_RETRY_AFTER_SECONDS),
      },
      body: JSON.stringify(UPGRADING_BODY),
    };
  }
  const needed = neededUpgrades(catalog);
  const comparison = compareLedger(needed, state.ledger ?? []);
  let line: string | null = null;
  if (comparison.state === "behind") {
    const needs = needed.at(-1)?.id ?? BASELINE_ID;
    line = behindMessage(CLOUD_STORE, comparison.head, needs);
  } else if (comparison.state === "aheadBreaking" && comparison.unknownBreaking) {
    line = aheadMessage(CLOUD_STORE, comparison.unknownBreaking.id, "this build");
  }
  if (line === null) return null;
  logOnce(line);
  return {
    statusCode: 503,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ error: "The cloud is waiting for its operator's update." }),
  };
}

/**
 * The 426 for a sync request on another sync version, or null when the
 * versions match. A request without the header counts as version 1 (F44).
 * `isSyncClientRequest` says which requests the gate covers.
 */
export function syncVersionRefusalFor(
  headers: Record<string, string | undefined>,
  cloud: number = SYNC_PROTOCOL_VERSION,
): APIGatewayResponse | null {
  const device = readSyncVersion(headers[SYNC_VERSION_HEADER.toLowerCase()]);
  if (device === cloud) return null;
  return {
    statusCode: 426,
    headers: { "Content-Type": "application/json", [SYNC_VERSION_HEADER]: String(cloud) },
    body: JSON.stringify(syncVersionRefusal(device, cloud)),
  };
}
