/**
 * What the cloud stores as the preview picture of a public link, and what it
 * refuses: anyone with the link gets the bytes as they are.
 */
import { describe, expect, it } from "vitest";
import { PREVIEW_MAX_BYTES, checkPreviewPicture } from "../src/preview-picture.js";
import { chunk, jpeg, png, segment } from "./preview-pictures.js";

const refusal = (bytes: Buffer) => {
  const checked = checkPreviewPicture(bytes);
  return checked.ok ? null : checked.message;
};
const EXTRA = "The preview picture holds more than the picture";
const DAMAGED = "The preview picture is damaged";

describe("the check of a preview picture", () => {
  it("reads the format and the size from the bytes", () => {
    expect(checkPreviewPicture(jpeg({ width: 1200, height: 630 }))).toEqual({
      ok: true,
      format: "jpeg",
      width: 1200,
      height: 630,
    });
    expect(checkPreviewPicture(png({ width: 1, height: 1200 }))).toEqual({
      ok: true,
      format: "png",
      width: 1,
      height: 1200,
    });
  });

  it("takes the colours and the transparency of a PNG", () => {
    const extra = ["PLTE", "tRNS", "gAMA", "sRGB", "pHYs"].map((name) =>
      chunk(name, Buffer.alloc(name === "sRGB" ? 1 : 3)),
    );
    expect(refusal(png({ extra }))).toBeNull();
  });

  it("refuses another type, whatever it calls itself", () => {
    for (const bytes of [
      Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"),
      Buffer.from("GIF89a"),
      Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"),
      Buffer.alloc(0),
    ])
      expect(refusal(bytes)).toBe("A preview picture is a JPEG or a PNG");
  });

  it.each([
    ["the camera and the place", segment(0xe1, Buffer.from("Exif\0\0GPS", "latin1"))],
    ["an XMP text", segment(0xe1, Buffer.from("http://ns.adobe.com/xap/1.0/\0<x/>", "latin1"))],
    ["a second picture", segment(0xe2, Buffer.from("MPF\0", "latin1"))],
    ["a colour profile", segment(0xe2, Buffer.from("ICC_PROFILE\0", "latin1"))],
    ["a caption", segment(0xed, Buffer.from("Photoshop 3.0\0", "latin1"))],
    ["a comment", segment(0xfe, Buffer.from("my home"))],
    [
      "a thumbnail",
      segment(0xe0, Buffer.concat([Buffer.from("JFIF\0", "latin1"), Buffer.alloc(12)])),
    ],
  ])("refuses a JPEG with %s", (_what, part) => {
    expect(refusal(jpeg({ extra: [part] }))).toBe(EXTRA);
  });

  it.each(["tEXt", "zTXt", "iTXt", "eXIf", "iCCP", "tIME", "acTL", "fdAT", "prVt"])(
    "refuses a PNG with the chunk %s",
    (name) => {
      expect(refusal(png({ extra: [chunk(name, Buffer.from("x"))] }))).toBe(EXTRA);
    },
  );

  it("refuses a known chunk that holds more than its own data", () => {
    expect(refusal(png({ extra: [chunk("gAMA", Buffer.alloc(5))] }))).toBe(EXTRA);
  });

  it("refuses anything after the picture's end", () => {
    for (const tail of [Buffer.from("x"), jpeg(), png()]) {
      expect(refusal(jpeg({ tail }))).toBe(EXTRA);
      expect(refusal(png({ tail }))).toBe(EXTRA);
    }
  });

  it("refuses too many pixels, and none", () => {
    const tooMany = "A preview picture is at most 1200 pixels wide and high";
    for (const make of [jpeg, png]) {
      expect(refusal(make({ width: 1201 }))).toBe(tooMany);
      expect(refusal(make({ height: 1201 }))).toBe(tooMany);
      expect(refusal(make({ width: 0 }))).toBe(DAMAGED);
      expect(refusal(make({ height: 0 }))).toBe(DAMAGED);
    }
  });

  it("takes 600,000 bytes and refuses one more", () => {
    const pixels = PREVIEW_MAX_BYTES - jpeg({ scan: Buffer.alloc(0) }).length;
    expect(refusal(jpeg({ scan: Buffer.alloc(pixels, 1) }))).toBeNull();
    expect(refusal(jpeg({ scan: Buffer.alloc(pixels + 1, 1) }))).toBe(
      "A preview picture holds at most 600000 bytes",
    );
  });

  it("refuses a picture cut off at any byte, and never throws", () => {
    for (const whole of [jpeg(), png()]) {
      for (let end = 0; end < whole.length; end += 1) {
        expect(refusal(whole.subarray(0, end)), `${end}`).not.toBeNull();
      }
    }
  });
});
