/**
 * `@starkeep/app-client/browser`: an app page's offline copy of its data
 * (STA-95). See `client.ts`.
 *
 * The page entry exports the client alone. The copy itself, the node and the
 * request handler, runs in the worker (`@starkeep/app-client/browser/worker`),
 * so the page's bundle carries no sync engine, SQLite driver or Kysely.
 */
export {
  openOfflineData,
  type OfflineData,
  type OfflineStatus,
  type OpenOfflineDataOptions,
} from "./client.js";
export type { OfflineAnswer, OfflineRequest } from "./handler.js";
export type { OfflineManifest } from "./manifest.js";
export { registerShellWorker, type RegisterShellWorkerOptions } from "./shell.js";
export type { SyncOutcome } from "./worker.js";
