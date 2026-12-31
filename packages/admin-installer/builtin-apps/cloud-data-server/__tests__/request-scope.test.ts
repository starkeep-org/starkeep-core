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
  computerAsksFor,
  decide,
  holdsCommonData,
  libraryOfStoredKey,
  type Caller,
} from "../src/request-scope.js";
import { __resetAccountAppsForTests } from "../src/account-apps.js";
import { __resetLibraryViewsForTests } from "../src/library-views.js";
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

describe("what a computer's request asks for", () => {
  const ABOUT_THE_ACCOUNT = ["/deployment/settings", "/push/ticket", "/account"];

  it.each(ABOUT_THE_ACCOUNT)("%s asks about the account on Drive's channel alone", (subPath) => {
    expect(computerAsksFor("starkeep-drive", subPath)).toBe("account");
    expect(computerAsksFor("planner", subPath)).toBe(asksFor("planner", subPath));
    expect(asksFor("starkeep-drive", subPath)).not.toBe("account");
  });

  it.each([
    "/sync/exchange",
    "/data/records",
    "/data/types",
    "/data/public-shares",
    "/files/presign",
    "/files/some/key/stat",
    "/health",
    "/a-new-route",
    // The three routes in another spelling.
    "/account/",
    "/Account",
    "/account/apps",
    "/deployment/settings/",
    "//push/ticket",
    "",
  ])("%j asks for common data on Drive's channel", (subPath) => {
    expect(computerAsksFor("starkeep-drive", subPath)).toBe("common-data");
    expect(computerAsksFor("planner", subPath)).toBe(asksFor("planner", subPath));
  });

  it.each(["Starkeep-Drive", "starkeep-drive ", "", "drive"])(
    "the channel %j is not Drive's",
    (channel) => {
      expect(computerAsksFor(channel, "/account")).toBe("common-data");
    },
  );
});

describe("a request about the account (STA-634)", () => {
  const about = (over: Partial<Caller> = {}) =>
    caller({ asks: "account", app: "starkeep-drive", ...over });

  it("gets the person and no app, library or right, and asks the database nothing", async () => {
    for (const commonData of [true, false]) {
      expect(await decide(about({ commonData }), open)).toEqual({
        ok: true,
        scope: { personId: "u1", commonData, reaches: "account" },
      });
    }
    expect(db.log).toEqual([]);
  });

  it("costs an account with common data no more reads than the question about common data", async () => {
    for (const subPath of ["/deployment/settings", "/push/ticket", "/account"]) {
      const reads = [];
      for (const asks of [
        asksFor("starkeep-drive", subPath),
        computerAsksFor("starkeep-drive", subPath),
      ]) {
        __resetAccountAppsForTests();
        db = new FakeDsql();
        expect(await decide(about({ asks, commonData: true }), open)).toMatchObject({ ok: true });
        reads.push(db.log.length);
      }
      expect(reads, subPath).toEqual([0, 0]);
    }
  });

  it("holds common data only by a clear yes", async () => {
    for (const odd of ["unchecked", undefined, null, 1, "true"]) {
      const commonData = odd as unknown as boolean;
      expect(await decide(about({ commonData }), open)).toMatchObject({
        scope: { commonData: false },
      });
    }
  });

  it.each([
    ["on an app's channel", { app: "planner" }],
    ["on Drive's channel in another spelling", { app: "Starkeep-Drive" }],
    ["through a view", { reaches: { kind: "view", id: "v" } }],
    ["in a set", { reaches: { kind: "set", id: "set-everyone" } }],
  ] as const)("is refused %s", async (_name, over) => {
    expect(await admit(about(over), open)).toMatchObject({ ok: false, status: 404 });
    expect(db.log).toEqual([]);
  });

  it("still needs a person's ID and the rest of the proof", async () => {
    expect(await decide(about({ personId: "../u2" }), open)).toMatchObject({ reason: "caller" });
    const refusal = { status: 401, message: "no such key" };
    expect(await decide(about({ app: async () => refusal }), open)).toEqual({
      ok: false,
      reason: "caller",
      refusal,
    });
  });
});

