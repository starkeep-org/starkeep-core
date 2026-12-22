import { describe, it, expect } from "vitest";
import { tokenLifeMs } from "../src/token-life.js";

const LONGEST_SECONDS = 15 * 60;
const IAT = 1_800_000_000;

describe("a token's life", () => {
  it("runs from its issue to its end", () => {
    expect(tokenLifeMs({ iat: IAT, exp: IAT + 300 }, LONGEST_SECONDS)).toBe(300_000);
  });

  it.each([
    ["no issue time", { iat: null, exp: IAT }],
    ["no end", { iat: IAT, exp: null }],
    ["neither time", { iat: null, exp: null }],
    ["an end before its issue", { iat: IAT, exp: IAT - 1 }],
    ["an end at its issue", { iat: IAT, exp: IAT }],
    ["a life over the longest", { iat: IAT, exp: IAT + LONGEST_SECONDS + 1 }],
  ])("counts as the longest for a token with %s", (_case, times) => {
    expect(tokenLifeMs(times, LONGEST_SECONDS)).toBe(LONGEST_SECONDS * 1000);
  });
});
