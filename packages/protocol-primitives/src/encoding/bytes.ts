/**
 * UTF-8, base64, base64url and hex, without `Buffer` and without any other
 * host global.
 *
 * ## Why this exists
 *
 * The portable packages run in Node on the data servers, under Hermes on the
 * phone, and in a browser worker. `Buffer` exists only in Node. Every page token
 * and cursor is JSON encoded to base64url, and the first library page that had
 * a second page to offer on the phone threw `ReferenceError: Property 'Buffer'
 * doesn't exist`. In a browser, the npm `buffer` polyfill has no `base64url`,
 * so a paged row query fails with "Unknown encoding: base64url".
 *
 * ## Why nothing is assumed
 *
 * Not `Buffer`, and not `TextEncoder`, `TextDecoder`, `atob` or `btoa` either.
 * React Native's set of globals has changed across versions and differs from
 * Node's and the browser's. Replacing one assumed global with another repeats
 * the mistake. The conversions below are small, are written out in full, and
 * behave identically on every runtime. A token cut by a phone or a browser may
 * be handed back to a cloud data server, so all three must agree byte for byte.
 *
 * ## Compatibility with `Buffer`
 *
 * The encoders produce exactly what `Buffer.from(…).toString(encoding)`
 * produces, so a token minted by an older server still decodes here and a token
 * minted here still decodes on an older server. `utf8Encode` replaces a lone
 * surrogate with U+FFFD, as `Buffer` and `TextEncoder` do.
 *
 * The decoders are stricter than `Buffer`, which skips characters it does not
 * recognize. They throw on any character outside the alphabet, so a hand-edited
 * token is refused rather than silently decoded into something else.
 */

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const HEX_DIGITS = "0123456789abcdef";

function reverse(alphabet: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (let i = 0; i < alphabet.length; i += 1) out[alphabet[i]!] = i;
  return out;
}

const BASE64_VALUES = reverse(BASE64_ALPHABET);
const BASE64URL_VALUES = reverse(BASE64URL_ALPHABET);

/** The UTF-8 bytes of a string. A lone surrogate encodes as U+FFFD. */
export function utf8Encode(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : -1;
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      } else {
        code = 0xfffd;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      code = 0xfffd;
    }
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    } else {
      out.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 0x3f),
        0x80 | ((code >> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(out);
}

/**
 * The string that UTF-8 bytes encode.
 *
 * Throws on malformed input: a truncated sequence, a stray continuation byte,
 * an overlong form, a surrogate, or a code point above U+10FFFF.
 */
export function utf8Decode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  const continuation = (index: number): number => {
    const byte = bytes[index];
    if (byte === undefined || (byte & 0xc0) !== 0x80) throw new Error("malformed UTF-8");
    return byte & 0x3f;
  };
  while (i < bytes.length) {
    const byte = bytes[i]!;
    let code: number;
    if (byte < 0x80) {
      code = byte;
      i += 1;
    } else if ((byte & 0xe0) === 0xc0) {
      code = ((byte & 0x1f) << 6) | continuation(i + 1);
      if (code < 0x80) throw new Error("malformed UTF-8");
      i += 2;
    } else if ((byte & 0xf0) === 0xe0) {
      code = ((byte & 0x0f) << 12) | (continuation(i + 1) << 6) | continuation(i + 2);
      if (code < 0x800 || (code >= 0xd800 && code <= 0xdfff)) throw new Error("malformed UTF-8");
      i += 3;
    } else if ((byte & 0xf8) === 0xf0) {
      code =
        ((byte & 0x07) << 18) |
        (continuation(i + 1) << 12) |
        (continuation(i + 2) << 6) |
        continuation(i + 3);
      if (code < 0x10000 || code > 0x10ffff) throw new Error("malformed UTF-8");
      i += 4;
    } else {
      throw new Error("malformed UTF-8");
    }
    if (code > 0xffff) {
      const shifted = code - 0x10000;
      out += String.fromCharCode(0xd800 + (shifted >> 10), 0xdc00 + (shifted & 0x3ff));
    } else {
      out += String.fromCharCode(code);
    }
  }
  return out;
}

function encode(bytes: Uint8Array, alphabet: string, pad: boolean): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i]!;
    const hasB = i + 1 < bytes.length;
    const hasC = i + 2 < bytes.length;
    const n = (a << 16) | ((hasB ? bytes[i + 1]! : 0) << 8) | (hasC ? bytes[i + 2]! : 0);
    out += alphabet[(n >> 18) & 63]!;
    out += alphabet[(n >> 12) & 63]!;
    if (hasB) out += alphabet[(n >> 6) & 63]!;
    else if (pad) out += "=";
    if (hasC) out += alphabet[n & 63]!;
    else if (pad) out += "=";
  }
  return out;
}

function decode(text: string, values: Record<string, number>, name: string): Uint8Array {
  let end = text.length;
  while (end > 0 && text[end - 1] === "=") end -= 1;
  const padding = text.length - end;
  if (padding > 2 || (padding > 0 && text.length % 4 !== 0) || end % 4 === 1) {
    throw new Error(`not ${name}`);
  }
  const out = new Uint8Array(Math.floor((end * 6) / 8));
  let accumulator = 0;
  let bits = 0;
  let written = 0;
  for (let i = 0; i < end; i += 1) {
    const value = values[text[i]!];
    if (value === undefined) throw new Error(`not ${name}`);
    accumulator = ((accumulator << 6) | value) & 0xffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[written] = (accumulator >> bits) & 0xff;
      written += 1;
    }
  }
  return out;
}

/** Standard base64, padded, as S3's checksum headers take it. */
export function base64Encode(bytes: Uint8Array): string {
  return encode(bytes, BASE64_ALPHABET, true);
}

/** The bytes of standard base64, padded or not. Throws on any other character. */
export function base64Decode(text: string): Uint8Array {
  return decode(text, BASE64_VALUES, "base64");
}

/**
 * Base64url without padding, for values that travel in query strings and URL
 * paths, where `+`, `/` and `=` do not survive unescaped.
 */
export function base64UrlEncode(bytes: Uint8Array): string {
  return encode(bytes, BASE64URL_ALPHABET, false);
}

/** The bytes of base64url, padded or not. Throws on any other character. */
export function base64UrlDecode(text: string): Uint8Array {
  return decode(text, BASE64URL_VALUES, "base64url");
}

/** Lowercase hex. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i]!;
    out += HEX_DIGITS[byte >> 4]! + HEX_DIGITS[byte & 0x0f]!;
  }
  return out;
}

/** The bytes of hex, either case. Throws on an odd length or a non-hex digit. */
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new Error("not hex");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}
