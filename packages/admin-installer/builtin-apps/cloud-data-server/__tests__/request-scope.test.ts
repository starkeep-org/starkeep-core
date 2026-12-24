/**
 * The decision about one request (STA-460): the order of its questions, each
 * reason, and what a misuse of each trusted fact becomes. How long an account's
 * apps live, and what a failed read means, stay in `account-apps.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import {
  admit,
  asksFor,
  decide,
  holdsCommonData,
  libraryOfStoredKey,
  type Caller,
} from "../src/request-scope.js";
import { __resetAccountAppsForTests } from "../src/account-apps.js";
import { ACCOUNT_APPS, FakeDsql, onlyApps } from "./fake-dsql.js";

const NO_COMMON_DATA = {
  status: 403,
  message: "This account has no common data on this cloud",
  code: "NO_COMMON_DATA",
};
const NOT_ALLOWED = {
  status: 403,
  message: "This account cannot use Planner on this cloud.",
  code: "APP_NOT_ALLOWED",
};
const UNAVAILABLE = {
  status: 503,
  message: "The cloud could not check this account's apps. Try again.",
  code: "ACCOUNT_APPS_UNAVAILABLE",
};

let db: FakeDsql;
const open = (): Promise<DatabaseClient> => db.createClient({ hostname: "x", region: "x" });
const never = () => new Promise<DatabaseClient>(() => {});
const caller = (over: Partial<Caller> = {}): Caller => ({
  personId: "u1",
  commonData: true,
  asks: "common-data",
  app: "planner",
  ...over,
});

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  db = new FakeDsql()
    .on(ACCOUNT_APPS, onlyApps("planner"))
    .on(/^select "name" from "platform"\."app_registry"/, [{ name: "Planner" }]);
});

/** The account's list lacks the app. */
const limited = () => {
  db = new FakeDsql()
    .on(ACCOUNT_APPS, onlyApps("photos"))
    .on(/^select "name" from "platform"\."app_registry"/, [{ name: "Planner" }]);
};
/** The cloud cannot read the account's list. */
const unreadable = () => {
  db = new FakeDsql().on(ACCOUNT_APPS, () => {
    throw new Error("too many connections");
  });
};

describe("a request that passes", () => {
  it("gets the app, the person and the person's own library", async () => {
    const scope = {
      appId: "planner",
      personId: "u1",
      libraryId: "u1",
      commonData: true,
      reaches: "own",
    };
    expect(await decide(caller(), open)).toEqual({ ok: true, scope });
    expect(await admit(caller(), open)).toEqual({ ok: true, scope });
  });

  it("gets the app that the rest of the proof names", async () => {
    const answer = await decide(caller({ app: async () => "planner" }), open);
    expect(answer).toMatchObject({ ok: true, scope: { appId: "planner" } });
  });

  it("passes without groups at a door that does not check common data", async () => {
    expect(await decide(caller({ commonData: "unchecked" }), open)).toMatchObject({ ok: true });
  });

  it("passes for Drive, and asks the database nothing", async () => {
    limited();
    expect(await decide(caller({ app: "starkeep-drive" }), open)).toMatchObject({ ok: true });
    expect(db.log).toEqual([]);
  });
});

describe("the order of the questions", () => {
  it("answers about common data before it proves the app or reads anything (ACCESS-512, ACCESS-513)", async () => {
    limited();
    const app = vi.fn(async () => "planner");
    const refused = caller({ commonData: false, app, personId: "not/an/id" });
    expect(await decide(refused, open)).toEqual({ ok: false, reason: "no-common-data" });
    expect(await admit(refused, open)).toEqual({
      ok: false,
      reason: "no-common-data",
      ...NO_COMMON_DATA,
    });
    expect(app).not.toHaveBeenCalled();
    expect(db.log).toEqual([]);
  });

  it.each(["", "a/b", "..", "u.1", "x".repeat(65)])(
    "refuses the person's ID %j before it proves the app",
    async (personId) => {
      const app = vi.fn(async () => "planner");
      expect(await admit(caller({ personId, app }), open)).toEqual({
        ok: false,
        reason: "caller",
        status: 401,
        message: "This request names no user",
      });
      expect(app).not.toHaveBeenCalled();
      expect(db.log).toEqual([]);
    },
  );

  it("passes a refusal of the proof on, and asks nothing about the account's apps", async () => {
    const refusal = { status: 401, message: "Unknown key for this session" };
    const refused = caller({ app: async () => refusal });
    expect(await decide(refused, open)).toEqual({ ok: false, reason: "caller", refusal });
    expect(await admit(refused, open)).toEqual({ ok: false, reason: "caller", ...refusal });
    expect(db.log).toEqual([]);
  });

  it("answers nothing when the proof throws", async () => {
    const broken = caller({
      app: async () => {
        throw new Error("the key store is down");
      },
    });
    await expect(decide(broken, open)).rejects.toThrow("the key store is down");
    await expect(admit(broken, open)).rejects.toThrow("the key store is down");
    expect(db.log).toEqual([]);
  });
});

