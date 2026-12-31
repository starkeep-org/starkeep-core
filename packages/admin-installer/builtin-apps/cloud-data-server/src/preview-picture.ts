/**
 * The check of a link's preview picture, before the cloud stores it for
 * anyone who opens the link's address.
 *
 * The check reads the parts of the file and decodes no pixel. It names each
 * part that a JPEG or a PNG may hold, so a part that can carry a place, a
 * camera, a text or a second picture is refused without being known here.
 */

/** The largest picture. WhatsApp shows none above 600 KB. */
export const PREVIEW_MAX_BYTES = 600_000;

/** The longest side in pixels. */
export const PREVIEW_MAX_SIDE = 1_200;

export type PreviewFormat = "jpeg" | "png";

export type PictureCheck =
  | {
      readonly ok: true;
      readonly format: PreviewFormat;
      readonly width: number;
      readonly height: number;
    }
  | { readonly ok: false; readonly message: string };

const refused = (message: string): PictureCheck => ({ ok: false, message });

const DAMAGED = refused("The preview picture is damaged");
const EXTRA = refused("The preview picture holds more than the picture");

export function checkPreviewPicture(bytes: Buffer): PictureCheck {
  if (bytes.length > PREVIEW_MAX_BYTES) {
    return refused(`A preview picture holds at most ${PREVIEW_MAX_BYTES} bytes`);
  }
  if (bytes.subarray(0, 2).equals(JPEG_START)) return checkJpeg(bytes);
  if (bytes.subarray(0, 8).equals(PNG_START)) return checkPng(bytes);
  return refused("A preview picture is a JPEG or a PNG");
}

function sized(format: PreviewFormat, width: number, height: number): PictureCheck {
  if (width < 1 || height < 1) return DAMAGED;
  if (width > PREVIEW_MAX_SIDE || height > PREVIEW_MAX_SIDE) {
    return refused(`A preview picture is at most ${PREVIEW_MAX_SIDE} pixels wide and high`);
  }
  return { ok: true, format, width, height };
}

// ---------------------------------------------------------------------------
// JPEG
// ---------------------------------------------------------------------------

const JPEG_START = Buffer.from([0xff, 0xd8]);
const JFIF = Buffer.from("JFIF\0", "latin1");

const APP0 = 0xe0;
const END = 0xd9;
const SCAN = 0xda;
/** The frame of a baseline and of a progressive picture. Encoders write no other. */
const FRAMES: ReadonlySet<number> = new Set([0xc0, 0xc2]);
/** Huffman tables, quantization tables and the restart interval. */
const TABLES: ReadonlySet<number> = new Set([0xc4, 0xdb, 0xdd]);

function checkJpeg(bytes: Buffer): PictureCheck {
  let size: { width: number; height: number } | null = null;
  let scanned = false;
  let at = 2;
  for (;;) {
    if (at + 2 > bytes.length || bytes[at] !== 0xff) return DAMAGED;
    const marker = bytes[at + 1]!;
    if (marker === END) {
      if (!size || !scanned) return DAMAGED;
      return at + 2 === bytes.length ? sized("jpeg", size.width, size.height) : EXTRA;
    }
    if (at + 4 > bytes.length) return DAMAGED;
    const length = bytes.readUInt16BE(at + 2);
    const next = at + 2 + length;
    if (length < 2 || next > bytes.length) return DAMAGED;
    const body = bytes.subarray(at + 4, next);

    if (marker === APP0) {
      // Fourteen bytes hold no thumbnail. A longer one would be a second picture.
      if (body.length !== 14 || !body.subarray(0, 5).equals(JFIF)) return EXTRA;
    } else if (FRAMES.has(marker)) {
      if (size || body.length < 6) return DAMAGED;
      size = { height: body.readUInt16BE(1), width: body.readUInt16BE(3) };
    } else if (marker === SCAN) {
      if (!size) return DAMAGED;
      scanned = true;
      at = endOfScan(bytes, next);
      continue;
    } else if (!TABLES.has(marker)) {
      return EXTRA;
    }
    at = next;
  }
}

/**
 * Where a scan's pixels end: at the first marker. A zero after 0xff is a byte
 * of the pixels, and 0xd0 to 0xd7 restart the decoder within them.
 */
function endOfScan(bytes: Buffer, start: number): number {
  let at = start;
  for (;;) {
    at = bytes.indexOf(0xff, at);
    if (at === -1 || at + 1 >= bytes.length) return bytes.length;
    const code = bytes[at + 1]!;
    if (code !== 0 && (code < 0xd0 || code > 0xd7)) return at;
    at += 2;
  }
}

// ---------------------------------------------------------------------------
// PNG
// ---------------------------------------------------------------------------

const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** The chunks between the header and the end, with the most bytes each may hold. */
const PNG_CHUNKS: ReadonlyMap<string, number> = new Map([
  ["PLTE", 768],
  ["tRNS", 256],
  ["gAMA", 4],
  ["cHRM", 32],
  ["sRGB", 1],
  ["sBIT", 4],
  ["pHYs", 9],
  ["IDAT", PREVIEW_MAX_BYTES],
]);

function checkPng(bytes: Buffer): PictureCheck {
  let size: { width: number; height: number } | null = null;
  let hasPixels = false;
  let at = 8;
  for (;;) {
    // A chunk is its length, its name, its data and a checksum.
    if (at + 12 > bytes.length) return DAMAGED;
    const length = bytes.readUInt32BE(at);
    const name = bytes.toString("latin1", at + 4, at + 8);
    const next = at + 12 + length;
    if (next > bytes.length) return DAMAGED;

    if (!size) {
      if (name !== "IHDR" || length !== 13) return DAMAGED;
      size = { width: bytes.readUInt32BE(at + 8), height: bytes.readUInt32BE(at + 12) };
    } else if (name === "IEND") {
      if (length !== 0 || !hasPixels) return DAMAGED;
      return next === bytes.length ? sized("png", size.width, size.height) : EXTRA;
    } else {
      const most = PNG_CHUNKS.get(name);
      if (most === undefined || length > most) return EXTRA;
      if (name === "IDAT") hasPixels = true;
    }
    at = next;
  }
}
