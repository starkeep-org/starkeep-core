/** The page of an app's public links, as an install reads it out of the bundle. */
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import type { AppManifest } from "@starkeep/admin-manifest";
import { readPublicLinkPage } from "../src/public-link-page";
import { StaticAssetsError } from "../src/static-assets";
import { PAGE } from "../builtin-apps/cloud-data-server/__tests__/link-page-fixture";

const manifest = (publicLinkPage?: string) =>
  ({ infraRequirements: { publicLinkPage } }) as unknown as AppManifest;
const read = (page: string | Uint8Array) =>
  readPublicLinkPage(
    manifest("assets/index.html"),
    zipSync({
      "assets/index.html": typeof page === "string" ? strToU8(page) : page,
      "index.mjs": strToU8("x"),
    }),
  );

describe("readPublicLinkPage", () => {
  it("reads the file that the manifest names, and nothing without one", () => {
    expect(read(PAGE)).toBe(PAGE);
    expect(readPublicLinkPage(manifest(), zipSync({}))).toBeUndefined();
  });

  it("takes a page whose comment speaks of scripts", () => {
    const page = PAGE.replace("<head>", "<!-- <script>x</script> -->\n<head>");
    expect(read(page)).toBe(page);
  });

  it.each([
    ["no such file", null, "does not exist"],
    ["more than the limit", PAGE + " ".repeat(100_000), "more than 100000 bytes"],
    ["bytes that are no text", new Uint8Array([0xff, 0xfe]), "not UTF-8"],
    ["a NUL, which the database refuses", `${PAGE}\0`, "not UTF-8"],
    ["no title", PAGE.replace(/<title>.*<\/title>/, ""), "exactly one <title>"],
    ["two titles", PAGE.replace("<title>", "<title>A</title><title>"), "exactly one <title>"],
    ["a title with attributes", PAGE.replace("<title>", "<title lang=en>"), "exactly one <title>"],
    [
      "its title in a comment",
      PAGE.replace("<title>Photos</title>", "<!-- <title>Photos</title> -->"),
      "exactly one <title>",
    ],
    [
      "a second title in a drawing",
      PAGE.replace("<div", "<svg><title>x</title></svg><div"),
      "exactly one <title>",
    ],
    ["an inline script", PAGE.replace("</body>", "<script>x()</script></body>"), "inline script"],
    [
      "a script from another address",
      PAGE.replace("/apps/photos/", "https://cdn.example.com/"),
      "from another address",
    ],
    [
      "a script from another host",
      PAGE.replace("/apps/photos/", "//cdn.example.com/"),
      "from another address",
    ],
  ])("refuses %s", (_case, page, reason) => {
    const run = () =>
      page === null ? readPublicLinkPage(manifest("assets/index.html"), zipSync({})) : read(page);
    expect(run).toThrow(StaticAssetsError);
    expect(run).toThrow(reason);
  });
});
