/**
 * The viewer-response CloudFront function on the `common-data/*` behavior. It
 * adds the file response rule of `@starkeep/protocol-primitives`
 * (`file-response/headers.ts`), which keeps a stored file's script from
 * running on the deployment's main address.
 *
 * The behavior serves each file under the type its uploader stored, on the
 * address that also serves the members' shared-address cloud apps. Without
 * these headers, a member who opened the link of a stored web page or drawing
 * would run its script there, with the member's sign-in to those apps.
 *
 * - Every response gets `X-Content-Type-Options: nosniff`.
 * - Every response but a single video or audio type gets
 *   `Content-Security-Policy: sandbox`, which replaces any policy the origin
 *   sent. A page or a drawing then opens in an opaque origin with no script.
 * - A single video or audio type keeps no sandbox, because Chrome's player
 *   never loads a video opened in a tab under `sandbox`.
 *
 * The function reads only the response, never the request, so a link signed
 * before the function existed gets the same headers as a new one, and so does
 * every copy the edge holds in its cache.
 *
 * A 304 with no `content-type` passes unchanged: the browser keeps the
 * headers of the copy it holds, as with `site-headers`. CloudFront runs no
 * viewer-response function for an origin error (400 and above), and S3's
 * error answers run no script.
 *
 * Kept in its own module, free of Pulumi, so a unit test can run the code.
 */
import {
  FILE_RESPONSE_NOSNIFF_VALUE,
  FILE_RESPONSE_SANDBOX_POLICY,
  FILE_RESPONSE_UNSANDBOXED_PATTERN,
} from "@starkeep/protocol-primitives";

export const COMMON_DATA_HEADERS_FUNCTION_CODE = `function handler(event) {
  var response = event.response;
  var headers = response.headers;
  var type = headers["content-type"];

  if (response.statusCode === 304 && !type) return response;

  headers["x-content-type-options"] = { value: "${FILE_RESPONSE_NOSNIFF_VALUE}" };

  var value = type ? type.value.toLowerCase() : "";
  var base = value.split(";")[0].trim();
  var plays = value.indexOf(",") === -1 && /${FILE_RESPONSE_UNSANDBOXED_PATTERN.replace(/\//g, "\\/")}/.test(base);
  if (!plays) headers["content-security-policy"] = { value: "${FILE_RESPONSE_SANDBOX_POLICY}" };
  return response;
}`;
