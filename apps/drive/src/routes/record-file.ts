import { contentDisposition } from "@starkeep/app-client/content-disposition";
import { fileResponseSecurityHeaders } from "@starkeep/protocol-primitives";
import { getFileUrl, getRecord, DriveNotInstalledError } from "../lib/drive-client";
import { httpContentType, savesAsDownload } from "../lib/file-link";

/**
 * Resolve a record's bytes (signed as Drive, server-side) and stream them back
 * inline under a content-type derived from the record's canonical type, so the
 * Name link opens the file as its native kind. Only records with bytes on this
 * device resolve here (local-only / synced); anything else surfaces the LDS
 * error.
 *
 * The type comes from the record, read from the data server, and never from
 * the link: any website can link here with a type of its choosing (DRIVE-440).
 * The link's `name` only names a download, so a type the browser cannot render
 * downloads under the record's filename.
 *
 * Every answer carries the security headers of `fileResponseSecurityHeaders`,
 * so no file's script runs on Drive's address (DRIVE-441). A web page or a
 * drawing downloads instead of opening (DRIVE-036).
 */
export async function GET(req: Request, id: string) {
  const name = new URL(req.url).searchParams.get("name");
  try {
    const [{ url, mimeType }, record] = await Promise.all([getFileUrl(id), getRecord(id)]);
    const upstream = await fetch(url, { cache: "no-store" });
    if (!upstream.ok || !upstream.body) {
      const body = await upstream.text().catch(() => "");
      return new Response(body || `Upstream ${upstream.status}`, {
        status: 502,
      });
    }
    const contentType = httpContentType(record.type, record.mime_type ?? mimeType);
    const inline = !savesAsDownload(contentType);
    const headers = new Headers({
      "Content-Type": contentType,
      ...fileResponseSecurityHeaders(contentType),
      "Content-Disposition": name
        ? contentDisposition(name, { inline })
        : inline
          ? "inline"
          : "attachment",
      "Cache-Control": "private, no-store",
    });
    const len = upstream.headers.get("content-length");
    if (len) headers.set("Content-Length", len);
    return new Response(upstream.body, { headers });
  } catch (err) {
    const status = err instanceof DriveNotInstalledError ? 503 : 502;
    return new Response(err instanceof Error ? err.message : String(err), {
      status,
    });
  }
}
