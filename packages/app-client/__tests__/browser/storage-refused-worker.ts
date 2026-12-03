/**
 * A worker entry in a browser that refuses the origin-private file system, as
 * Firefox's private windows refuse `navigator.storage.getDirectory()` with a
 * security error. The worker's own pool code runs unchanged and meets the
 * refusal.
 */
import { serveOfflineCopy } from "../../src/browser/serve.js";

StorageManager.prototype.getDirectory = () =>
  Promise.reject(new DOMException("The browser refused the file system.", "SecurityError"));

serveOfflineCopy();
