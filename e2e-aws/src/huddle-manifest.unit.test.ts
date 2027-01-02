import { readFileSync } from "node:fs";
import { validateManifest } from "../../packages/admin-manifest/src/index.js";
import { expect, it } from "vitest";

it.each([
  ["group-steps", "huddle"],
  ["news-steps", "gazette"],
])("the fixture app of %s passes the check of an install", (_steps, app) => {
  const path = new URL(`../fixtures/${app}/starkeep.manifest.json`, import.meta.url);
  const checked = validateManifest(JSON.parse(readFileSync(path, "utf-8")));
  expect(checked).toMatchObject({ valid: true });
});
