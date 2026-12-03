/**
 * `@starkeep/app-client/browser`: an app page's offline copy of its data
 * (STA-95). See `client.ts`.
 */
export {
  openOfflineData,
  type OfflineData,
  type OfflineStatus,
  type OpenOfflineDataOptions,
} from "./client.js";
export { answerFromReplica, type OfflineAnswer, type OfflineRequest } from "./handler.js";
export {
  createBrowserNode,
  type BrowserNode,
  type BrowserNodeOptions,
  type OfflineAccess,
} from "./node.js";
export type { SyncOutcome } from "./worker.js";
