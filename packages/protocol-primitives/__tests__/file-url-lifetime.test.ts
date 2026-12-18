/**
 * The lifetime clamp every file-url route applies, in the cloud and on the
 * local data server (SHARED-443).
 */
import { describe, it, expect } from "vitest";
import { fileUrlLifetime } from "../src/file-response/index.js";

describe("fileUrlLifetime", () => {
  it("clamps a lifetime of two days to six hours (SHARED-443)", () => {
    expect(fileUrlLifetime(172800)).toBe(21600);
    expect(fileUrlLifetime("172800")).toBe(21600);
  });

  it("keeps a lifetime between a minute and six hours", () => {
    expect(fileUrlLifetime(3600)).toBe(3600);
    expect(fileUrlLifetime("3600")).toBe(3600);
    expect(fileUrlLifetime(21600)).toBe(21600);
    expect(fileUrlLifetime(60)).toBe(60);
  });

  it("raises a lifetime under a minute to a minute", () => {
    expect(fileUrlLifetime(30)).toBe(60);
    expect(fileUrlLifetime("30")).toBe(60);
    expect(fileUrlLifetime(-5)).toBe(60);
  });

  it("gives an hour to a request that names no lifetime, no number or zero", () => {
    for (const asked of [undefined, null, "", "abc", 0, "0", NaN, Infinity, {}, true]) {
      expect(fileUrlLifetime(asked), String(asked)).toBe(3600);
    }
  });

  it("answers whole seconds", () => {
    expect(fileUrlLifetime(90.7)).toBe(90);
  });
});