describe("the account's apps", () => {
  it("refuse an app that the list lacks, by the app's name", async () => {
    limited();
    expect(await admit(caller(), open)).toEqual({
      ok: false,
      reason: "app-not-allowed",
      ...NOT_ALLOWED,
    });
  });

  it("cost a door that writes its own answer no read of the app's name", async () => {
    limited();
    expect(await decide(caller(), open)).toEqual({
      ok: false,
      reason: "app-not-allowed",
      appId: "planner",
    });
    expect(db.log).toHaveLength(1);
  });

  it.each(["Planner", "planner ", "PLANNER"])(
    "refuse the app %j in another spelling",
    async (app) => {
      expect(await decide(caller({ app }), open)).toMatchObject({ reason: "app-not-allowed" });
    },
  );

  it("never count as a yes while nobody can read them", async () => {
    unreadable();
    expect(await decide(caller(), open)).toEqual({ ok: false, reason: "unavailable" });
    expect(await admit(caller(), open)).toEqual({
      ok: false,
      reason: "unavailable",
      ...UNAVAILABLE,
    });
  });
});

describe("an account without common data", () => {
  const ALL_APPS = [{ all_apps: true, app_id: null }];
  const EMPTY_LIST = [{ all_apps: false, app_id: null }];
  const stored = (rows: Record<string, unknown>[]) => {
    __resetAccountAppsForTests();
    db = new FakeDsql()
      .on(ACCOUNT_APPS, rows)
      .on(/^select "name" from "platform"\."app_registry"/, [{ name: "Planner" }]);
  };
  const without = (over: Partial<Caller> = {}) =>
    caller({ commonData: false, asks: "app", ...over });

  // The table of the rule. The groups say nothing else about apps, so an admin
  // is an account like any other.
  it.each([
    ["no stored choice", [], true, false],
    ["all apps", ALL_APPS, true, false],
    ["a list with the app", onlyApps("planner"), true, true],
    ["a list without the app", onlyApps("photos"), false, false],
    ["an empty list", EMPTY_LIST, false, false],
  ])(
    "with %s: with common data %s, without it %s",
    async (_choice, rows, withData, withoutData) => {
      for (const groups of [[], ["starkeep-admins"]]) {
        stored(rows);
        const holder = caller({
          commonData: holdsCommonData([...groups, "starkeep-users"]),
          asks: "app",
        });
        expect((await decide(holder, open)).ok).toBe(withData);
        stored(rows);
        const other = without({ commonData: holdsCommonData(groups) });
        expect((await decide(other, open)).ok).toBe(withoutData);
      }
    },
  );

  // The choices that an account can bring from an older cloud.
  it("gains no app through the update, with no stored choice or all apps (ACCESS-525)", async () => {
    for (const rows of [[], ALL_APPS]) {
      stored(rows);
      expect(await decide(without(), open)).toMatchObject({ reason: "app-not-allowed" });
    }
  });

  it("gets the listed app back through the update, and no other (ACCESS-526)", async () => {
    stored(onlyApps("planner"));
    expect((await decide(without(), open)).ok).toBe(true);
    expect(await decide(without({ app: "photos" }), open)).toMatchObject({
      reason: "app-not-allowed",
    });
  });

  it("gets a scope that reaches no common data", async () => {
    expect(await decide(without(), open)).toEqual({
      ok: true,
      scope: {
        appId: "planner",
        personId: "u1",
        libraryId: "u1",
        commonData: false,
        reaches: "own",
      },
    });
  });

  it("reads the app's sentence for an app that nobody chose", async () => {
    stored([]);
    expect(await admit(without(), open)).toEqual({
      ok: false,
      reason: "app-not-allowed",
      ...NOT_ALLOWED,
    });
  });

  it("never uses Drive, also when a list names it", async () => {
    stored(onlyApps("starkeep-drive"));
    expect(await decide(without({ app: "starkeep-drive" }), open)).toMatchObject({
      reason: "app-not-allowed",
    });
  });

  it("gets no app while nobody can read its list", async () => {
    unreadable();
    expect(await decide(without(), open)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("gets a verdict of its own token from a choice in memory", async () => {
    stored(ALL_APPS);
    const holder = caller({ asks: "app" });
    expect(await decide(holder, open)).toMatchObject({ ok: true });
    expect(await decide(without(), open)).toMatchObject({ reason: "app-not-allowed" });
    expect(await decide(holder, open)).toMatchObject({ ok: true });
    expect(db.log).toHaveLength(1);
  });

  it.each([undefined, null, "", "App", "common data"])(
    "is refused when the door states the question as %j",
    async (asks) => {
      const odd = without({ asks: asks as unknown as Caller["asks"] });
      expect(await decide(odd, open)).toEqual({ ok: false, reason: "no-common-data" });
      expect(db.log).toEqual([]);
    },
  );
});

describe("a door that leaves common data unasked", () => {
  it.each([
    ["app", false],
    ["common-data", true],
    [undefined, false],
  ])("opens common data for the question %j: %s", async (asks, commonData) => {
    const unasked = caller({ commonData: "unchecked", asks: asks as Caller["asks"] });
    expect(await decide(unasked, open)).toMatchObject({ ok: true, scope: { commonData } });
  });

  it("counts all apps, because nobody asked for the groups", async () => {
    db = new FakeDsql().on(ACCOUNT_APPS, []);
    const unasked = caller({ commonData: "unchecked", asks: "app" });
    expect(await decide(unasked, open)).toMatchObject({ ok: true });
  });
});

describe("what a route asks for", () => {
  it.each([
    "/sync/exchange",
    "/data/access",
    "/browser/keys",
    "/jobs",
    "/jobs/digest/run",
    "/vault",
    "/vault/feed",
    "/app-data/db/tasks",
    "/app-data/files",
    "/files/presign",
    "/files/some/key/stat",
  ])("%s asks for the app on its own channel, and for common data on Drive's", (subPath) => {
    expect(asksFor("planner", subPath)).toBe("app");
    expect(asksFor("starkeep-drive", subPath)).toBe("common-data");
  });

  it.each(["/deployment/settings", "/push/ticket"])("%s asks for the app anywhere", (subPath) => {
    expect(asksFor("planner", subPath)).toBe("app");
    expect(asksFor("starkeep-drive", subPath)).toBe("app");
  });

  it.each([
    "",
    "/",
    "/health",
    "/data/records",
    "/data/types",
    "/data/label-keys",
    "/data/a-new-route",
    "/a-new-route",
    // The listed routes in another spelling.
    "/data/access/",
    "/DATA/access",
    "/data//access",
    "/data/access/records",
    "/files",
    "/app-data",
    "/jobsx",
    "/vaults/feed",
    "/sync/exchange/",
    "/Sync/exchange",
    "/deployment/settings/",
    "/push/tickets",
    "files/x",
    " /files/x",
  ])("%j asks for common data", (subPath) => {
    expect(asksFor("planner", subPath)).toBe("common-data");
  });
});

describe("the options", () => {
  it("give up on a read after waitMs", async () => {
    expect(await decide(caller(), never, { waitMs: 5 })).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  it("give up on the app's name after waitMs, and still refuse", async () => {
    limited();
    let asked = 0;
    const slowName = () => (++asked === 1 ? open() : never());
    expect(await admit(caller({ app: "notes" }), slowName, { waitMs: 5 })).toMatchObject({
      status: 403,
      message: "This account cannot use notes on this cloud.",
    });
  });

  it("read the apps again before a refusal from memory with confirmRefusal", async () => {
    limited();
    expect(await decide(caller(), open)).toMatchObject({ reason: "app-not-allowed" });
    db = new FakeDsql().on(ACCOUNT_APPS, onlyApps("planner"));
    expect(await decide(caller(), open)).toMatchObject({ reason: "app-not-allowed" });
    expect(await decide(caller(), open, { confirmRefusal: true })).toMatchObject({ ok: true });
  });
});

describe("common data", () => {
  it.each([
    [["starkeep-users"], true],
    [["starkeep-admins", "starkeep-users"], true],
    [["starkeep-admins"], false],
    [[], false],
    [["Starkeep-Users"], false],
    [["starkeep-users "], false],
  ])("the groups %j hold it: %s", (groups, holds) => {
    expect(holdsCommonData(groups)).toBe(holds);
  });

  // A value that no type allows, such as a field that a stand-in or an old
  // cache entry lacks.
  it.each([undefined, null, "", "Unchecked", 1])("counts %j as no", async (commonData) => {
    const odd = caller({ commonData: commonData as unknown as boolean });
    expect(await admit(odd, open)).toEqual({
      ok: false,
      reason: "no-common-data",
      ...NO_COMMON_DATA,
    });
    expect(db.log).toEqual([]);
  });
});

describe("the library of a stored key", () => {
  it.each([
    ["common-data/u1/image/ab/abc", "u1"],
    ["apps/photos/u1/syncable/files/x", "u1"],
    ["common-data/image", null],
    ["common-data/u.1/image/ab/abc", null],
    ["inventory/x/manifest.checksum", null],
    ["", null],
  ])("%j names %j", (key, library) => {
    expect(libraryOfStoredKey(key)).toBe(library);
  });
});
