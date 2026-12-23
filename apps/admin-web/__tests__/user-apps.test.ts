/**
 * /api/users — which cloud apps each account may use (STA-351). The cloud's
 * database is a stand-in here; `packages/operator/__tests__/integration/`
 * covers the reads and the save on a real one.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from "@aws-sdk/client-cognito-identity-provider";
import { jsonRequest, makeDataDir } from "./helpers";

vi.mock("@starkeep/operator/admin-session", async (original) =>
  (await import("./fake-admin-session")).fakeAdminSessionModule(await original()),
);

const database = vi.hoisted(() => ({
  read: vi.fn(),
  installed: vi.fn(),
  save: vi.fn(),
}));
vi.mock("@starkeep/operator/account-apps", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/account-apps")>()),
  readAccountApps: database.read,
  installedCloudApps: database.installed,
  saveAccountApps: database.save,
}));

const cognito = mockClient(CognitoIdentityProviderClient);
const INSTALLED = [
  { id: "photos", name: "Photos", usesCommonData: true },
  { id: "probe", name: "Probe", usesCommonData: false },
];
let route: typeof import("../src/routes/users");
let choices: Map<string, "all" | string[]>;
let emails: string[];
/** The accounts with common data. */
let withCommonData: string[];

beforeAll(async () => {
  const dir = makeDataDir("adminweb-user-apps-");
  process.env.STARKEEP_DIR = dir;
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({
      stackPrefix: "sktest",
      userPoolId: "us-east-2_POOL",
      auroraEndpoint: "cluster.dsql.us-east-2.on.aws",
    }),
  );
  route = await import("../src/routes/users");
});

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  choices = new Map([["sub-sam", ["photos"]]]);
  emails = ["admin", "sam"];
  withCommonData = ["sub-admin", "sub-sam"];
  database.read.mockReset().mockImplementation(async () => new Map(choices));
  database.installed.mockReset().mockResolvedValue(INSTALLED);
  database.save.mockReset().mockImplementation(async (_cloud, user: string, choice) => {
    choices.set(user, choice);
  });
  cognito.reset();
  cognito.on(ListUsersCommand).callsFake(async () => ({
    Users: emails.map((who) => ({
      Username: `sub-${who}`,
      Attributes: [{ Name: "email", Value: `${who}@example.com` }],
    })),
  }));
  cognito.on(ListUsersInGroupCommand).callsFake(async (input: { GroupName: string }) => ({
    Users:
      input.GroupName === "starkeep-users" ? withCommonData.map((Username) => ({ Username })) : [],
  }));
  cognito.on(AdminCreateUserCommand).callsFake(async () => {
    emails.push("kim");
    return { User: { Username: "sub-kim" } };
  });
  cognito.on(AdminAddUserToGroupCommand).resolves({});
  cognito.on(AdminSetUserPasswordCommand).resolves({});
});

type Answer = {
  users: Array<{ username: string; apps: unknown }>;
  cloudApps: unknown;
  error?: string;
  temporaryPassword?: string;
};
async function post(fn: (req: Request) => Promise<Response>, body: unknown = {}) {
  const res = await fn(jsonRequest("/api/users", body));
  const answer = (await res.json()) as Answer;
  return {
    status: res.status,
    ...answer,
    apps: Object.fromEntries((answer.users ?? []).map((u) => [u.username, u.apps])),
  };
}

describe("the account list", () => {
  it("carries each account's apps and the apps to choose from", async () => {
    expect(await post(route.LIST)).toMatchObject({
      status: 200,
      apps: { "sub-admin": "all", "sub-sam": ["photos"] },
      cloudApps: INSTALLED,
    });
  });
});

