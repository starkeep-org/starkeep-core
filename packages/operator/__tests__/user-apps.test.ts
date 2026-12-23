/**
 * The account actions around each account's apps (STA-351): what the list
 * shows, what a creation with a list does and refuses, and that a cloud
 * database that fails or never answers breaks no action that needs Cognito
 * alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  APPS_WAIT_MS,
  choosableApps,
  createUser,
  DATA_GROUP,
  findUser,
  getUserApps,
  listUsers,
  resetPassword,
  setGroup,
  setUserApps,
  UserRefusal,
  type AccountApps,
  type AppChoice,
  type UserPool,
} from "../src/users";

const INSTALLED = [
  { id: "photos", name: "Photos", usesCommonData: true },
  { id: "probe", name: "Probe", usesCommonData: false },
];

let log: string[];
/** The accounts with common data. */
let withCommonData: string[];
let choices: Map<string, AppChoice>;
let apps: { [K in keyof AccountApps]: ReturnType<typeof vi.fn<AccountApps[K]>> };
let pool: UserPool;

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  log = [];
  withCommonData = ["sub-admin", "sub-sam"];
  choices = new Map<string, AppChoice>([["sub-sam", ["photos", "planner"]]]);
  apps = {
    read: vi.fn(async () => choices),
    installed: vi.fn(async () => INSTALLED),
    save: vi.fn(async (user, choice) => {
      log.push(`save ${user} ${String(choice)}`);
    }),
  };
  pool = {
    poolId: "pool",
    actingAs: "sub-admin",
    apps,
    client: {
      send: (async (command: { constructor: { name: string }; input: { GroupName?: string } }) => {
        const name = command.constructor.name;
        if (name === "ListUsersCommand")
          return {
            Users: ["admin", "sam"].map((who) => ({
              Username: `sub-${who}`,
              Attributes: [{ Name: "email", Value: `${who}@example.com` }],
            })),
          };
        if (name === "ListUsersInGroupCommand")
          return {
            Users:
              command.input.GroupName === DATA_GROUP
                ? withCommonData.map((Username) => ({ Username }))
                : [],
          };
        log.push([name, command.input.GroupName].filter(Boolean).join(" "));
        return name === "AdminCreateUserCommand" ? { User: { Username: "sub-kim" } } : {};
      }) as UserPool["client"]["send"],
    },
  };
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const listed = async () => (await listUsers(pool)).map((u) => [u.username, u.apps]);
const UNKNOWN = [
  ["sub-admin", null],
  ["sub-sam", null],
];

describe("the account list", () => {
  it("shows each stored choice, and every app for an account without one", async () => {
    expect(await listed()).toEqual([
      ["sub-admin", "all"],
      ["sub-sam", ["photos", "planner"]],
    ]);
  });

  it.each([
    ["no stored choice", undefined, [], "all"],
    ["every app", "all", [], "all"],
    ["no app", [], [], []],
    ["a list", ["photos"], ["photos"], ["photos"]],
  ] as const)(
    "shows an account without common data its list alone, and the stored choice again with common data: %s (ACCESS-528)",
    async (_, stored, without, again) => {
      if (stored) choices.set("sub-sam", stored);
      else choices.delete("sub-sam");
      withCommonData = [];
      expect((await listed())[1]).toEqual(["sub-sam", without]);
      expect(await getUserApps(pool, { username: "sub-sam", data: false })).toEqual(without);
      withCommonData = ["sub-sam"];
      expect((await listed())[1]).toEqual(["sub-sam", again]);
      expect(await getUserApps(pool, { username: "sub-sam", data: true })).toEqual(again);
    },
  );

  it("still lists every account when the read of the apps fails", async () => {
    apps.read.mockRejectedValue(new Error("connection refused"));
    apps.installed.mockRejectedValue(new Error("connection refused"));
    expect(await listed()).toEqual(UNKNOWN);
    expect(await choosableApps(pool)).toBeNull();
  });

  it("still lists every account when this computer knows no cloud database", async () => {
    delete pool.apps;
    expect(await listed()).toEqual(UNKNOWN);
    expect(await choosableApps(pool)).toBeNull();
  });

  it("waits a bounded time for a database that never answers", async () => {
    vi.useFakeTimers();
    apps.read.mockReturnValue(new Promise(() => {}));
    apps.installed.mockReturnValue(new Promise(() => {}));
    const answers = Promise.all([listed(), choosableApps(pool)]);
    await vi.advanceTimersByTimeAsync(APPS_WAIT_MS);
    expect(await answers).toEqual([UNKNOWN, null]);
    // The connection gives up as well, so the terminal's process can exit.
    expect(apps.read).toHaveBeenCalledWith(APPS_WAIT_MS);
    expect(apps.installed).toHaveBeenCalledWith(APPS_WAIT_MS);
  });
});

