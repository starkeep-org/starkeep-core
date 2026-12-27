/**
 * The `Content-Disposition` header for a file a server sends back.
 *
 * One construction for every site that names a downloaded file. Drive's file
 * route and the cloud data server's public links both call it, so a name with
 * a quote, a slash or a non-ASCII character comes out the same everywhere.
 *
 * Dependency-free, so the cloud data server's Lambda bundle and any app server
 * can import it.
 */

/**
 * The header value that names the file `name`.
 *
 * `inline` asks the browser to show the file and `attachment` asks it to
 * download. Either way the browser saves the file under `name` when it saves
 * it. Without a name the browser falls back to the URL's last segment, which
 * is how Drive downloads came to be called `file`.
 *
 * The name loses control characters, quotes, backslashes and slashes, and an
 * empty name becomes `download`. `filename` holds an ASCII fallback, and
 * `filename*` holds the UTF-8 form (RFC 6266, RFC 8187).
 */
export function contentDisposition(name: string, opts: { inline: boolean }): string {
  const safe = name.replace(/[\u0000-\u001f\u007f"\\/]/g, "_").trim() || "download";
  const ascii = safe.replace(/[^\x20-\x7e]/g, "_");
  const type = opts.inline ? "inline" : "attachment";
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encodeRfc8187(safe)}`;
}

/**
 * Percent-encode a value for an RFC 8187 `ext-value`, which admits fewer
 * characters than `encodeURIComponent` leaves alone.
 */
function encodeRfc8187(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** The pictures that a page shows under their own type. No script runs in one. */
const PICTURES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const TEXTS: ReadonlySet<string> = new Set(["text/markdown", "text/plain"]);
/** The most characters of a file's name that a link carries. */
const MAX_NAME_LENGTH = 255;

/**
 * The headers under which a browser gets a file that all users of an app keep
 * together (STA-463). One member announces the type and another one opens the
 * file, so no announced type makes a browser read the file as a page or a
 * script: the types that may hold one, HTML and SVG among them, become bytes. An
 * opened tab saves the file, and a page still shows a picture and reads a text.
 */
export function sharedFileHeaders(
  announcedType: string,
  name: string,
): { contentType: string; disposition: string } {
  const contentType = PICTURES.has(announcedType)
    ? announcedType
    : TEXTS.has(announcedType)
      ? "text/plain; charset=utf-8"
      : "application/octet-stream";
  // Half of a character has no percent encoding.
  const short = [...name]
    .slice(0, MAX_NAME_LENGTH)
    .join("")
    .replace(/\p{Surrogate}/gu, "_");
  return { contentType, disposition: contentDisposition(short, { inline: false }) };
}
