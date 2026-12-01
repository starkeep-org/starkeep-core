/**
 * The viewer-response CloudFront function on the `/sites/*` behavior. It adds
 * the sandbox header that keeps a public site's scripts out of members' apps.
 *
 * A public site shares its hostname with every member's cloud apps. Without
 * the header, a script on the site could read what those apps keep in the
 * browser and send requests that carry a member's sign-in. The header makes
 * the browser run the page in an opaque origin, which has neither.
 *
 * What each allowance is for:
 *
 * - `allow-scripts`, `allow-forms`, `allow-modals` and `allow-downloads` keep
 *   ordinary pages working.
 * - `allow-popups` opens links in a new tab, and
 *   `allow-popups-to-escape-sandbox` lets the other website keep its own
 *   storage there. The opened page is still cross-origin to the site.
 * - `allow-same-origin` must never be added: it returns the deployment's
 *   origin, and with it everything the header takes away.
 *
 * `Access-Control-Allow-Origin` lets a sandboxed page load its own modules,
 * fonts and data, which the browser now treats as cross-origin. The files are
 * public already, and `*` never allows credentials.
 *
 * An app's manifest may turn the sandbox off. The installer then marks each of
 * the site's objects with `SITE_SANDBOX_METADATA`, which S3 returns as a
 * header. Only the marker's exact value removes the sandbox, so an object
 * without it is sandboxed. The installer also stores a marked object under a
 * different ETag than the same bytes unmarked (`putUnsandboxed` in
 * `static-assets.ts`), so neither the edge nor a browser can revalidate a copy
 * from one setting into the other.
 *
 * A 304 keeps the headers of the copy the browser holds. The ETag ties that
 * copy to its setting, and CloudFront may not replay the marker on a 304, so
 * the function leaves the sandbox header alone there. CloudFront runs no
 * viewer-response function for an origin error (400 and above). S3's error
 * answers run no script.
 *
 * Kept in its own module, free of Pulumi, so a unit test can run the code.
 */

/** The S3 metadata key that marks an object of an unsandboxed site. */
export const SITE_SANDBOX_METADATA = "starkeep-site-sandbox";

/** The only metadata value that removes the sandbox. */
export const SITE_SANDBOX_OFF = "off";

export const SITE_SANDBOX_POLICY =
  "sandbox allow-scripts allow-forms allow-modals allow-downloads allow-popups " +
  "allow-popups-to-escape-sandbox";

export const SITE_HEADERS_FUNCTION_CODE = `function handler(event) {
  var response = event.response;
  var headers = response.headers;

  var marker = headers["x-amz-meta-${SITE_SANDBOX_METADATA}"];
  delete headers["x-amz-meta-${SITE_SANDBOX_METADATA}"];
  headers["access-control-allow-origin"] = { value: "*" };

  if (response.statusCode === 304) return response;
  if (marker && marker.value === "${SITE_SANDBOX_OFF}") return response;
  headers["content-security-policy"] = { value: "${SITE_SANDBOX_POLICY}" };
  return response;
}`;
