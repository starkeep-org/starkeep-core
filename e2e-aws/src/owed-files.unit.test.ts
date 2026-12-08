import { describe, expect, it } from "vitest";
import { filesOwedSince } from "./owed-files.js";

describe("filesOwedSince", () => {
  it("counts the files owed beyond the step's start, ignoring what an earlier run left", () => {
    expect(filesOwedSince({ count: 9, capped: false }, { count: 11, capped: false })).toBe(2);
    expect(filesOwedSince({ count: 9, capped: false }, { count: 9, capped: false })).toBe(0);
  });

  it("refuses a capped count, which says nothing about one file", () => {
    expect(() =>
      filesOwedSince({ count: 10_000, capped: true }, { count: 10_000, capped: true }),
    ).toThrow(/cap/);
    expect(() =>
      filesOwedSince({ count: 3, capped: false }, { count: 10_000, capped: true }),
    ).toThrow(/cap/);
  });
});
