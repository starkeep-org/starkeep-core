/**
 * Whether a request the copy answers writes, so the page counts a waiting
 * change and runs a round. The page and the worker both ask, so this module
 * imports no other package.
 */
import type { OfflineRequest } from "./handler.js";

/** The one POST that reads: its body carries the caller's place. */
const POST_THAT_READS = "data/records/changes";

export function writes(req: Pick<OfflineRequest, "method" | "path">): boolean {
  const method = req.method.toUpperCase();
  return method !== "GET" && !(method === "POST" && req.path === POST_THAT_READS);
}
