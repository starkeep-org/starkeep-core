/**
 * The `/sites/*` viewer-response function, run as CloudFront runs it: the code
 * string evaluated on its own, called with a viewer-response event. The live
 * header is checked by the tier-3 public-site step.
 */
import { describe, it, expect } from "vitest";
import {
  SITE_HEADERS_FUNCTION_CODE,
  SITE_SANDBOX_POLICY,
} from "../src/builtin-programs/site-headers-function";

type Headers = Record<string, { value: string }>;

const handler = new Function(`${SITE_HEADERS_FUNCTION_CODE}\nreturn handler;`)() as (event: {
  response: { statusCode: number; headers: Headers };
}) => { statusCode: number; headers: Headers };

function run(headers: Headers = {}, statusCode = 200): Headers {
  return handler({ response: { statusCode, headers: { ...headers } } }).headers;
}

const MARKER = "x-amz-meta-starkeep-site-sandbox";
const tokens = SITE_SANDBOX_POLICY.split(" ");

describe("site-headers function", () => {
  // SITES-022
  it("sandboxes a page, and never returns the deployment's origin to it", () => {
    expect(run()["content-security-policy"]).toEqual({ value: SITE_SANDBOX_POLICY });
    expect(tokens[0]).toBe("sandbox");
    expect(tokens).not.toContain("allow-same-origin");
  });

  it("replaces a policy the origin sent, rather than leaving the page unsandboxed", () => {
    expect(
      run({ "content-security-policy": { value: "default-src *" } })["content-security-policy"],
    ).toEqual({ value: SITE_SANDBOX_POLICY });
  });

  // SITES-026
  it("allows what an ordinary page does, including its own scripts and data", () => {
    expect(tokens).toEqual(
      expect.arrayContaining([
        "allow-scripts",
        "allow-forms",
        "allow-downloads",
        "allow-popups",
        "allow-popups-to-escape-sandbox",
      ]),
    );
    expect(run()["access-control-allow-origin"]).toEqual({ value: "*" });
  });

  // SITES-028
  it("leaves the sandbox off for an object the installer marked, and hides the marker", () => {
    const headers = run({ [MARKER]: { value: "off" } });
    expect(headers).not.toHaveProperty("content-security-policy");
    expect(headers).not.toHaveProperty(MARKER);
  });

  it("sandboxes an object whose marker holds any other value", () => {
    for (const value of ["", "on", "OFF", "off, off", "false"]) {
      expect(run({ [MARKER]: { value } })["content-security-policy"], value).toEqual({
        value: SITE_SANDBOX_POLICY,
      });
    }
  });

  it("sandboxes part of a file as it sandboxes the whole", () => {
    expect(run({}, 206)["content-security-policy"]).toEqual({ value: SITE_SANDBOX_POLICY });
  });

  it("leaves a 304's policy to the copy the browser holds", () => {
    // A 304 header replaces the stored one. CloudFront may not replay the
    // marker on a 304, so setting the sandbox here could break an unsandboxed
    // site on its second load.
    expect(run({}, 304)).not.toHaveProperty("content-security-policy");
  });
});
