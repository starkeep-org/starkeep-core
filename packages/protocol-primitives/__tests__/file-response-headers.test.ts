/**
 * The security headers of a file response (SHARED-441). The local data server
 * and Drive send what `fileResponseSecurityHeaders` returns, and the cloud's
 * `common-data-headers` function applies the same rule; its own test runs the
 * same cases against the function's code.
 */
import { describe, it, expect } from "vitest";
import {
  fileResponseSecurityHeaders,
  FILE_RESPONSE_CSP_HEADER,
  FILE_RESPONSE_NOSNIFF_HEADER,
} from "../src/file-response/index.js";

const SANDBOXED_TYPES = [
  "text/html",
  "text/html; charset=utf-8",
  "image/svg+xml",
  "application/pdf",
  "image/jpeg",
  "application/octet-stream",
  "text/plain",
  "",
  // A browser may read a comma-separated type as several types and pick the
  // last one, so a value that names a video type first can still open as a
  // page.
  "video/mp4, text/html",
  "audio/mpeg,image/svg+xml",
  'video/mp4; codecs="a, b"',
  // No single video or audio type.
  "video/",
  "video",
  "videox/mp4",
  "video/mp4/x",
  "text/video/mp4",
  "application/video",
];

const UNSANDBOXED_TYPES = [
  "video/mp4",
  "video/webm",
  "audio/mpeg",
  "video/mp4; codecs=avc1",
  "VIDEO/MP4",
  " audio/ogg ;codecs=opus",
];

const SANDBOXED = { "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "sandbox" };
const UNSANDBOXED = { "X-Content-Type-Options": "nosniff" };

describe("fileResponseSecurityHeaders", () => {
  it("sandboxes a page, a drawing, a PDF, an image and a missing or unknown type (SHARED-441)", () => {
    for (const type of [...SANDBOXED_TYPES, null, undefined]) {
      expect(fileResponseSecurityHeaders(type), String(type)).toEqual(SANDBOXED);
    }
  });

  it("leaves a single video or audio type unsandboxed, so it plays in a tab (SHARED-440)", () => {
    for (const type of UNSANDBOXED_TYPES) {
      expect(fileResponseSecurityHeaders(type), type).toEqual(UNSANDBOXED);
    }
  });

  it("names the headers by their wire names", () => {
    expect(FILE_RESPONSE_NOSNIFF_HEADER).toBe("X-Content-Type-Options");
    expect(FILE_RESPONSE_CSP_HEADER).toBe("Content-Security-Policy");
  });
});
