/**
 * The broker's answer about one account and one app (STA-351): what the stored
 * rows mean, how long an answer lives, and what a failed read becomes. The
 * statements run on a real Postgres in `integration/account-apps.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DatabaseClient } from "@starkeep/storage-aurora-dsql";
import {
  ACCOUNT_APPS_TTL_MS,
  AccountAppsUnavailable,
  mayUseApp,
  type AccountAppCheckOptions,
  type OpenPlatformClient,
} from "../src/account-apps.js";
import { admit } from "../src/request-scope.js";

type Rows = Record<string, unknown>[];

/** What the database holds, or the error that its next reads meet, one per read. */
let rows: Rows;
let names: Rows;
let errors: Error[];
let reads: string[];
let opened: number;

const open = async (): Promise<DatabaseClient> => {
  opened += 1;
  return {
    async query(text) {
      reads.push(text);
      const error = errors.shift();
      if (error) throw error;
      return { rows: text.includes('"app_registry"') ? names : rows };
    },
    async end() {},
  };
};
/** The refusal of a member's request, or null. */
async function ask(
  appId = "planner",
  userId = "u1",
  openClient: OpenPlatformClient = open,
  options: AccountAppCheckOptions = {},
) {
  const caller = { personId: userId, commonData: true, asks: "app", app: appId } as const;
  const admission = await admit(caller, openClient, options);
  if (admission.ok) return null;
  const { status, message, code } = admission;
  return { status, message, code };
}

const REFUSED = {
  status: 403,
  message: "This account cannot use Planner on this cloud.",
  code: "APP_NOT_ALLOWED",
};
const UNAVAILABLE = {
  status: 503,
  message: "The cloud could not check this account's apps. Try again.",
  code: "ACCOUNT_APPS_UNAVAILABLE",
};
const row = (all_apps: unknown, app_id: string | null = null) => ({ all_apps, app_id });

beforeEach(() => {
  rows = [];
  names = [{ name: "Planner" }];
  errors = [];
  reads = [];
  opened = 0;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("an account's stored choice", () => {
  it.each([
    ["an account that nobody limited", [], null],
    ["an account with every app", [row(true)], null],
    ["an account with every app, beside a list from before", [row(true, "photos")], null],
    ["an account whose list names the app", [row(false, "photos"), row(false, "planner")], null],
    ["an account whose list lacks the app", [row(false, "photos")], REFUSED],
    ["an account with no apps", [row(false)], REFUSED],
  ])("%s", async (_, stored, answer) => {
    rows = stored;
    expect(await ask()).toEqual(answer);
  });

  it("never limits Drive, and asks nothing about it", async () => {
    rows = [row(false)];
    expect(await ask("starkeep-drive")).toBeNull();
    expect(opened).toBe(0);
  });

  it("shows the app's ID when the registry holds no name, or does not answer", async () => {
    rows = [row(false)];
    names = [{ name: null }];
    expect((await ask())?.message).toBe("This account cannot use planner on this cloud.");
    // The refusal stands whatever becomes of the name.
    errors = [new Error("Connection terminated")];
    expect(await ask("photos")).toMatchObject({
      status: 403,
      message: "This account cannot use photos on this cloud.",
    });
  });
});

describe("how long an answer lives", () => {
  it("serves one account's requests from one read for two minutes, and no longer", async () => {
    expect(await ask()).toBeNull();
    rows = [row(false)];
    vi.setSystemTime(Date.now() + ACCOUNT_APPS_TTL_MS - 1);
    expect(await ask("photos")).toBeNull();
    expect(reads).toHaveLength(1);
    vi.setSystemTime(Date.now() + 1);
    expect(await ask()).toEqual(REFUSED);
  });

  it("counts from before the read, so a slow read stretches nothing", async () => {
    const slow = async () => {
      vi.setSystemTime(Date.now() + 10_000);
      return open();
    };
    await mayUseApp("u1", "planner", true, slow);
    rows = [row(false)];
    vi.setSystemTime(Date.now() + ACCOUNT_APPS_TTL_MS - 10_000);
    expect(await ask()).toEqual(REFUSED);
  });

  it("keeps each account's answer apart", async () => {
    rows = [row(false)];
    expect(await ask("planner", "u1")).toEqual(REFUSED);
    rows = [];
    expect(await ask("planner", "u2")).toBeNull();
    expect(await ask("planner", "u1")).toEqual(REFUSED);
  });

  it("gives an app back once the two minutes of a refusal passed", async () => {
    rows = [row(false)];
    expect(await ask()).toEqual(REFUSED);
    rows = [row(false, "planner")];
    vi.setSystemTime(Date.now() + ACCOUNT_APPS_TTL_MS);
    expect(await ask()).toBeNull();
  });
});

describe("a read that fails", () => {
  const error = (code: string, message: string) => Object.assign(new Error(message), { code });
  const conflict = () => error("40001", "change conflicts with another transaction (OC000)");

  it.each([
    ["the tables do not exist yet", error("42P01", 'relation "platform.accounts" does not exist')],
    ["Drive's role lacks the grant", error("42501", "permission denied for table accounts")],
    ["the database refuses more connections", error("53300", "too many connections")],
    ["the connection drops", new Error("Connection terminated unexpectedly")],
  ])("is no refusal, and the next request asks again: %s", async (_, err) => {
    errors = [err];
    expect(await ask()).toEqual(UNAVAILABLE);
    expect(await ask()).toBeNull();
  });

  it("is no refusal when the cloud cannot open a connection", async () => {
    const throttled = async (): Promise<DatabaseClient> => {
      throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" });
    };
    expect(await ask("planner", "u1", throttled)).toEqual(UNAVAILABLE);
    await expect(mayUseApp("u1", "planner", true, throttled)).rejects.toBeInstanceOf(
      AccountAppsUnavailable,
    );
  });

  it("asks again at once when the database answers with a conflict", async () => {
    errors = [conflict()];
    expect(await ask()).toBeNull();
    expect(reads).toHaveLength(2);
  });

  it("is no refusal when the conflicts go on", async () => {
    errors = Array.from({ length: 50 }, conflict);
    expect(await ask()).toEqual(UNAVAILABLE);
  });

  it("is no refusal when a row holds no choice", async () => {
    rows = [row(null)];
    expect(await ask()).toEqual(UNAVAILABLE);
  });

  it("is no refusal for a caller that stopped waiting, and nothing keeps it", async () => {
    vi.useFakeTimers();
    const never = () => new Promise<DatabaseClient>(() => {});
    const pending = ask("planner", "u1", never, { waitMs: 3_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toEqual(UNAVAILABLE);
    rows = [row(false)];
    expect(await ask()).toEqual(REFUSED);
  });

  it("still refuses when only the app's name keeps a waiting caller", async () => {
    vi.useFakeTimers();
    rows = [row(false)];
    let asked = 0;
    const slowName = () => (++asked === 1 ? open() : new Promise<DatabaseClient>(() => {}));
    const pending = ask("photos", "u1", slowName, { waitMs: 3_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await pending).toMatchObject({
      status: 403,
      message: "This account cannot use photos on this cloud.",
    });
  });
});
