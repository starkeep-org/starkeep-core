/**
 * The slow-cloud worker in an engine that rejects a fetch its signal ended
 * with an error of its own, not the signal's `TimeoutError`. WebKit's round
 * answered `failed` for the held exchange in CI, so its rejection is not the
 * `TimeoutError` that Chromium and Firefox give.
 */
import { serveOfflineCopy } from "../../src/browser/serve.js";

const native = globalThis.fetch.bind(globalThis);
globalThis.fetch = async (input, init) => {
  try {
    return await native(input, init);
  } catch (err) {
    if (init?.signal?.aborted) throw new DOMException("Fetch is aborted", "AbortError");
    throw err;
  }
};

serveOfflineCopy({ exchangeTimeoutMs: 500 });
