/**
 * The opaque tokens, pinned against the `Buffer` encoding they used to have.
 *
 * Page tokens were `Buffer.from(json).toString("base64url")` until the portable
 * packages had to run in a browser, where the `buffer` polyfill has no
 * `base64url`. The token format did not change: a token minted before the
 * change, by a server still running the old code, or by a phone, must decode
 * the same way everywhere. `Buffer` is the oracle for exactly that reason.
 */

import { describe, it, expect } from "vitest";
import type { StarkeepId } from "@starkeep/protocol-primitives";
import {
  QueryParseError,
  appOrderSignature,
  decodeLabelScanCursor,
  decodePageToken,
  decodeQueryCursor,
  encodeLabelScanCursor,
  encodePageToken,
  encodeQueryCursor,
  type OrderTerm,
  type PageToken,
} from "../src/index.js";

/** What the previous implementation produced. */
const bufferEncode = (value: unknown) =>
  Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

const order: OrderTerm[] = [
  { column: "title", direction: "asc", nulls: "last" },
  { column: "id", direction: "asc", nulls: "last" },
];

function tokenWith(title: string | number | boolean | null): PageToken {
  return {
    order: appOrderSignature(order),
    keys: [
      { isNull: title === null, value: title },
      { isNull: false, value: "01JQ0000000000000000000000" },
    ],
  };
}

/** Values at the edges a token encoder can get wrong. */
const titles: (string | number | boolean | null)[] = [
  null,
  "",
  "a",
  "ab",
  "abc",
  "café",
  "日本語のファイル名.jpg",
  "emoji 📷 in a filename",
  "\u007f\u0080߿ࠀ￿\u{10000}\u{10ffff}",
  // JSON.stringify escapes a lone surrogate, so it survives as text.
  "lone \ud800 surrogate",
  'quote " and backslash \\',
  "x".repeat(1000),
  0,
  -1.5,
  Number.MAX_SAFE_INTEGER,
  true,
  false,
];

describe("page tokens", () => {
  it("encode exactly as the Buffer implementation did", () => {
    for (const title of titles) {
      const token = tokenWith(title);
      expect(encodePageToken(token), JSON.stringify(title)).toBe(bufferEncode(token));
    }
  });

  it("round-trip every key value", () => {
    for (const title of titles) {
      const token = tokenWith(title);
      expect(decodePageToken(encodePageToken(token), order), JSON.stringify(title)).toEqual(token);
    }
  });

  it("decode a token minted by the Buffer implementation", () => {
    for (const title of titles) {
      const token = tokenWith(title);
      expect(decodePageToken(bufferEncode(token), order)).toEqual(token);
    }
  });

  it("decode a token captured from the previous implementation", () => {
    // Minted by `Buffer.from(JSON.stringify(token), "utf8").toString("base64url")`
    // before the change, and pinned as text so the test cannot drift with the oracle.
    const minted =
      "eyJvcmRlciI6InRpdGxlLmFzYy5sYXN0LGlkLmFzYy5sYXN0Iiwia2V5cyI6W3siaXNOdWxsIjpmYWxzZSwidmFsdWUiOiJjYWbDqSDwn5O3In0seyJpc051bGwiOmZhbHNlLCJ2YWx1ZSI6IjAxSlEwMDAwMDAwMDAwMDAwMDAwMDAwMDAwIn1dfQ";
    expect(decodePageToken(minted, order)).toEqual(tokenWith("café 📷"));
  });

  it.each([
    ["a character outside base64url", "eyJ+b3JkZXIi"],
    ["bytes that are not UTF-8", "_w"],
    ["text that is not JSON", "bm90IGpzb24"],
    ["an empty token", ""],
  ])("refuse %s as a token this server did not issue", (_label, raw) => {
    expect(() => decodePageToken(raw, order)).toThrow(QueryParseError);
    expect(() => decodePageToken(raw, order)).toThrow(/not a token this server issued/);
  });
});

describe("query cursors", () => {
  const cursor = {
    order: "capturedAt:desc,createdAt:desc,id:desc",
    keys: [
      { isNull: false, value: "2026-07-06T14:53:56" },
      { isNull: false, value: "0197e3a1b2c3-0001-phone" },
    ],
    id: "Z5MNNSWAHB0DDFX8XGYEJAXV0H" as StarkeepId,
  };
  const legacyPayload = [
    cursor.order,
    cursor.keys.map((k) => [k.isNull ? 1 : 0, k.value]),
    cursor.id,
  ];

  it("encode exactly as the Buffer implementation did and round-trip", () => {
    expect(encodeQueryCursor(cursor)).toBe(bufferEncode(legacyPayload));
    expect(decodeQueryCursor(encodeQueryCursor(cursor), cursor.order)).toEqual(cursor);
    const withNulls = { ...cursor, keys: [{ isNull: true, value: null }] };
    expect(decodeQueryCursor(encodeQueryCursor(withNulls), cursor.order)).toEqual(withNulls);
  });

  it("decode a cursor minted by the Buffer implementation", () => {
    expect(decodeQueryCursor(bufferEncode(legacyPayload), cursor.order)).toEqual(cursor);
  });

  it("answer null for a cursor it did not produce", () => {
    expect(decodeQueryCursor("not base64url!", cursor.order)).toBeNull();
    expect(decodeQueryCursor("_w", cursor.order)).toBeNull();
  });
});

describe("label scan cursors", () => {
  const cursor = {
    recordId: "rec1" as StarkeepId,
    appId: "alpha",
    key: "ocr-available",
    value: "日本語",
  };

  it("encode exactly as the Buffer implementation did and round-trip", () => {
    const legacy = bufferEncode([cursor.recordId, cursor.appId, cursor.key, cursor.value]);
    expect(encodeLabelScanCursor(cursor)).toBe(legacy);
    expect(decodeLabelScanCursor(legacy)).toEqual(cursor);
  });
});
