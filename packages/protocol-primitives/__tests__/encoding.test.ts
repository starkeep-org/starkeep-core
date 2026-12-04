/**
 * The portable byte encodings, pinned against Node's `Buffer`.
 *
 * `Buffer` is the oracle because it is what the servers produced before these
 * helpers existed. A token cut by a phone or a browser can be handed back to a
 * cloud data server, and a token already in flight has to keep decoding, so the
 * two must agree byte for byte.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  base64Decode,
  base64Encode,
  base64UrlDecode,
  base64UrlEncode,
  bytesToHex,
  hexToBytes,
  utf8Decode,
  utf8Encode,
} from "../src/index.js";

const texts = [
  "",
  "a",
  "ab",
  "abc",
  "abcd",
  "1",
  "12",
  "123",
  "1234",
  "12345",
  JSON.stringify(["capturedAt:desc,id:desc", [[0, "2026-07-06T14:53:56"]], "Z5MNNSWAHB0DDFX8"]),
  JSON.stringify(["capturedAt:desc,id:desc", [[1, null]], "Z2QEB2BRV0J0823P"]),
  "café",
  "日本語のファイル名.jpg",
  "emoji 📷 in a filename",
  // The boundaries of each UTF-8 sequence length.
  "\u007f\u0080߿ࠀ￿\u{10000}\u{10ffff}",
];

/** Every byte value, plus lengths that land on each base64 group remainder. */
function byteCases(): Uint8Array[] {
  const all = new Uint8Array(256);
  for (let i = 0; i < 256; i += 1) all[i] = i;
  const out = [all];
  for (let length = 0; length < 12; length += 1) out.push(all.subarray(250 - length, 250));
  out.push(Uint8Array.from([0xfb, 0xff, 0xbf])); // the bytes that encode to `+`, `/`, `-`, `_`
  return out;
}

const nodeBytes = (bytes: Uint8Array) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);

describe("utf8Encode and utf8Decode", () => {
  it("agree with Buffer, byte for byte", () => {
    for (const text of texts) {
      expect([...utf8Encode(text)], JSON.stringify(text)).toEqual([...Buffer.from(text, "utf8")]);
      expect(utf8Decode(utf8Encode(text))).toBe(text);
    }
  });

  it("encode a lone surrogate as U+FFFD, as Buffer does", () => {
    for (const text of ["\ud800", "a\udbffb", "\udc00", "x\ud83d"]) {
      expect([...utf8Encode(text)], JSON.stringify(text)).toEqual([...Buffer.from(text, "utf8")]);
    }
  });

  it.each([
    ["a truncated sequence", [0xe6, 0x97]],
    ["a stray continuation byte", [0x80]],
    ["an overlong form", [0xc0, 0xaf]],
    ["an encoded surrogate", [0xed, 0xa0, 0x80]],
    ["a code point above U+10FFFF", [0xf4, 0x90, 0x80, 0x80]],
    ["an invalid lead byte", [0xff]],
  ])("refuse %s", (_label, bytes) => {
    expect(() => utf8Decode(Uint8Array.from(bytes))).toThrow(/malformed UTF-8/);
  });
});

describe("base64Encode and base64Decode", () => {
  it("agree with Buffer, byte for byte, and round-trip", () => {
    for (const bytes of byteCases()) {
      const encoded = base64Encode(bytes);
      expect(encoded).toBe(nodeBytes(bytes).toString("base64"));
      expect([...base64Decode(encoded)]).toEqual([...bytes]);
    }
  });

  it("decode unpadded input", () => {
    expect([...base64Decode("YWI")]).toEqual([...Buffer.from("ab")]);
  });

  it.each([
    ["a base64url character", "a-b_"],
    ["a space", "YW I="],
    ["padding in the middle", "YQ==YQ=="],
    ["three padding characters", "Y==="],
    ["a length no encoder produces", "YWJjZ"],
  ])("refuse %s", (_label, text) => {
    expect(() => base64Decode(text)).toThrow(/not base64/);
  });
});

describe("base64UrlEncode and base64UrlDecode", () => {
  it("agree with Buffer, byte for byte, and round-trip", () => {
    for (const bytes of byteCases()) {
      const encoded = base64UrlEncode(bytes);
      expect(encoded).toBe(nodeBytes(bytes).toString("base64url"));
      expect([...base64UrlDecode(encoded)]).toEqual([...bytes]);
    }
  });

  it("decode text Buffer encoded, so tokens in flight keep working", () => {
    for (const text of texts) {
      const fromNode = Buffer.from(text, "utf8").toString("base64url");
      expect(utf8Decode(base64UrlDecode(fromNode))).toBe(text);
    }
  });

  it("emit no padding and nothing a query string would mangle", () => {
    for (let length = 0; length < 40; length += 1) {
      expect(base64UrlEncode(utf8Encode("x".repeat(length)))).not.toMatch(/[+/=]/);
    }
  });

  it("refuse anything outside the alphabet", () => {
    expect(() => base64UrlDecode("not base64url!")).toThrow(/not base64url/);
    expect(() => base64UrlDecode("a+b/")).toThrow(/not base64url/);
  });
});

describe("bytesToHex and hexToBytes", () => {
  it("agree with Buffer and round-trip", () => {
    for (const bytes of byteCases()) {
      const hex = bytesToHex(bytes);
      expect(hex).toBe(nodeBytes(bytes).toString("hex"));
      expect([...hexToBytes(hex)]).toEqual([...bytes]);
    }
  });

  it("read uppercase hex", () => {
    expect([...hexToBytes("0aFf")]).toEqual([0x0a, 0xff]);
  });

  it.each([
    ["an odd length", "abc"],
    ["a non-hex digit", "zz"],
  ])("refuse %s", (_label, hex) => {
    expect(() => hexToBytes(hex)).toThrow(/not hex/);
  });
});

describe("the module", () => {
  it("uses no host global beyond the language itself", () => {
    // The regression guard. Node has every one of these, so only reading the
    // source catches a reintroduced dependency on one.
    const path = fileURLToPath(new URL("../src/encoding/bytes.ts", import.meta.url));
    const source = readFileSync(path, "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    for (const global of ["Buffer", "TextEncoder", "TextDecoder", "atob", "btoa"]) {
      expect(source, `bytes.ts must not reference ${global}`).not.toMatch(
        new RegExp(`(^|[^\\w.'\`])${global}\\s*[.(]`, "m"),
      );
    }
  });
});