describe("a caller that ends its copy when the app is gone (ACCESS-1149)", () => {
  const answer = async (rows: Record<string, unknown>[], over: Partial<Caller>) => {
    __resetAccountAppsForTests();
    db = new FakeDsql()
      .on(ACCOUNT_APPS, rows)
      .on(/^select "name" from "platform"\."app_registry"/, [{ name: "Planner" }]);
    const decision = await decide(caller({ asks: "app", commonData: false, ...over }), open);
    return decision.ok ? "ok" : decision.reason;
  };
  const ALL_APPS = [{ all_apps: true, app_id: null }];

  it("hears about common data while the choice is every app, and about the app after a list", async () => {
    const computer = { endsCopyWithoutApp: true };
    expect(await answer(ALL_APPS, computer)).toBe("no-common-data");
    expect(await answer([], computer)).toBe("no-common-data");
    expect(await answer(onlyApps("photos"), computer)).toBe("app-not-allowed");
    expect(await answer(onlyApps(), computer)).toBe("app-not-allowed");
    expect(await answer(onlyApps("planner"), computer)).toBe("ok");
  });

  it("gets the same answer about the shared entries, which it asks for after the admission", async () => {
    const reaches = { kind: "set", id: "set-everyone" } as const;
    expect(await answer(ALL_APPS, { endsCopyWithoutApp: true, reaches })).toBe("no-common-data");
  });

  it("changes nothing for the other callers", async () => {
    expect(await answer(ALL_APPS, {})).toBe("app-not-allowed");
    expect(await answer([], {})).toBe("app-not-allowed");
  });
});

