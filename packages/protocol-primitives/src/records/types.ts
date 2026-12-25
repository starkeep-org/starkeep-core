import type { StarkeepId } from "../identifiers/types.js";
import type { HLCTimestamp } from "../hlc/types.js";
import type { StandInRole } from "../stand-ins/rules.js";

export interface BaseRecord {
  readonly id: StarkeepId;
  /**
   * The record's canonical Starkeep type — a `<category>/<format>` id (e.g.
   * "image/jpeg", "document/markdown"); `other/other` for unmapped /
   * extension-less files. This is the identification key, declared by the
   * writing app. Its category prefix (`typeCategory(type)`) determines the
   * metadata table and storage prefix.
   */
  readonly type: string;
  readonly createdAt: HLCTimestamp;
  updatedAt: HLCTimestamp;
  deletedAt: HLCTimestamp | null;
  /**
   * When a member last added or restored the record. Sync compares it with
   * `deletedAt`: a deletion stands against every change except a later
   * addition or restore. An automatic write leaves it alone.
   *
   * Absent on a row that older code wrote last, in a store and in a sync message.
   * Such a row counts as added at its last change. New code sets it with every
   * addition, restore and automatic write.
   */
  liveSince?: HLCTimestamp;
  version: number;
}

/**
 * A row in the common records table. Every DataRecord is backed by a file in
 * object storage (`objectStorageKey` + `contentHash`); metadata derived from
 * the file lives in the per-category `record_<category>_metadata` table
 * (category = `typeCategory(type)`; `other` records have no metadata table).
 *
 * App-level / user-authored fields that cannot be deterministically derived
 * from the file (titles, captions, edit provenance, etc.) live in app-private
 * storage, not on this row.
 */
export interface DataRecord extends BaseRecord {
  readonly kind: "data";
  contentHash: string;
  objectStorageKey: string;
  /**
   * Advisory MIME type, recorded only when a write path actually supplies one
   * (e.g. an over-the-network upload). `null` when unknown — notably the local
   * watcher, which has only a filename. Never authoritative for identity; the
   * serving edge falls back to `application/octet-stream` when this is null.
   */
  mimeType: string | null;
  sizeBytes: number;
  originalFilename: string | null;
  /**
   * The source file's own birth time, as the source reported it when Starkeep
   * captured these bytes, in ISO 8601. Not `createdAt`, which is when Starkeep
   * made the record. Only the folder watcher fills it today. Null when the
   * source reported nothing, which includes filesystems with no birth time.
   *
   * A fact the source reported, not one derived from the bytes: two nodes that
   * capture the same bytes mint the same record and may report different
   * dates, and the last writer wins. See the top comment in `labels.ts`.
   */
  originalCreatedAt: string | null;
  /**
   * The source file's modification time when Starkeep captured these bytes,
   * in ISO 8601. Never changes for a record: new content mints a new record,
   * and a touch that leaves the content unchanged writes no record. Only the
   * folder watcher fills it today; null otherwise.
   */
  originalUpdatedAt: string | null;
  /**
   * App identity that produced this record. Set by the data-server at write
   * time from the authenticated subject. Required on every write.
   */
  originAppId: string;
  /**
   * Optional parent record id linking this record to another common record
   * (e.g. a thumbnail's parent is its original). The parent may be of any
   * type; cross-type parent links are permitted.
   */
  parentId: StarkeepId | null;
  /**
   * `canonical` or `smaller` when this record is a stand-in for its parent — a
   * lower-fidelity file that can replace the original for the person. Null on
   * every other record, including derived records such as poster frames, which
   * have a parent but cannot replace it. See `stand-ins/rules.ts`.
   */
  standInRole: StandInRole | null;
  /**
   * Reported fidelity on the category's axis — the long edge in pixels for
   * images, the bitrate in kbps for video. See `FidelityAxis`.
   *
   * Two readings, told apart by {@link standInRole}. On a stand-in it is the
   * stand-in's own fidelity, reported by the app that wrote it. On an original
   * it is the original's fidelity, reported by the app that wrote the original
   * or, failing that, by the first app to write a stand-in — and written by the
   * platform, so no app edits another app's record. Null when nobody has said.
   */
  fidelity: number | null;
  /**
   * The canonical threshold the platform judged this original by, stamped in
   * the same write that records the original's fidelity and never written
   * again. Every stand-in rule reads it and nothing else, so a later change of
   * the library's setting reaches originals stamped after it and no others.
   * Null on stand-ins, on every other record, and on an original recorded by a
   * node that did not know the library's value — such an original takes no
   * stand-in until the cloud stamps it. See `thresholdOf` in
   * `stand-ins/rules.ts`.
   */
  canonicalThreshold: number | null;
  /**
   * Whether this original stands in for itself because no canonical encode
   * could make a smaller file. Set by the platform when it refuses such a
   * canonical stand-in, and never cleared: the threshold the encode was judged
   * against never moves. False on every other record.
   */
  selfCanonical: boolean;
}

/**
 * One row in a per-category metadata table (`common_data_record_<category>_metadata`
 * / `common_data.record_<category>_metadata`). Columns are declared by the
 * category's entry in `CATEGORIES`. Every column other than `recordId` must be
 * deterministically derivable from the record's file bytes.
 */
export interface MetadataRow {
  recordId: StarkeepId;
  [column: string]: unknown;
}

export type AnyRecord = DataRecord;
