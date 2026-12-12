import { SYNC_PROTOCOL_VERSION, SYNC_VERSION_HEADER } from "@starkeep/protocol-primitives";

/** The version header a sync client of this build sends, so the cloud's version gate lets it on. */
export const SYNC_HEADERS: Record<string, string> = {
  [SYNC_VERSION_HEADER]: String(SYNC_PROTOCOL_VERSION),
};
