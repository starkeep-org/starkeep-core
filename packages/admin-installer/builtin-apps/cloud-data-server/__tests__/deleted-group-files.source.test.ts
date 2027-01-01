/**
 * The removal of a deleted group's files reads the record of the group and changes
 * the files with two roles, so nothing holds the two together. The removal is safe
 * because the deletion of a group is final. This suite reads the source of the whole
 * repository for each statement that could change this fact.
 */
import { readFileSync, readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DELETE_GROUPS_OF_ONE_PERSON } from "../../../src/groups-of-one-person.js";

const ROOT = new URL("../../../../../", import.meta.url);
const SKIPPED = /^(?:node_modules|dist|__tests__|test|tests|\..*)$/;

function* sources(folder: string): Generator<string> {
  for (const entry of readdirSync(new URL(folder, ROOT), { withFileTypes: true })) {
    if (SKIPPED.test(entry.name)) continue;
    if (entry.isDirectory()) yield* sources(`${folder}${entry.name}/`);
    else if (/\.(?:[cm]?[jt]sx?|sql)$/.test(entry.name)) yield `${folder}${entry.name}`;
  }
}

/** The table of the groups, by its name in the database or in the list of stored names. */
const NAMES_GROUPS = /\bapp_groups\b(?!")|\bappGroups\b(?=\s*[,)\]};:.]|`)/;
const code = (file: string) =>
  readFileSync(new URL(file, ROOT), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|\s)\/\/.*$/gm, "$1");

/** Statements that change or remove a record of a group. */
const changes = (text: string) =>
  [
    ...text.matchAll(
      /(?:updateTable|deleteFrom|mergeInto|replaceInto)\(\s*(?:GROUPS|CLOUD_TABLES\.appGroups)\b|(?:update|delete\s+from|truncate(?:\s+table)?|merge\s+into|drop\s+table(?:\s+if\s+exists)?)\s+(?:platform\.app_groups\b|\$\{(?:CLOUD_TABLES\.appGroups|GROUPS)\})/gi,
    ),
  ].map(([statement]) => statement.replace(/\s+/g, ""));

const FILES = ["packages/", "e2e-aws/", "scripts/"].flatMap((folder) => [...sources(folder)]);
const CDS = "packages/admin-installer/builtin-apps/cloud-data-server/src";

describe("the deletion of a group is final", () => {
  it("because two statements set the time of the deletion, and only the deletion of an app's data removes a record", () => {
    const found = FILES.flatMap((file) =>
      changes(code(file)).map((statement) => `${file}: ${statement}`),
    );
    expect(found.sort()).toEqual([
      `${CDS}/app-groups.ts: updateTable(GROUPS`,
      "packages/admin-installer/src/dsql-ddl.ts: deleteFrom(CLOUD_TABLES.appGroups",
      "packages/admin-installer/src/groups-of-one-person.ts: UPDATE${GROUPS}",
    ]);
    // Each statement sets the time, and only where none is set.
    expect(DELETE_GROUPS_OF_ONE_PERSON).toMatch(
      /^UPDATE platform\.app_groups SET deleted_at_ms = \$2 WHERE owner_user_id = \$1 AND deleted_at_ms IS NULL AND /,
    );
    const text = code(`${CDS}/app-groups.ts`);
    const [, statement] = /updateTable\(GROUPS\)([\s\S]*?)\.compile\(\)/.exec(text)!;
    expect(statement!.replace(/\s+/g, "")).toBe(
      '.set({deleted_at_ms:now}).where("app_id","=",appId).where("id","=",groupId).where("deleted_at_ms","is",null)',
    );
    // A new group never takes the place of a deleted one.
    expect(text.match(/insertInto\(GROUPS\)/g)).toHaveLength(1);
    expect(text).toMatch(/insertInto\(GROUPS\)[\s\S]*?\["app_id", "id"\]\)\.doNothing\(\)/);
  });

  it("and no other file names the table under a name that this search misses", () => {
    const files = FILES.filter((file) => NAMES_GROUPS.test(code(file)));
    expect(files.sort()).toEqual(
      [
        "e2e-aws/src/group-steps.ts",
        "packages/admin-installer/scripts/clear-user-cloud-data.ts",
        `${CDS}/app-groups.ts`,
        `${CDS}/deleted-group-files.ts`,
        "packages/admin-installer/src/dsql-ddl.ts",
        "packages/admin-installer/src/dsql-migrations/0013_app_groups.ts",
        "packages/admin-installer/src/dsql-migrations/migrations.ts",
        "packages/admin-installer/src/groups-of-one-person.ts",
        "packages/protocol-primitives/src/storage/stored-names.ts",
      ].sort(),
    );
  });

  it("and the search sees each spelling", () => {
    for (const text of [
      "db.updateTable(GROUPS).set({ deleted_at_ms: null })",
      "db.deleteFrom(CLOUD_TABLES.appGroups)",
      "`UPDATE platform.app_groups SET deleted_at_ms = NULL`",
      "`delete from ${CLOUD_TABLES.appGroups} WHERE id = $1`",
      "'TRUNCATE platform.app_groups'",
    ]) {
      expect(changes(text), text).toHaveLength(1);
      if (!text.includes("GROUPS")) expect(NAMES_GROUPS.test(text), text).toBe(true);
    }
  });
});

describe("the removal of all files of a group", () => {
  it("has one caller, which reads the record of the group", () => {
    const callers = FILES.filter((file) => /\.removeAll\(/.test(code(file)));
    expect(callers).toEqual([`${CDS}/deleted-group-files.ts`]);
    // Nothing else may pass this method a list of its own.
    const removers = FILES.filter((file) => /\bremoveFilesOfDeletedGroups\(/.test(code(file)));
    expect(removers.sort()).toEqual(
      [
        "packages/admin-installer/scripts/files-of-deleted-groups.ts",
        `${CDS}/app-shared-files.ts`,
        `${CDS}/deleted-group-files.ts`,
      ].sort(),
    );
  });
});
