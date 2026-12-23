/**
 * Pure, framework-free helpers that back Drive's in-browser file clickthrough.
 *
 * This module is deliberately free of `node:*` imports so it can be shared by
 * both the client listing page (which decides whether a row is a link and where
 * it points) and the server route (which decides what Content-Type to serve the
 * bytes under). Keeping the contract in one place stops the two sides from
 * drifting.
 */

/**
 * A few canonical Starkeep type ids whose IANA media type differs from the id
 * itself (the id is Starkeep's own namespace, deliberately *not* IANA MIME).
 * Everything not listed is handled by category in {@link httpContentType}.
 */
const TYPE_CONTENT_TYPE: Record<string, string> = {
  "image/svg": "image/svg+xml",
  "image/ico": "image/x-icon",
  "document/pdf": "application/pdf",
  "document/html": "text/html; charset=utf-8",
  "document/markdown": "text/markdown; charset=utf-8",
  // The example app's invented type holds plain UTF-8 text.
  "example/plaintext": "text/plain; charset=utf-8",
};

/**
 * Pick the HTTP `Content-Type` to serve a record's bytes under, so the browser
 * renders the file as its native kind instead of downloading an opaque blob.
 *
 * We derive this from the record's authoritative `type` (the canonical
 * `<category>/<format>` id), NOT from `mime_type`: mime_type is advisory and is
 * frequently absent — e.g. a file the filesystem watcher ingested directly,
 * with no app to declare it. The advisory mime is only a last-resort hint when
 * the authoritative type pins nothing web-renderable.
 */
export function httpContentType(type: string | undefined, advisoryMime: string | null): string {
  if (type) {
    const explicit = TYPE_CONTENT_TYPE[type];
    if (explicit) return explicit;
    const category = type.split("/")[0];
    // image/jpeg, image/png, video/mp4, audio/wav, … mostly coincide with their
    // IANA media types; serve the id and let the browser render what it can.
    if (category === "image" || category === "video" || category === "audio") {
      return type;
    }
    // Source and plain-text formats render inline as UTF-8 text.
    if (category === "text" || category === "code") {
      return "text/plain; charset=utf-8";
    }
  }
  return advisoryMime && advisoryMime !== "application/octet-stream"
    ? advisoryMime
    : "application/octet-stream";
}

/** The media types of a web page or a drawing, whose bytes can carry script. */
const DOWNLOADED_CONTENT_TYPES = new Set(["text/html", "application/xhtml+xml", "image/svg+xml"]);

/**
 * Whether Drive makes the browser save a file of this content type instead of
 * opening it: a web page or a drawing, which would show without its script
 * under the sandbox and often look broken (DRIVE-036, F181's recommendation).
 */
export function savesAsDownload(contentType: string): boolean {
  return DOWNLOADED_CONTENT_TYPES.has(contentType.split(";")[0]!.trim().toLowerCase());
}

/** Where a file lives, as `sync-status.ts` decides it for each row. */
export type SyncStatus =
  | "local-only"
  | "not-in-cloud-yet"
  | "synced"
  | "modified-locally"
  | "cloud-only"
  | "unknown";

/** The minimal slice of a Drive row the link helpers need. */
export interface LinkableRecord {
  id: string;
  type?: string | null;
  object_storage_key?: string | null;
  original_filename?: string | null;
  /** Whether this computer knows the record. */
  known_here: boolean;
  sync_status: SyncStatus;
}

/**
 * Whether Drive can stream a record's bytes back to the browser. True only when
 * this computer knows the record, so its data server can find the bytes here or
 * fetch them. A file that no device has uploaded yet is in neither place, and a
 * record with no `object_storage_key` has nothing to link.
 */
export function isLinkable(r: LinkableRecord): boolean {
  return r.known_here && r.sync_status !== "not-in-cloud-yet" && !!r.object_storage_key;
}

/**
 * The in-app URL that streams a record's bytes inline, or `null` when the
 * record isn't locally available (see {@link isLinkable}). The route reads
 * the record's type from the data server, never from the link (DRIVE-440).
 * The `name` param carries the record's filename, so a file the browser
 * cannot show downloads under its own name rather than the URL's last
 * segment.
 */
export function fileLinkHref(r: LinkableRecord): string | null {
  if (!isLinkable(r)) return null;
  const path = `/api/records/${encodeURIComponent(r.id)}/file`;
  if (!r.original_filename) return path;
  return `${path}?${new URLSearchParams({ name: r.original_filename }).toString()}`;
}
