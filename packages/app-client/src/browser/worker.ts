/**
 * The dedicated worker that holds the browser node (STA-95), published as
 * `@starkeep/app-client/browser/worker`. The leader tab starts it; see
 * `serve.ts` for what it answers and `client.ts` for the tabs.
 */
import { serveOfflineCopy } from "./serve.js";

export type { SyncOutcome, WorkerCommand, WorkerEvent } from "./serve.js";
export { DRIVE_CHANNEL } from "./node.js";

serveOfflineCopy();
