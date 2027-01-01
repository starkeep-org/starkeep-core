/** The address of a public link, whose last segment is the title. */
import { describe, expect, it } from "vitest";
import { linkPath } from "../src/browser/link-address.js";

describe("linkPath", () => {
  it("ends with the title", () => {
    expect(linkPath("T", "Trip notes.pdf")).toBe("/public-shares/T/file/Trip%20notes.pdf");
    expect(linkPath("T", " ")).toBe("/public-shares/T/file/file");
  });

  it("writes a slash, a backslash and a percent sign as a hyphen, so the link opens (APP-DEV-1170)", () => {
    expect(linkPath("T", "a/b\\c")).toBe("/public-shares/T/file/a-b-c");
    expect(linkPath("T", "100%")).toBe("/public-shares/T/file/100-");
    expect(linkPath("T", "100%25")).toBe("/public-shares/T/file/100-25");
  });
});
