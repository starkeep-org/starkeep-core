/**
 * A worker entry that gives up on an exchange after half a second, in place
 * of the published worker's minute, so a test can hold the cloud's answer
 * past it.
 */
import { serveOfflineCopy } from "../../src/browser/serve.js";

serveOfflineCopy({ exchangeTimeoutMs: 500 });