// The rule once more, in the plainest words, over every combination of its facts.
describe("the decision against a second version of the rule", () => {
  const CHOICES = {
    "every app": [{ all_apps: true, app_id: null }],
    "no row": [],
    "the app": onlyApps("planner"),
    "another app": onlyApps("photos"),
    Drive: onlyApps("starkeep-drive"),
    "no app": onlyApps(),
  };
  type Choice = keyof typeof CHOICES;
  const DRIVE = "starkeep-drive";

  function rule(q: {
    commonData: boolean;
    asks: Caller["asks"];
    app: string;
    choice: Choice;
    computer: boolean;
  }): string {
    if (q.asks === "account") return q.app === DRIVE ? "account" : "no-set";
    if (q.asks === "common-data" && !q.commonData) return "no-common-data";
    if (q.app === DRIVE) return q.commonData ? "own" : "app-not-allowed";
    if (q.choice === "the app") return "own";
    if (q.choice === "every app" || q.choice === "no row") {
      if (q.commonData) return "own";
      return q.computer ? "no-common-data" : "app-not-allowed";
    }
    return "app-not-allowed";
  }

  it("agrees for every door, question, group, list and channel", async () => {
    let compared = 0;
    for (const commonData of [true, false])
      for (const asks of ["app", "common-data", "account"] as const)
        for (const app of ["planner", DRIVE])
          for (const choice of Object.keys(CHOICES) as Choice[])
            for (const computer of [true, false]) {
              __resetAccountAppsForTests();
              db = new FakeDsql().on(ACCOUNT_APPS, CHOICES[choice]);
              const decision = await decide(
                caller({ commonData, asks, app, endsCopyWithoutApp: computer }),
                open,
              );
              const q = { commonData, asks, app, choice, computer };
              expect(
                decision.ok ? decision.scope.reaches : decision.reason,
                JSON.stringify(q),
              ).toBe(rule(q));
              if (decision.ok) expect(decision.scope.commonData).toBe(commonData);
              compared += 1;
            }
    expect(compared).toBe(144);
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

describe("a request through a view of another person's library", () => {
  const ID = "11111111-1111-4111-8111-111111111111";
  const NO_VIEW = { status: 404, message: "There is no such view", code: "NO_LIBRARY_VIEW" };
  const MANIFEST = JSON.stringify({
    infraRequirements: {
      fileAccess: [{ types: ["image/jpeg"], access: "read" }],
      libraryViews: { labelKeys: ["album"] },
    },
  });
  /** Who may use Planner, and whose list the cloud cannot read. */
  let allowed: string[];
  let broken: string[];
  let owner: string;
  const viewing = (over: Partial<Caller> = {}) =>
    caller({ reaches: { kind: "view", id: ID }, ...over });

  beforeEach(() => {
    __resetAccountAppsForTests();
    __resetLibraryViewsForTests();
    allowed = ["u1", "u2"];
    broken = [];
    owner = "u2";
    db = new FakeDsql()
      .on(ACCOUNT_APPS, ({ values }) => {
        if (broken.some((id) => values.includes(id))) throw new Error("too many connections");
        const may = allowed.some((id) => values.includes(id));
        return onlyApps(...(may ? ["planner"] : ["photos"]));
      })
      .on(/^select "name" from "platform"\."app_registry"/, [{ name: "Planner" }])
      .on(/from "platform"\."library_views"/, () => [
        {
          id: ID,
          owner_user_id: owner,
          viewer_user_id: "u1",
          app_id: "planner",
          manifest: MANIFEST,
        },
      ]);
  });

  it("gets the owner's library with the list that the app offers", async () => {
    const scope = {
      appId: "planner",
      personId: "u1",
      libraryId: "u2",
      commonData: true,
      reaches: "view",
      opens: { categories: ["image"], labelKeys: ["album"], tables: [] },
    };
    expect(await decide(viewing(), open)).toEqual({ ok: true, scope });
  });

  it("is refused while the owner may not use the app, with the answer of an unknown view (ACCESS-601)", async () => {
    allowed = ["u1"];
    expect(await admit(viewing(), open)).toEqual({ ok: false, reason: "no-view", ...NO_VIEW });
    const unknown = viewing({
      reaches: { kind: "view", id: ID.replace("1", "2") },
    });
    expect(await admit(unknown, open)).toEqual({ ok: false, reason: "no-view", ...NO_VIEW });
  });

  it("is refused for the viewer first, and then asks nothing about the view", async () => {
    allowed = ["u2"];
    expect(await admit(viewing(), open)).toMatchObject({
      reason: "app-not-allowed",
      ...NOT_ALLOWED,
    });
    expect(await admit(viewing({ commonData: false }), open)).toMatchObject(NO_COMMON_DATA);
    expect(db.calls(/library_views/)).toEqual([]);
  });

  it("answers 503 while the cloud cannot tell, about the view or about its owner", async () => {
    broken = ["u2"];
    const unavailable = { ok: false, reason: "views-unavailable", status: 503 };
    expect(await admit(viewing(), open)).toMatchObject(unavailable);
    __resetLibraryViewsForTests();
    db = new FakeDsql().on(ACCOUNT_APPS, onlyApps("planner")).on(/library_views/, () => {
      throw new Error("too many connections");
    });
    expect(await admit(viewing(), open)).toMatchObject(unavailable);
  });

  it("is refused where the door did not check the viewer's common data", async () => {
    for (const over of [{ commonData: "unchecked" }, { asks: "app-only" }] as const) {
      const answer = await decide(viewing(over as Partial<Caller>), open);
      expect(answer, JSON.stringify(over)).toEqual({ ok: false, reason: "no-view" });
    }
    expect(db.calls(/library_views/)).toEqual([]);
  });

  it.each(["", "a/b", "../u3", "*"])("is refused for the stored owner %j", async (stored) => {
    owner = stored;
    expect(await decide(viewing(), open)).toEqual({ ok: false, reason: "no-view" });
  });
});

describe("a request for the entries that all users of an app keep together (STA-463)", () => {
  const setCaller = (over: Partial<Caller> = {}) =>
    caller({ asks: "app", reaches: { kind: "set", id: "set-everyone" }, ...over });
  const NO_SET = { ok: false, reason: "no-set", status: 404, message: "Not found" };

  it("gets the set, with the person beside it and no common data", async () => {
    for (const commonData of [true, false]) {
      expect(await admit(setCaller({ commonData }), open)).toEqual({
        ok: true,
        scope: {
          appId: "planner",
          personId: "u1",
          libraryId: "set-everyone",
          commonData: false,
          reaches: "set",
          mayDeleteAny: false,
        },
      });
    }
  });

  it("carries the admin's right only from a door that names an admin", async () => {
    for (const [admin, mayDeleteAny] of [
      [true, true],
      [false, false],
      [undefined, false],
      ["yes" as unknown as boolean, false],
    ] as const) {
      expect(await admit(setCaller({ admin }), open)).toMatchObject({ scope: { mayDeleteAny } });
    }
  });

  it.each(["", "u1", "u2", "set-everyone2", "SET-EVERYONE", "set-1234"])(
    "gets a 404 for the set %j",
    async (id) => {
      expect(await admit(setCaller({ reaches: { kind: "set", id } }), open)).toEqual(NO_SET);
    },
  );

  it("gets a 404 when it asks for common data", async () => {
    expect(await admit(setCaller({ asks: "common-data" }), open)).toEqual(NO_SET);
  });

  it("asks about the account's apps first", async () => {
    limited();
    expect(await admit(setCaller(), open)).toMatchObject(NOT_ALLOWED);
    const unknown = setCaller({ reaches: { kind: "set", id: "set-1234" } });
    expect(await admit(unknown, open)).toMatchObject(NOT_ALLOWED);
  });

  it("answers 503 while nobody can read the account's apps", async () => {
    unreadable();
    expect(await admit(setCaller(), open)).toMatchObject(UNAVAILABLE);
  });
});
