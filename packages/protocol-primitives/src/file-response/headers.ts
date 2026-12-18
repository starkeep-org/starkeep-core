/**
 * The security headers of a file response: what keeps a stored file's script
 * from running when a member opens the file's link in a browser tab.
 *
 * An app may store a file of any type, and a web page or a drawing can carry
 * script. A data server serves the file under the type its app stored, on an
 * address that also serves the member's apps. Without these headers, the
 * browser would run the file's script on that address, with the member's
 * sign-in.
 *
 * - `X-Content-Type-Options: nosniff` on every file response stops the browser
 *   from guessing a page or a script out of bytes served under another type.
 * - `Content-Security-Policy: sandbox` opens a page or a drawing in an opaque
 *   origin with no script, no forms and no popups. Images, PDFs, page text
 *   and drawings still show.
 * - A single video or audio type carries no sandbox, because Chrome's player
 *   never loads a video opened in a tab under `sandbox`. Under `nosniff`, no
 *   browser runs script from a file served as video or audio.
 *
 * The local data server and Drive call `fileResponseSecurityHeaders`. The
 * cloud's `common-data-headers` CloudFront function interpolates the
 * constants below and applies the same rule at the edge.
 */

export const FILE_RESPONSE_NOSNIFF_HEADER = "X-Content-Type-Options";
export const FILE_RESPONSE_NOSNIFF_VALUE = "nosniff";
export const FILE_RESPONSE_CSP_HEADER = "Content-Security-Policy";
export const FILE_RESPONSE_SANDBOX_POLICY = "sandbox";

/**
 * The top-level types that play without the sandbox. A value names one of
 * them only as a single `<top>/<subtype>` type: a comma anywhere in the value
 * may hide a second type the browser picks instead, so it gets the sandbox.
 */
export const FILE_RESPONSE_UNSANDBOXED_TOP_TYPES = ["video", "audio"] as const;

/**
 * The pattern that a lowercased type, with its parameters dropped, must match
 * to skip the sandbox. The cloud function builds the same pattern from
 * `FILE_RESPONSE_UNSANDBOXED_TOP_TYPES`.
 */
export const FILE_RESPONSE_UNSANDBOXED_PATTERN = `^(${FILE_RESPONSE_UNSANDBOXED_TOP_TYPES.join("|")})/[a-z0-9!#$&^_.+-]+$`;

const UNSANDBOXED = new RegExp(FILE_RESPONSE_UNSANDBOXED_PATTERN);

/** Whether a response of this content type plays without the sandbox. */
export function playsWithoutSandbox(contentType: string | null | undefined): boolean {
  if (!contentType) return false;
  const value = contentType.toLowerCase();
  if (value.includes(",")) return false;
  const base = value.split(";")[0]!.trim();
  return UNSANDBOXED.test(base);
}

/** The security headers a file response of this content type carries. */
export function fileResponseSecurityHeaders(
  contentType: string | null | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    [FILE_RESPONSE_NOSNIFF_HEADER]: FILE_RESPONSE_NOSNIFF_VALUE,
  };
  if (!playsWithoutSandbox(contentType)) {
    headers[FILE_RESPONSE_CSP_HEADER] = FILE_RESPONSE_SANDBOX_POLICY;
  }
  return headers;
}