describe("actions that need Cognito alone", () => {
  it("never ask the cloud's database", async () => {
    await findUser(pool, "sam@example.com");
    await resetPassword(pool, "sub-sam");
    await setGroup(pool, "sub-sam", DATA_GROUP, true);
    await createUser(pool, { email: "kim@example.com", data: true });
    await createUser(pool, { email: "kim@example.com", data: true, apps: "all" });
    for (const call of Object.values(apps)) expect(call).not.toHaveBeenCalled();
  });
});

describe("creating an account with a list of apps", () => {
  const kim = { email: "kim@example.com", admin: true, data: true };

  it("saves the list under the account's sub, before any group", async () => {
    await createUser(pool, { ...kim, apps: ["photos"] });
    expect(log).toEqual([
      "AdminCreateUserCommand",
      "save sub-kim photos",
      "AdminAddUserToGroupCommand starkeep-admins",
      "AdminAddUserToGroupCommand starkeep-users",
    ]);
    expect(apps.save).toHaveBeenCalledWith("sub-kim", ["photos"], ["photos", "probe"]);
  });

  it("creates an account in no group, whose list is all that it has (ACCESS-521)", async () => {
    await createUser(pool, { email: "kim@example.com", apps: ["probe"] });
    expect(log).toEqual(["AdminCreateUserCommand", "save sub-kim probe"]);
  });

  it("adds no group when the save fails, and says that the account exists", async () => {
    apps.save.mockRejectedValue(new Error("connection refused."));
    await expect(createUser(pool, { ...kim, apps: ["photos"] })).rejects.toMatchObject({
      name: "AppsStepFailed",
      apps: ["photos"],
      groups: ["starkeep-admins", "starkeep-users"],
      message:
        "Created kim@example.com, but could not save its apps: connection refused. " +
        "The account has no data access yet.",
    });
    expect(log).toEqual(["AdminCreateUserCommand"]);
  });

  it("creates nothing for an app that is not installed", async () => {
    await expect(createUser(pool, { ...kim, apps: ["photos", "notes"] })).rejects.toThrow(
      "No app called notes is installed in the cloud.",
    );
    expect(log).toEqual([]);
  });

  it("creates nothing when the database cannot hold the list", async () => {
    apps.read.mockRejectedValue(new UserRefusal("The cloud database needs an upgrade."));
    await expect(createUser(pool, { ...kim, apps: ["photos"] })).rejects.toThrow(UserRefusal);
    delete pool.apps;
    await expect(createUser(pool, { ...kim, apps: ["photos"] })).rejects.toThrow(UserRefusal);
    expect(log).toEqual([]);
  });
});

describe("one account's apps", () => {
  it("read as the installed ones of its list, or as every app", async () => {
    expect(await getUserApps(pool, { username: "sub-sam", data: true })).toEqual(["photos"]);
    expect(await getUserApps(pool, { username: "sub-admin", data: true })).toBe("all");
  });

  it("throw when the read fails", async () => {
    apps.read.mockRejectedValue(new Error("connection refused"));
    await expect(getUserApps(pool, { username: "sub-sam", data: true })).rejects.toThrow(
      "connection refused",
    );
  });

  it("save against the installed apps, which every app does not need", async () => {
    await setUserApps(pool, "sub-sam", []);
    expect(apps.save).toHaveBeenLastCalledWith("sub-sam", [], ["photos", "probe"]);
    apps.installed.mockRejectedValue(new Error("connection refused"));
    await setUserApps(pool, "sub-sam", "all");
    expect(apps.save).toHaveBeenLastCalledWith("sub-sam", "all", []);
  });
});
