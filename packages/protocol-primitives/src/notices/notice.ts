/**
 * The change notice body (STA-353, requirement R1).
 *
 * A notice says only "this channel changed, ask for it now". Its body holds
 * four fields and nothing else: no rows, keys, file names, types or labels.
 *
 * - `v`: the body's format version, {@link NOTICE_VERSION} today.
 * - `kind`: `rows` for records, `bytes` for file bytes that became present.
 * - `hlc`: the cloud's change mark after the commit, or null.
 * - `origin`: the node id of the device whose exchange made the change, or null.
 *
 * A device treats every message on a subscribed topic as "ask now", whatever
 * the body holds (R3), so {@link parseChangeNotice} never throws: a body it
 * cannot read comes back with every field null.
 */

import { utf8Decode, utf8Encode } from "../encoding/bytes.js";

/** The notice body's format version. */
export const NOTICE_VERSION = 1;

/** What changed: records, or file bytes that became present. */
export type ChangeNoticeKind = "rows" | "bytes";

/** A change notice as the cloud sends it. */
export interface ChangeNotice {
  v: typeof NOTICE_VERSION;
  kind: ChangeNoticeKind;
  hlc: string | null;
  origin: string | null;
}

/** A change notice as a device reads it: any field may be unreadable. */
export interface ReceivedChangeNotice {
  v: number | null;
  kind: ChangeNoticeKind | null;
  hlc: string | null;
  origin: string | null;
}

/** Builds a notice with exactly the four fields of R1. */
export function buildChangeNotice(
  kind: ChangeNoticeKind,
  hlc: string | null,
  origin: string | null,
): ChangeNotice {
  return { v: NOTICE_VERSION, kind, hlc, origin };
}

/** The bytes the cloud publishes for a notice. */
export function encodeChangeNotice(notice: ChangeNotice): Uint8Array {
  const { v, kind, hlc, origin } = notice;
  return utf8Encode(JSON.stringify({ v, kind, hlc, origin }));
}

/**
 * Reads a received body. Unknown fields are ignored, and an unreadable field
 * or body yields null in its place, never an error.
 */
export function parseChangeNotice(body: Uint8Array | string): ReceivedChangeNotice {
  const empty: ReceivedChangeNotice = { v: null, kind: null, hlc: null, origin: null };
  let value: unknown;
  try {
    value = JSON.parse(typeof body === "string" ? body : utf8Decode(body));
  } catch {
    return empty;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return empty;
  const raw = value as Record<string, unknown>;
  return {
    v: typeof raw.v === "number" && Number.isFinite(raw.v) ? raw.v : null,
    kind: raw.kind === "rows" || raw.kind === "bytes" ? raw.kind : null,
    hlc: typeof raw.hlc === "string" ? raw.hlc : null,
    origin: typeof raw.origin === "string" ? raw.origin : null,
  };
}
