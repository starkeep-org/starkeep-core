/**
 * Aurora DSQL charges a read for the whole row, also for the columns that the
 * query leaves out. A large value therefore has a table of its own, and only
 * the code below may name that table. Before you add a file here, check that no
 * list and no frequent request pays for the large values through it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..", "..");
const INSTALLER = "packages/admin-installer/src";
const DATA_SERVER = "packages/admin-installer/builtin-apps/cloud-data-server/src";

/** Every source file of the packages, the apps and their scripts, without tests and builds. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return /^(node_modules|dist|__tests__|\..*)$/.test(entry.name) ? [] : sources(path);
    }
    return /\.(ts|tsx|js|mjs|cjs|sh)$/.test(entry.name) ? [path] : [];
  });
}

const FILES = ["packages", "apps", "scripts"]
  .flatMap((dir) => sources(join(ROOT, dir)))
  .map((path) => ({ path: relative(ROOT, path), text: readFileSync(path, "utf8") }));

it.each([
  [
    "the bytes of the links' pictures",
    /public_share_preview_bytes/,
    [
      `${DATA_SERVER}/public-share-previews.ts`,
      `${INSTALLER}/dsql-migrations/0011_public_share_previews.ts`,
    ],
  ],
  [
    "the pages of the links",
    /public_link_pages|\.publicLinkPages/,
    [
      `${DATA_SERVER}/public-link-page.ts`,
      `${INSTALLER}/dsql-migrations/0012_public_link_page.ts`,
      `${INSTALLER}/registry.ts`,
      "packages/protocol-primitives/src/storage/stored-names.ts",
    ],
  ],
])("only the code that needs %s names their table", (_what, table, expected) => {
  const named = FILES.filter(({ text }) => table.test(text)).map(({ path }) => path);
  expect(named.sort()).toEqual(expected);
});
