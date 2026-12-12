import { describe, expect, it } from "vitest";
import {
  appTableObjectName,
  appTablesRefusal,
  cloudAppTablesFrom,
  tablesOfApp,
  type CloudTableState,
} from "../src/cloud-app-tables";

const state = (over: Partial<CloudTableState> = {}): CloudTableState => ({
  tableCount: 40,
  appTables: [],
  appIds: [],
  ...over,
});
const refusal = (tables: string[], over?: Partial<CloudTableState>, appId = "planner") =>
  appTablesRefusal({ appId, stackPrefix: "sktest", tables }, state(over));
const many = (n: number) => Array.from({ length: n }, (_, i) => `t${i}`);

describe("an install that the cloud database cannot hold (R54)", () => {
  it("names the room that is left and what the app needs (APP-DATA-163)", () => {
    const tables = tablesOfApp({ tables: many(7).map((name) => ({ name })), files: true });
    expect(tables).toHaveLength(10);
    expect(refusal(tables, { tableCount: 995 })).toBe(
      "The cloud database has room for 5 more tables, and planner needs 10. Delete an uninstalled app's data first.",
    );
    expect(refusal(tables, { tableCount: 990 })).toBeNull();
    expect(refusal(["a", "b"], { tableCount: 999 })).toContain("has room for 1 more table,");
    expect(refusal(["a"], { tableCount: 1003 })).toContain("has room for 0 more tables,");
  });

  it("counts only the tables that the cloud lacks, so an app updates on a full cloud", () => {
    const own = (name: string) => ({ name: `planner__${name}`, writers: ["sktest_app_planner"] });
    const over = { tableCount: 999, appTables: many(9).map(own), appIds: ["planner"] };
    expect(refusal(many(10), over)).toBeNull();
    expect(refusal(many(11), over)).toContain("planner needs 2.");
  });

  it("names a table that the cloud cannot name (APP-DATA-164)", () => {
    expect(refusal(["n".repeat(54)])).toBeNull();
    expect(refusal(["n".repeat(60)])).toBe(
      `planner's table ${"n".repeat(60)} has a name too long for the cloud database.`,
    );
    expect(
      refusal(["daily__notes"], {
        appTables: [{ name: "planner__daily__notes", writers: ["sktest_app_planner__daily"] }],
      }),
    ).toBe("planner's table daily__notes has the same name as another app's in the cloud.");
  });

  // Every app gets the platform's own tables, whose names its developer never sees.
  it("names the app's ID when no table of the app can fit (APP-DATA-165)", () => {
    const tables = tablesOfApp({ tables: [{ name: "n" }], files: false });
    expect(refusal(tables, {}, "a".repeat(36))).toBeNull();
    expect(refusal(tables, {}, "a".repeat(37))).toBe(
      `The app ID ${"a".repeat(37)} is too long for the cloud, which allows 36 characters.`,
    );
  });

  it("refuses an app whose ID gives another app's table names, and lets the same app update", () => {
    expect(refusal(["notes"], { appIds: ["day-planner"] }, "day_planner")).toBe(
      "The cloud cannot hold day_planner beside day-planner, because it gives both the same table names.",
    );
    expect(
      refusal(["notes"], { appIds: ["day-planner", "day_planner"] }, "day_planner"),
    ).toBeNull();
  });

  it("goes on with a table that an install left without its rights", () => {
    expect(refusal(["notes"], { appTables: [{ name: "planner__notes", writers: [] }] })).toBeNull();
  });
});

describe("whose table it is", () => {
  it("is the role that may insert into it, as Postgres prints the rights", () => {
    expect(
      cloudAppTablesFrom([
        { name: "a", acl: "{admin=arwdDxt/admin,p_app_x=arwd/admin,=r/admin}" },
        { name: "b", acl: '{"\\"p-q\\"=arwd/admin",p_app_x=r/admin}' },
        { name: "c", acl: null },
      ]),
    ).toEqual([
      { name: "a", writers: ["admin", "p_app_x"] },
      { name: "b", writers: ["p-q"] },
      { name: "c", writers: [] },
    ]);
  });
});

describe("the names of an app table's keys and indexes", () => {
  it("hold a sign that no table's name holds, and stay apart when they are long", () => {
    expect(appTableObjectName("a__b", "user_id", "due")).toBe("a__b$user_id$due");
    const table = "t".repeat(60);
    const names = [["user_id", "updated_at"], ["user_id", "node_id", "updated_at"], ["pk"]].map(
      (parts) => appTableObjectName(table, ...parts),
    );
    expect(new Set(names).size).toBe(3);
    for (const name of names) {
      expect(name.length).toBeLessThanOrEqual(63);
      expect(name).toContain("$");
    }
  });
});
