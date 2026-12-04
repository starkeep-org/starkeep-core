/**
 * A worker entry that gives up on an exchange or a key registration after
 * half a second, in place of the published worker's minute and half minute,
 * so a test can hold the cloud's answer past it.
 */
import { serveOfflineCopy } from "../../src/browser/serve.js";

serveOfflineCopy({ exchangeTimeoutMs: 500, registerTimeoutMs: 500 });
