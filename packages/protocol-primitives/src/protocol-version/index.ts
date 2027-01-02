/**
 * The version of the contract between the platform and an app: the data
 * routes, the file types, the manifest fields, and what
 * `@starkeep/app-client` expects of a data server.
 *
 * The version follows semver with two kinds of bump:
 *
 * - **Minor** for an addition an app can depend on: a file type, a route, a
 *   manifest field, a response field.
 * - **Major** for a change that breaks an app written against an earlier
 *   version.
 *
 * Bump the constant in the change that adds or breaks the contract. An app
 * declares the lowest version it needs in its manifest's
 * `protocolMinVersion`, and both installers refuse an app whose requirement
 * this platform does not meet. Both data servers report the constant on
 * `GET /health` as `protocolVersion`.
 */
export const PROTOCOL_VERSION = "1.12.0";

/** A protocol version as `[major, minor, patch]`, or null when malformed. */
export function parseProtocolVersion(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/**
 * Whether a platform at protocol version `platform` serves an app that needs
 * `required`: the major versions match, and the platform is at least as new.
 * A malformed version on either side never satisfies.
 */
export function protocolSatisfies(required: string, platform: string): boolean {
  const need = parseProtocolVersion(required);
  const have = parseProtocolVersion(platform);
  if (!need || !have) return false;
  if (need[0] !== have[0]) return false;
  if (have[1] !== need[1]) return have[1] > need[1];
  return have[2] >= need[2];
}

/**
 * The sync protocol version: a whole number that every device and the cloud
 * must share before they exchange records and files (STA-295). It differs
 * from {@link PROTOCOL_VERSION}, which apps depend on: apps never send it,
 * only the platform's sync clients do. A migration that changes what crosses
 * the wire, such as stored object keys, raises it. The cloud refuses a
 * request whose version differs with HTTP 426, and a device stops syncing
 * when the cloud's `/health` reports another version.
 *
 * - 1: the first release with sync versions, and every build before it.
 * - 2: the keys of common data start with `common-data/`.
 */
export const SYNC_PROTOCOL_VERSION = 2;

/** The request header that carries a device's sync version. */
export const SYNC_VERSION_HEADER = "Starkeep-Sync-Version";

/**
 * A peer's sync version from a header or a `/health` field. A missing or
 * malformed value counts as version 1, the version of the first release with
 * sync versions, which changed nothing on the wire: that release then refuses
 * no peer from before it (owner's answer to F44).
 */
export function readSyncVersion(value: string | number | null | undefined): number {
  const n = typeof value === "number" ? value : value ? Number(value) : NaN;
  return Number.isInteger(n) && n >= 1 ? n : 1;
}

/**
 * Whether a request under `/apps/<app>` comes from a sync client, so that the
 * cloud compares its version. A sync client sends no plain `GET /files/<key>`
 * and no `GET /sync/exchange`; those go on to the signature check, which
 * refuses a stranger. An app uploads through `POST /files/presign` too and
 * names no version, because the cloud builds the key for it, so that route
 * counts only with the version header. A device from before the header that
 * calls it names an old key, which the route refuses.
 */
export function isSyncClientRequest(
  method: string,
  subPath: string,
  versionHeader: string | undefined,
): boolean {
  if (subPath === "/sync/exchange") return method === "POST";
  if (!subPath.startsWith("/files/")) return false;
  if (method === "GET") return /\/(presign|stat)$/.test(subPath);
  return subPath !== "/files/presign" || versionHeader !== undefined;
}

/**
 * The cloud's refusal of a device whose sync version differs from its own,
 * naming the side that must update (SYNC-082).
 */
export function syncVersionMismatchMessage(device: number, cloud: number): string {
  const update = device < cloud ? "Update this device." : "Update the cloud.";
  return `This device uses sync version ${device}, and the cloud uses ${cloud}. ${update}`;
}

/** The body of the cloud's 426 answer to a device on another sync version (SYNC-082). */
export interface SyncVersionRefusal {
  error: "sync-version";
  /** The cloud's sync version, also sent in the `Starkeep-Sync-Version` response header. */
  syncProtocolVersion: number;
  message: string;
}

export function syncVersionRefusal(device: number, cloud: number): SyncVersionRefusal {
  return {
    error: "sync-version",
    syncProtocolVersion: cloud,
    message: syncVersionMismatchMessage(device, cloud),
  };
}

/** The body of a data server's 503 while its operator's update holds it upgrading (CLOUD-SETUP-214). */
export const UPGRADING_BODY = { error: "upgrading" } as const;

/** Seconds a client waits before it asks an upgrading data server again. */
export const UPGRADING_RETRY_AFTER_SECONDS = 30;
