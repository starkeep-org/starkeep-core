import { readFileSync } from "node:fs";
import { validateManifest } from "../../packages/admin-manifest/src/index.js";
import { expect, it } from "vitest";

it("the fixture app of group-steps passes the check of an install", () => {
  const path = new URL("../fixtures/huddle/starkeep.manifest.json", import.meta.url);
  const checked = validateManifest(JSON.parse(readFileSync(path, "utf-8")));
  expect(checked).toMatchObject({ valid: true });
});
