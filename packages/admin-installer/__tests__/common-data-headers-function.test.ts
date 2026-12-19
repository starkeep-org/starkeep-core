/**
 * The `common-data/*` viewer-response function, run as CloudFront runs it: the
 * code string evaluated on its own, called with a viewer-response event. The
 * function applies the rule of `fileResponseSecurityHeaders`, which the local
 * data server and Drive call, so this test uses the rule as its oracle. The
 * live headers are checked by the tier-3 journey.
 */
import { describe, it, expect } from "vitest";
import { fileResponseSecurityHeaders } from "@starkeep/protocol-primitives";
import { COMMON_DATA_HEADERS_FUNCTION_CODE } from "../src/builtin-programs/common-data-headers-function";

type Headers = Record<string, { value: string }>;
type Event = {
  request?: { uri: string; querystring: Record<string, { value: string }> };
  response: { statusCode: number; headers: Headers };
};

const handler = new Function(`${COMMON_DATA_HEADERS_FUNCTION_CODE}\nreturn handler;`)() as (
  event: Event,
) => { statusCode: number; headers: Headers };

function run(headers: Headers = {}, statusCode = 200, request?: Event["request"]): Headers {
  return handler({ request, response: { statusCode, headers: { ...headers } } }).headers;
}

const typed = (type: string): Headers => ({ "content-type": { value: type } });

/** The rule's headers, in CloudFront's lowercase form. */
function expected(type: string | undefined): Headers {
  return Object.fromEntries(
    Object.entries(fileResponseSecurityHeaders(type)).map(([k, v]) => [
      k.toLowerCase(),
      { value: v },
    ]),
  );
}

/** The security headers among a response's headers. */
function security(headers: Headers): Headers {
  const { "content-type": _type, ...rest } = headers;
  return rest;
}

const SANDBOXED_TYPES = [
  "text/html",
  "text/html; charset=utf-8",
  "image/svg+xml",
  "application/pdf",
  "image/jpeg",
  "application/octet-stream",
  "",
  "video/mp4, text/html",
  'video/mp4; codecs="a, b"',
  "video/",
  "videox/mp4",
  "video/mp4/x",
];

const UNSANDBOXED_TYPES = [
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "video/mp4; codecs=avc1",
  "VIDEO/MP4",
];

describe("common-data-headers function", () => {
  it("sends nosniff and a sandbox with a page, a drawing and every type but video or audio (SHARED-441)", () => {
    for (const type of SANDBOXED_TYPES) {
      const headers = security(run(typed(type)));
      expect(headers, type).toEqual(expected(type));
      expect(headers["content-security-policy"], type).toEqual({ value: "sandbox" });
      expect(headers["x-content-type-options"], type).toEqual({ value: "nosniff" });
    }
  });

  it("sandboxes a response with no type", () => {
    expect(run()).toEqual(expected(undefined));
  });

  it("sends nosniff and no sandbox with a single video or audio type, so it plays in a tab (SHARED-440)", () => {
    for (const type of UNSANDBOXED_TYPES) {
      expect(security(run(typed(type))), type).toEqual(expected(type));
    }
  });

  it("keeps the stored type it was given", () => {
    expect(run(typed("text/html"))["content-type"]).toEqual({ value: "text/html" });
  });

  it("replaces a weaker policy and a sniffing header that the origin sent", () => {
    const headers = run({
      ...typed("text/html"),
      "content-security-policy": { value: "default-src *" },
      "x-content-type-options": { value: "" },
    });
    expect(security(headers)).toEqual(expected("text/html"));
  });

  it("applies the rule to a ranged answer, so a seek keeps the video playing", () => {
    expect(security(run(typed("video/mp4"), 206))).toEqual(expected("video/mp4"));
    expect(security(run(typed("text/html"), 206))).toEqual(expected("text/html"));
  });

  it("passes a 304 with no type unchanged, and applies the rule to a 304 with one", () => {
    expect(run({ etag: { value: '"e"' } }, 304)).toEqual({ etag: { value: '"e"' } });
    expect(security(run(typed("text/html"), 304))).toEqual(expected("text/html"));
  });

  // A link signed before the platform update carries its old signing time
  // and expiry. The function never reads the request, so it treats that link
  // like a new one.
  it("sandboxes a page whatever the link's signing time (SHARED-442)", () => {
    const oldLink = {
      uri: "/common-data/u1/documents/abc",
      querystring: {
        Expires: { value: "9223372036" },
        Signature: { value: "sig" },
        "Key-Pair-Id": { value: "K1" },
      },
    };
    expect(security(run(typed("text/html"), 200, oldLink))).toEqual(expected("text/html"));
    expect(COMMON_DATA_HEADERS_FUNCTION_CODE).not.toContain("event.request");
  });
});
