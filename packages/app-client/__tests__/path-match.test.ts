import { describe, expect, it } from "vitest";
import { coveredByAny, pathCoveredBy } from "../src/path-match.js";
import { pathCoveredBy as fromWeb } from "../src/web.js";

describe("path-match", () => {
  it("covers a wildcard entry's bare path and every path under it, and a literal entry only itself", () => {
    expect(pathCoveredBy("/_static/*", "/_static")).toBe(true);
    expect(pathCoveredBy("/_static/*", "/_static/a/b.css")).toBe(true);
    expect(pathCoveredBy("/_static/*", "/_staticx")).toBe(false);
    expect(pathCoveredBy("/", "/")).toBe(true);
    expect(pathCoveredBy("/", "/x")).toBe(false);
  });

  it("covers a path when any entry does", () => {
    expect(coveredByAny(["/a", "/b/*"], "/b/c")).toBe(true);
    expect(coveredByAny(["/a", "/b/*"], "/c")).toBe(false);
    expect(coveredByAny([], "/a")).toBe(false);
  });

  it("is the matcher `./web` exports", () => {
    expect(fromWeb).toBe(pathCoveredBy);
  });
});
