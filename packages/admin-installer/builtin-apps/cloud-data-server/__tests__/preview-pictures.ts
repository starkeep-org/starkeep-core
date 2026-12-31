/** Pictures built by hand, part by part, for the tests of a link's preview. */

const u16 = (n: number) => Buffer.from([n >> 8, n & 0xff]);
const u32 = (n: number) => Buffer.from([n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);

/** One part of a JPEG: its marker, its length and its data. */
export const segment = (marker: number, data: Buffer) =>
  Buffer.concat([Buffer.from([0xff, marker]), u16(data.length + 2), data]);

const JFIF = segment(0xe0, Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"));
const END = Buffer.from([0xff, 0xd9]);

export interface JpegParts {
  width?: number;
  height?: number;
  /** Parts between the header and the frame. */
  extra?: Buffer[];
  /** Bytes of the pixels. */
  scan?: Buffer;
  /** Bytes behind the picture's end. */
  tail?: Buffer;
}

export function jpeg({ width = 1200, height = 900, extra = [], scan, tail }: JpegParts = {}) {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8]),
    JFIF,
    ...extra,
    segment(0xdb, Buffer.alloc(65)),
    segment(0xc0, Buffer.concat([Buffer.from([8]), u16(height), u16(width), Buffer.alloc(10)])),
    segment(0xc4, Buffer.alloc(20)),
    segment(0xda, Buffer.alloc(10)),
    // A stuffed zero and a restart belong to the pixels.
    scan ?? Buffer.from([1, 2, 0xff, 0, 3, 0xff, 0xd0, 4]),
    END,
    tail ?? Buffer.alloc(0),
  ]);
}

/** One chunk of a PNG. The check reads no checksum, so it stays zero. */
export const chunk = (name: string, data = Buffer.alloc(0)) =>
  Buffer.concat([u32(data.length), Buffer.from(name, "latin1"), data, Buffer.alloc(4)]);

export interface PngParts {
  width?: number;
  height?: number;
  extra?: Buffer[];
  tail?: Buffer;
}

export function png({ width = 1200, height = 900, extra = [], tail }: PngParts = {}) {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", Buffer.concat([u32(width), u32(height), Buffer.from([8, 6, 0, 0, 0])])),
    ...extra,
    chunk("IDAT", Buffer.from([1, 2, 3])),
    chunk("IEND"),
    tail ?? Buffer.alloc(0),
  ]);
}
