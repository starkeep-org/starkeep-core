import { validateManifest } from "@starkeep/admin-manifest";
import { cloudAppTableName, sharedTableStoredAs } from "@starkeep/protocol-primitives";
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
  upgrades: [
    "0006_field_hlcs",
    "0009_account_names",
    "0010_app_shared_data",
    "0013_app_groups",
    "0014_app_group_files",
  ],
  ...over,
});
const refusal = (personal: string[], over?: Partial<CloudTableState>, appId = "planner") =>
  appTablesRefusal({ appId, stackPrefix: "sktest", personal, shared: [] }, state(over));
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

  it("counts the table for the files that all users keep together (STA-463)", () => {
    const tables = tablesOfApp({ tables: [], files: false }, true);
    expect(tables).toHaveLength(3);
    expect(refusal(tables, { tableCount: 998 })).toContain("planner needs 3.");
    expect(refusal(tables, { tableCount: 997 })).toBeNull();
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

describe("an install with tables that all users of the app keep together (STA-463)", () => {
  const app = (personal: string[], shared: string[], groups: string[] = []) => ({
    appId: "planner",
    stackPrefix: "sktest",
    personal,
    shared,
    groups,
  });
  const own = (name: string, writers = ["sktest_app_planner"]) => ({ name, writers });

  it("refuses to turn a stored table from personal to shared, or back (APP-LIFE-640)", () => {
    const personal = state({ appTables: [own("planner__notes")] });
    expect(appTablesRefusal(app(["notes"], []), personal)).toBeNull();
    expect(appTablesRefusal(app([], ["notes"]), personal)).toBe(
      "The cloud already holds planner's table notes, where each row belongs to one person, " +
        "so it cannot become a shared table. Give the new table another name.",
    );
    const shared = state({ appTables: [own("planner___starkeep_set_notes")] });
    expect(appTablesRefusal(app([], ["notes"]), shared)).toBeNull();
    expect(appTablesRefusal(app(["notes"], []), shared)).toBe(
      "The cloud already holds planner's table notes, where all users of the app keep its rows " +
        "together, so it cannot become a personal table. Give the new table another name.",
    );
  });

  it.each([
    ["a personal table", "planner__notes", app(["notes"], [])],
    ["a shared table of all users", "planner___starkeep_set_notes", app([], ["notes"])],
    ["a shared table with groups", "planner___starkeep_group_notes", app([], [], ["notes"])],
  ])("refuses to turn %s into any other kind (APP-LIFE-640)", (_kind, name, same) => {
    const held = state({ appTables: [own(name)] });
    for (const next of [app(["notes"], []), app([], ["notes"]), app([], [], ["notes"])]) {
      const refusal = appTablesRefusal(next, held);
      if (JSON.stringify(next) === JSON.stringify(same)) expect(refusal).toBeNull();
      else expect(refusal).toMatch(/^The cloud already holds planner's table notes, where /);
    }
  });

  it("names the upgrade that groups wait for, and lets an app without groups in", () => {
    const behind = state({
      upgrades: ["0006_field_hlcs", "0009_account_names", "0010_app_shared_data"],
    });
    expect(appTablesRefusal(app([], [], ["tasks"]), behind)).toContain("(0013_app_groups)");
    expect(appTablesRefusal(app([], ["labels"]), behind)).toBeNull();
  });

  it("names the upgrade that files in groups wait for, and lets an app with groups alone in", () => {
    const { upgrades } = state({});
    const behind = state({ upgrades: upgrades.filter((id) => id !== "0014_app_group_files") });
    const withGroups = app([], [], ["tasks"]);
    expect(appTablesRefusal({ ...withGroups, groupFiles: true }, behind)).toContain(
      "(0014_app_group_files)",
    );
    expect(appTablesRefusal(withGroups, behind)).toBeNull();
    expect(appTablesRefusal({ ...withGroups, groupFiles: true }, state({}))).toBeNull();
  });

  it("counts a table that an install left without its rights, and no table of another app", () => {
    const refusal = (writers: string[]) =>
      appTablesRefusal(app([], ["notes"]), state({ appTables: [own("planner__notes", writers)] }));
    expect(refusal([])).toContain("table notes");
    expect(refusal(["sktest_app_other"])).toBeNull();
  });

  it("names the upgrades that the cloud waits for, and lets every other app in", () => {
    const behind = state({ upgrades: ["0009_account_names"] });
    expect(appTablesRefusal(app(["drafts"], ["todos"]), behind)).toBe(
      "planner has data that all its users keep together, and the cloud database needs an upgrade " +
        "for it (0006_field_hlcs, 0010_app_shared_data). Run `starkeep update --platform`, then " +
        "install planner again.",
    );
    expect(appTablesRefusal(app(["drafts"], []), behind)).toBeNull();
  });

  it("counts the shared tables in the room and in the length of a name", () => {
    expect(appTablesRefusal(app(["a"], ["b", "c"]), state({ tableCount: 998 }))).toContain(
      "planner needs 3.",
    );
    expect(appTablesRefusal(app([], ["n".repeat(40)]), state())).toBeNull();
    expect(appTablesRefusal(app([], ["n".repeat(41)]), state())).toContain("a name too long");
    expect(appTablesRefusal(app([], [], ["n".repeat(38)]), state())).toBeNull();
    expect(appTablesRefusal(app([], [], ["n".repeat(39)]), state())).toContain("a name too long");
  });
});

describe("the names of any two apps' tables", () => {
  /** A repeatable row of numbers, so that a failure can run again. */
  const numbers = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
  /** Pieces that bring the names of two tables as close together as they can come. */
  const IDS = ["a", "b", "starkeep-set", "-", "--"];
  const NAMES = ["a", "b", "b___starkeep_set_", "_starkeep_set_", "_starkeep_group_", "_", "__"];

  it("never meet inside one app, and never pass the install when two apps share one (STA-463)", () => {
    const next = numbers(463);
    const word = (pieces: string[]) =>
      Array.from(
        { length: 1 + Math.floor(next() * 4) },
        () => pieces[Math.floor(next() * pieces.length)],
      ).join("");
    const table = (name: string) => ({
      name,
      columns: [{ name: "id", type: "text", primaryKey: true, notNull: true }],
    });
    const randomApp = () => {
      const [id, personal, shared, grouped] = [word(IDS), word(NAMES), word(NAMES), word(NAMES)];
      const { valid } = validateManifest({
        id,
        name: id,
        version: "1.0.0",
        tier: "official",
        protocolMinVersion: "1.9.0",
        targets: ["cloud"],
        infraRequirements: {
          appSpecificSyncable: { tables: [table(personal)] },
          appSharedData: {
            tables: [
              { ...table(shared), changeBy: "author" },
              { ...table(grouped), changeBy: "author", in: "groups" },
            ],
          },
        },
      });
      const tables = tablesOfApp({ tables: [{ name: personal }], files: true });
      return valid ? { appId: id, personal: tables, shared: [shared], groups: [grouped] } : null;
    };
    const stored = (app: NonNullable<ReturnType<typeof randomApp>>) => [
      ...app.personal,
      ...app.shared.map((name) => sharedTableStoredAs(name)),
      ...app.groups.map((name) => sharedTableStoredAs(name, "groups")),
    ];
    type App = NonNullable<ReturnType<typeof randomApp>>;
    const holders = new Map<string, App>();
    const refusedTo = { personal: 0, shared: 0 };
    let valid = 0;
    for (let run = 0; run < 20_000; run += 1) {
      const app = randomApp();
      if (!app) continue;
      valid += 1;
      const names = stored(app).map((name) => cloudAppTableName(app.appId, name));
      expect(new Set(names).size, JSON.stringify(app)).toBe(names.length);
      const holder = names.map((name) => holders.get(name)).find((h) => h && h.appId !== app.appId);
      for (const name of names) if (!holders.has(name)) holders.set(name, app);
      if (!holder) continue;
      const role = `sktest_app_${holder.appId.replaceAll("-", "_")}`;
      const held = stored(holder).map((name) => cloudAppTableName(holder.appId, name));
      const installed = state({
        appIds: [holder.appId],
        appTables: held.map((name) => ({ name, writers: [role] })),
      });
      const refusal = appTablesRefusal({ ...app, stackPrefix: "sktest" }, installed);
      expect(refusal, JSON.stringify([holder, app])).toMatch(
        /has the same name as another app's|a name too long/,
      );
      const isShared = held.some(
        (name) => name.includes("___starkeep_set_") && names.includes(name),
      );
      refusedTo[isShared ? "shared" : "personal"] += 1;
    }
    expect(valid).toBeGreaterThan(500);
    expect(refusedTo.personal).toBeGreaterThan(0);
    expect(refusedTo.shared).toBeGreaterThan(0);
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
