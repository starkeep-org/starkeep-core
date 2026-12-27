import { describe, expect, it } from "vitest";
import { SHARED_ENTRY_MAX_BYTES, sharedEntryBytes } from "../src/index.js";

describe("the size of a shared entry (STA-463)", () => {
  it("counts text in UTF-8, other values as text, and an empty value as nothing", () => {
    expect(SHARED_ENTRY_MAX_BYTES).toBe(65_536);
    expect(sharedEntryBytes([])).toBe(0);
    expect(sharedEntryBytes([null, undefined, ""])).toBe(0);
    expect(sharedEntryBytes(["a", "\u00e9", "\u20ac", "\u{1f642}"])).toBe(1 + 2 + 3 + 4);
    expect(sharedEntryBytes([12, true, { a: 1 }])).toBe(2 + 4 + 7);
  });
});