describe("an account without common data", () => {
  it("carries its ticked apps alone, and every app again once it has common data (ACCESS-528)", async () => {
    withCommonData = ["sub-sam"];
    expect((await post(route.LIST)).apps).toEqual({ "sub-admin": [], "sub-sam": ["photos"] });
    withCommonData = ["sub-admin"];
    expect((await post(route.LIST)).apps).toEqual({ "sub-admin": "all", "sub-sam": ["photos"] });
  });

  it("is created with its apps and in no group (ACCESS-521)", async () => {
    const answer = await post(route.CREATE, {
      email: "kim@example.com",
      data: false,
      apps: ["probe"],
    });
    expect(answer).toMatchObject({ status: 200, apps: { "sub-kim": ["probe"] } });
    expect(cognito.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(0);
  });
});

describe("choosing an account's apps", () => {
  it.each([[["photos", "probe"]], [[]], ["all" as const]])("saves %j", async (apps) => {
    const answer = await post(route.SET_APPS, { username: "sub-sam", apps });
    expect(answer).toMatchObject({ status: 200, apps: { "sub-admin": "all", "sub-sam": apps } });
    expect(database.save.mock.calls[0]![0]).toMatchObject({
      hostname: "cluster.dsql.us-east-2.on.aws",
      stackPrefix: "sktest",
    });
  });

  it.each([
    { username: "sub-sam" },
    { username: "sub-sam", apps: null },
    { username: "sub-sam", apps: "photos" },
    { username: "sub-sam", apps: ["photos", 3] },
    { username: "sub-sam", apps: [""] },
    { apps: "all" },
  ])("refuses %j", async (body) => {
    expect((await post(route.SET_APPS, body)).status).toBe(400);
    expect(database.save).not.toHaveBeenCalled();
  });

  it("answers 409 with the update command on a cloud without the tables", async () => {
    const { UserRefusal } = await import("@starkeep/operator/users");
    database.save.mockRejectedValue(new UserRefusal("Run `starkeep update --platform`."));
    expect(await post(route.SET_APPS, { username: "sub-sam", apps: [] })).toMatchObject({
      status: 409,
      error: "Run `starkeep update --platform`.",
    });
  });
});

describe("creating an account with chosen apps", () => {
  const KIM = { email: "kim@example.com", data: true };

  it("[ACCESS-262] saves them before the account joins a group", async () => {
    cognito.on(AdminAddUserToGroupCommand).callsFake(async () => {
      expect(choices.get("sub-kim")).toEqual(["photos"]);
      return {};
    });
    const answer = await post(route.CREATE, { ...KIM, apps: ["photos"] });
    expect(answer).toMatchObject({ status: 200, apps: { "sub-kim": ["photos"] } });
    expect(cognito.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(1);
  });

  it("creates nothing for an app that is not installed, or for a malformed choice", async () => {
    expect(await post(route.CREATE, { ...KIM, apps: ["notes"] })).toMatchObject({
      status: 400,
      error: "No app called notes is installed in the cloud.",
    });
    expect((await post(route.CREATE, { ...KIM, apps: null })).status).toBe(400);
    expect(cognito.commandCalls(AdminCreateUserCommand)).toHaveLength(0);
  });

  it.each([
    [{ data: true }, "Choose its apps, then tick Common data."],
    [{ admin: true, data: true }, "Choose its apps, then tick Admin and Common data."],
    [{ data: false }, "Choose its apps."],
  ])("says how to finish by hand after a failed save (%j)", async (groups, advice) => {
    database.save.mockRejectedValue(new Error("connection refused"));
    expect(await post(route.CREATE, { ...KIM, ...groups, apps: ["photos"] })).toMatchObject({
      status: 500,
      error:
        "Created kim@example.com, but could not save its apps: connection refused. " +
        `The account has no data access yet. ${advice}`,
    });
    expect(cognito.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(0);
  });
});

describe("while the cloud's database does not answer", () => {
  beforeEach(() => {
    for (const read of [database.read, database.installed])
      read.mockRejectedValue(new Error("connection refused"));
  });
  const unknown = { apps: { "sub-admin": null, "sub-sam": null }, cloudApps: null };

  it("still lists every account", async () => {
    expect(await post(route.LIST)).toMatchObject({ status: 200, ...unknown });
  });

  it("still resets a password, and answers it", async () => {
    const answer = await post(route.RESET_PASSWORD, { username: "sub-sam" });
    expect(answer).toMatchObject({ status: 200, ...unknown });
    expect(answer.temporaryPassword).toHaveLength(16);
  });

  it("still changes a group", async () => {
    const body = { username: "sub-sam", group: "starkeep-users", member: true };
    expect(await post(route.SET_GROUP, body)).toMatchObject({ status: 200, ...unknown });
    expect(cognito.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(1);
  });

  it.each([{}, { apps: "all" }])("still creates an account without a list (%j)", async (extra) => {
    const answer = await post(route.CREATE, { email: "kim@example.com", data: true, ...extra });
    expect(answer).toMatchObject({ status: 200, cloudApps: null });
    expect(answer.apps).toHaveProperty("sub-kim");
    expect(cognito.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(1);
  });
});
