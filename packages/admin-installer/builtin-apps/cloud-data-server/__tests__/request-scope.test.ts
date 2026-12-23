/**
 * The decision about one request (STA-460): the order of its questions, each
 * reason, and what a misuse of each trusted fact becomes. How long an account's
 * apps live, and what a failed read means, stay in `account-apps.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import {
  admit,
  decide,
  holdsCommonData,
  libraryOfStoredKey,
  refuseWithoutCommonData,
  type Caller,
} from "../src/request-scope.js";
import { ACCOUNT_APPS, FakeDsql, onlyApps } from "./fake-dsql.js";

const NO_COMMON_DATA = {
  status: 403,
  message: "This account has no common data on this cloud",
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
    const scope = { appId: "planner", personId: "u1", libraryId: "u1" };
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

  it("is a question of its own for a page that names no app", () => {
    expect(refuseWithoutCommonData(true)).toBeNull();
    expect(refuseWithoutCommonData(false)).toEqual(NO_COMMON_DATA);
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
