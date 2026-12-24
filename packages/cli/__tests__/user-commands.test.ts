/**
 * The `user` commands through `main`: what each prints, the refusals and
 * their exit codes. Cognito is mocked, and the admin session is a stand-in.
 */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDisableUserCommand,
  AdminRemoveUserFromGroupCommand,
  AdminSetUserPasswordCommand,
  AdminUserGlobalSignOutCommand,
  CognitoIdentityProviderClient,
  ListUsersCommand,
  ListUsersInGroupCommand,
} from "@aws-sdk/client-cognito-identity-provider";

const dir = mkdtempSync(join(tmpdir(), "cli-users-"));
process.env.STARKEEP_DIR = dir;
writeFileSync(
  join(dir, "config.json"),
  JSON.stringify({
    stackPrefix: "sk",
    userPoolId: "us-east-2_POOL",
    auroraEndpoint: "cluster.dsql.us-east-2.on.aws",
  }),
);

/** The cloud's database: `packages/operator/__tests__/integration/` covers the real one. */
const database = vi.hoisted(() => ({
  choices: new Map<string, "all" | readonly string[]>(),
  names: new Map<string, string>(),
  /** Why every read and save of a name fails. */
  namesFail: null as Error | null,
  installed: [] as Array<{ id: string; name: string; usesCommonData: boolean }>,
  /** Why every read, or every save, fails. */
  readFails: null as Error | null,
  saveFails: null as Error | null,
}));
vi.mock("@starkeep/operator/account-apps", async (original) => {
  const real = await original<typeof import("@starkeep/operator/account-apps")>();
  return {
    ...real,
    readAccountApps: async () => {
      if (database.readFails) throw database.readFails;
      return new Map(database.choices);
    },
    installedCloudApps: async () => {
      if (database.readFails) throw database.readFails;
      return database.installed;
    },
    saveAccountApps: (async (_cloud, user, choice, installed) => {
      real.requireInstalled(choice, installed);
      if (database.saveFails) throw database.saveFails;
      database.choices.set(user, choice);
    }) satisfies typeof real.saveAccountApps,
  };
});
vi.mock("../../operator/src/account-names", async (original) => {
  const real = await original<typeof import("../../operator/src/account-names")>();
  return {
    ...real,
    readAccountNames: async () => {
      if (database.namesFail) throw database.namesFail;
      return new Map(database.names);
    },
    saveAccountName: (async (_cloud, user, name) => {
      if (database.namesFail) throw database.namesFail;
      database.names.set(user, name);
    }) satisfies typeof real.saveAccountName,
  };
});
vi.mock("../../operator/src/browser-keys", () => ({ forgetBrowserKeys: async () => {} }));

vi.mock("@starkeep/operator/admin-session", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/admin-session")>()),
  adminCredentials: async () => ({
    stsCredentials: {
      accessKeyId: "AKIA",
      secretAccessKey: "s",
      sessionToken: "t",
      expiration: "2030-01-01T00:00:00Z",
    },
    sub: "sub-admin",
    region: "us-east-2",
    email: "admin@example.com",
  }),
}));

const { main } = await import("../src/main");
const cognito = mockClient(CognitoIdentityProviderClient);

let users: Array<{ Username: string; email: string; Enabled?: boolean; status?: string }>;
let groups: Record<string, Set<string>>;

beforeEach(() => {
  database.choices = new Map([
    ["sub-sam", ["photos", "planner", "probe"]],
    ["sub-kim", []],
  ]);
  database.installed = [
    { id: "photos", name: "Photos", usesCommonData: true },
    { id: "probe", name: "Probe", usesCommonData: false },
  ];
  database.names = new Map([["sub-sam", "Sam O'Neil"]]);
  database.readFails = database.saveFails = database.namesFail = null;
  vi.spyOn(console, "warn").mockImplementation(() => {});
  users = [
    { Username: "sub-admin", email: "admin@example.com" },
    { Username: "sub-sam", email: "sam@example.com" },
    { Username: "sub-kim", email: "kim@example.com", status: "FORCE_CHANGE_PASSWORD" },
  ];
  groups = {
    "starkeep-admins": new Set(["sub-admin"]),
    "starkeep-users": new Set(["sub-admin", "sub-sam"]),
  };
  cognito.reset();
  cognito.on(ListUsersCommand).callsFake(async () => ({
    Users: users.map((u) => ({
      Username: u.Username,
      Enabled: u.Enabled ?? true,
      UserStatus: u.status ?? "CONFIRMED",
      Attributes: [{ Name: "email", Value: u.email }],
    })),
  }));
  cognito.on(ListUsersInGroupCommand).callsFake(async (input: { GroupName: string }) => ({
    Users: [...(groups[input.GroupName] ?? [])].map((name) => ({
      Username: name,
      Enabled: users.find((u) => u.Username === name)?.Enabled ?? true,
    })),
  }));
  cognito.on(AdminCreateUserCommand).resolves({ User: { Username: "sub-new" } });
  cognito.on(AdminAddUserToGroupCommand).resolves({});
  cognito.on(AdminRemoveUserFromGroupCommand).resolves({});
  cognito.on(AdminDisableUserCommand).resolves({});
  cognito.on(AdminUserGlobalSignOutCommand).resolves({});
  cognito.on(AdminSetUserPasswordCommand).resolves({});
});

async function run(...argv: string[]) {
  let out = "";
  let err = "";
  const code = await main(argv, {
    cwd: dir,
    interactive: false,
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
  });
  return { code, out, err };
}

describe("starkeep user", () => {
  it("lists every account with its groups and state", async () => {
    const { code, out } = await run("user", "list");
    expect(code).toBe(0);
    expect(out).toMatch(/EMAIL\s+ADMIN\s+DATA\s+APPS\s+STATE\s+NAME\n/);
    expect(out).toMatch(/admin@example\.com\s+yes\s+yes\s+all\s+active\s+—\n/);
    expect(out).toMatch(/kim@example\.com\s+—\s+—\s+0\s+invited\s+—\n/);
    // Two of Sam's three apps are installed.
    expect(out).toMatch(/sam@example\.com\s+—\s+yes\s+2\s+active\s+Sam O'Neil\n/);
  });

  it("invites a person into the groups named, and says Cognito emailed the password", async () => {
    const { code, out } = await run("user", "add", "lee@example.com", "--data");
    expect(code).toBe(0);
    expect(out).toContain("Created lee@example.com. Cognito has emailed a temporary password.");
    expect(cognito.commandCalls(AdminCreateUserCommand)[0]!.args[0].input).toMatchObject({
      Username: "lee@example.com",
      DesiredDeliveryMediums: ["EMAIL"],
    });
    expect(
      cognito.commandCalls(AdminAddUserToGroupCommand).map((c) => c.args[0].input.GroupName),
    ).toEqual(["starkeep-users"]);
  });

  it("refuses an address that is not an email with exit status 2", async () => {
    const { code, err } = await run("user", "add", "lee", "--data");
    expect(code).toBe(2);
    expect(err).toContain("Enter the person's email address.");
  });

  it("grants and revokes a group by email", async () => {
    expect((await run("user", "grant", "sam@example.com", "--admin")).out).toContain(
      "Updated sam@example.com.",
    );
    expect(cognito.commandCalls(AdminAddUserToGroupCommand)[0]!.args[0].input).toMatchObject({
      Username: "sub-sam",
      GroupName: "starkeep-admins",
    });
    await run("user", "revoke", "sam@example.com", "--data");
    expect(cognito.commandCalls(AdminRemoveUserFromGroupCommand)[0]!.args[0].input).toMatchObject({
      Username: "sub-sam",
      GroupName: "starkeep-users",
    });
  });

  it("asks which group when neither --admin nor --data is given", async () => {
    const { code, err } = await run("user", "grant", "sam@example.com");
    expect(code).toBe(2);
    expect(err).toContain("--admin (cloud operator rights) or --data (a synced library)");
  });

  it("refuses to take the last enabled admin's rights away, and changes nothing", async () => {
    const { code, err } = await run("user", "revoke", "admin@example.com", "--admin");
    expect(code).toBe(1);
    expect(err).toContain("This is the last admin. Make someone else an admin first.");
    expect(cognito.commandCalls(AdminRemoveUserFromGroupCommand)).toHaveLength(0);
  });

  it("refuses to disable the signed-in admin's own account", async () => {
    groups["starkeep-admins"]!.add("sub-sam");
    const { code, err } = await run("user", "disable", "admin@example.com");
    expect(code).toBe(1);
    expect(err).toContain("You cannot disable your own account.");
    expect(cognito.commandCalls(AdminDisableUserCommand)).toHaveLength(0);
  });

  it("disables a member and signs them out of every device", async () => {
    const { code, out } = await run("user", "disable", "sam@example.com");
    expect(code).toBe(0);
    expect(out).toContain("Disabled sam@example.com and signed them out of every device.");
    expect(cognito.commandCalls(AdminUserGlobalSignOutCommand)[0]!.args[0].input.Username).toBe(
      "sub-sam",
    );
  });

  it("signs a member out of every device and keeps the account", async () => {
    const { out } = await run("user", "sign-out", "sam@example.com");
    expect(out).toContain(
      "Signed sam@example.com out of every device. Each one stops syncing within 15 minutes, or within an hour in a browser, and asks them to sign in again.",
    );
    expect(cognito.commandCalls(AdminDisableUserCommand)).toHaveLength(0);
  });

  it("shows a reset's temporary password once, and sets it as temporary", async () => {
    const { out } = await run("user", "reset-password", "sam@example.com");
    const match =
      /New temporary password for sam@example\.com: ([A-HJ-NP-Za-km-z2-9]{16})\. Send it to them; they choose their own at their next sign-in\. It is not shown again\./.exec(
        out,
      );
    expect(match).not.toBeNull();
    expect(cognito.commandCalls(AdminSetUserPasswordCommand)[0]!.args[0].input).toMatchObject({
      Username: "sub-sam",
      Password: match![1],
      Permanent: false,
    });
  });

  it("says no account has an email it does not know, with exit status 1 and no usage text (ACCESS-226)", async () => {
    const { code, err } = await run("user", "disable", "nobody@example.com");
    expect(code).toBe(1);
    expect(err).toContain('No account has the email or username "nobody@example.com".');
    expect(err).not.toContain("Usage:");
  });

  it("refuses an email that already has an account, and changes nothing", async () => {
    cognito.on(AdminCreateUserCommand).rejects(
      Object.assign(new Error("User account already exists"), {
        name: "UsernameExistsException",
      }),
    );
    const { code, err } = await run("user", "add", "sam@example.com", "--data");
    expect(code).toBe(1);
    expect(err).toContain("An account with the email sam@example.com already exists.");
    expect(cognito.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(0);
  });

  it("refuses an account that may use nothing, before it creates anything", async () => {
    const { code, err } = await run("user", "add", "lee@example.com");
    expect(code).toBe(2);
    expect(err).toContain("Name what the account may use: --admin, --data or --apps <id>,...");
    expect(cognito.commandCalls(AdminCreateUserCommand)).toHaveLength(0);
  });

  it("says the account exists when its group step fails, and names the grant", async () => {
    cognito.on(AdminAddUserToGroupCommand).rejects(new Error("Rate exceeded"));
    const { code, err } = await run("user", "add", "lee@example.com", "--admin");
    expect(code).toBe(1);
    expect(err).toContain(
      "Created lee@example.com, but could not add it to the starkeep-admins group: Rate exceeded",
    );
    expect(err).toContain(
      "The account exists. Add the group with `starkeep user grant lee@example.com --admin`.",
    );
  });

  it("names every group that the account still lacks after a failed group step", async () => {
    cognito.on(AdminAddUserToGroupCommand).rejects(new Error("Rate exceeded"));
    const { err } = await run("user", "add", "lee@example.com", "--admin", "--data");
    expect(err).toContain("`starkeep user grant lee@example.com --admin --data`");
  });

  it("[ACCESS-276] sets and reads an account's apps", async () => {
    const read = async (email: string) => (await run("user", "apps", email)).out;
    expect(await read("admin@example.com")).toBe("all\n");
    expect(await read("sam@example.com")).toBe("photos\nprobe\n");
    expect(await read("kim@example.com")).toBe("none\n");

    const set = async (...flags: string[]) => {
      const { code, out } = await run("user", "apps", "admin@example.com", ...flags);
      expect({ code, out }).toEqual({ code: 0, out: "Updated admin@example.com.\n" });
    };
    await set("--only", "photos, probe,photos");
    expect(await read("admin@example.com")).toBe("photos\nprobe\n");
    expect((await run("user", "list")).out).toMatch(/admin@example\.com\s+yes\s+yes\s+2\s/);
    await set("--none");
    expect(await read("admin@example.com")).toBe("none\n");
    await set("--all");
    expect(await read("admin@example.com")).toBe("all\n");

    expect((await run("user", "add", "lee@example.com", "--data", "--apps", "photos")).code).toBe(
      0,
    );
    expect(database.choices.get("sub-new")).toEqual(["photos"]);
  });

  it("[ACCESS-529] invites a person with one app and no common data, and refuses every app for them", async () => {
    const added = await run("user", "add", "lee@example.com", "--apps", "probe");
    expect(added).toMatchObject({
      code: 0,
      out: "Created lee@example.com. Cognito has emailed a temporary password.\n",
    });
    expect(cognito.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(0);
    users.push({ Username: "sub-new", email: "lee@example.com" });
    expect((await run("user", "apps", "lee@example.com")).out).toBe("probe\n");

    const { code, err } = await run("user", "apps", "lee@example.com", "--all");
    expect(code).toBe(1);
    expect(err).toContain("This account has no common data. Name its apps with --only.");
    expect((await run("user", "apps", "lee@example.com")).out).toBe("probe\n");
  });

  it("shows no app for an account that has all apps and no common data (ACCESS-528)", async () => {
    groups["starkeep-users"]!.delete("sub-admin");
    expect((await run("user", "apps", "admin@example.com")).out).toBe("none\n");
    expect((await run("user", "list")).out).toMatch(/admin@example\.com\s+yes\s+—\s+0\s/);
    groups["starkeep-users"]!.add("sub-admin");
    expect((await run("user", "apps", "admin@example.com")).out).toBe("all\n");
  });

  it("[ACCESS-277] refuses an app that is not installed, and changes nothing", async () => {
    const only = ["--only", "photos,notes"];
    for (const argv of [
      ["user", "apps", "sam@example.com", ...only],
      ["user", "add", "lee@example.com", "--data", "--apps", "photos,notes"],
    ]) {
      const { code, err } = await run(...argv);
      expect(code).toBe(2);
      expect(err).toContain("No app called notes is installed in the cloud.");
    }
    expect(database.choices.get("sub-sam")).toEqual(["photos", "planner", "probe"]);
    expect(cognito.commandCalls(AdminCreateUserCommand)).toHaveLength(0);
  });

  it.each([
    ["apps", "sam@example.com", "--all", "--none"],
    ["apps", "sam@example.com", "--all", "--only", "photos"],
    ["apps", "sam@example.com", "--only", ""],
    ["apps", "sam@example.com", "--only", "photos,,probe"],
    ["apps"],
    ["add", "lee@example.com", "--data", "--apps", ""],
  ])("exits 2 for bad usage: user %s %s %s %s", async (...argv) => {
    expect((await run("user", ...argv)).code).toBe(2);
    expect(cognito.calls()).toHaveLength(0);
  });

  it("answers an account's apps and the list's as JSON", async () => {
    const result = async (...argv: string[]) =>
      JSON.parse((await run("user", ...argv, "--json")).out.trim().split("\n").at(-1)!);
    expect(await result("apps", "sam@example.com")).toEqual({
      type: "result",
      ok: true,
      data: { username: "sub-sam", apps: ["photos", "probe"] },
    });
    expect((await result("apps", "sam@example.com", "--all")).data.apps).toBe("all");
    expect((await result("list")).data.users.map((u: { apps: unknown }) => u.apps)).toEqual([
      "all",
      [],
      "all",
    ]);
  });

  it("keeps every other command working while the cloud's database does not answer", async () => {
    database.readFails = new Error("connection refused");
    const { code, out } = await run("user", "list");
    expect(code).toBe(0);
    expect(out).toMatch(/sam@example\.com\s+—\s+yes\s+\?\s+active/);
    for (const argv of [
      ["add", "lee@example.com", "--data"],
      ["grant", "sam@example.com", "--admin"],
      ["reset-password", "sam@example.com"],
    ])
      expect((await run("user", ...argv)).code, argv[0]).toBe(0);

    const read = await run("user", "apps", "sam@example.com");
    expect(read.code).toBe(1);
    expect(read.err).toContain("connection refused");
  });

  it("names the commands that finish an account whose apps were not saved", async () => {
    database.saveFails = new Error("connection refused");
    const argv = ["user", "add", "lee@example.com", "--data", "--admin", "--apps", "photos,probe"];
    const { code, err } = await run(...argv);
    expect(code).toBe(1);
    expect(err).toContain("Created lee@example.com, but could not save its apps");
    expect(err).toContain("starkeep user apps lee@example.com --only photos,probe\n");
    expect(err).toContain("starkeep user grant lee@example.com --admin --data");
    expect(cognito.commandCalls(AdminAddUserToGroupCommand)).toHaveLength(0);
    expect((await run(...argv, "--json")).out).toContain('"code":"PARTIAL"');
  });

  it("names no group for an account that asked for none and whose apps were not saved", async () => {
    database.saveFails = new Error("connection refused");
    const { code, err } = await run("user", "add", "lee@example.com", "--apps", "probe");
    expect(code).toBe(1);
    expect(err).toContain("starkeep user apps lee@example.com --only probe");
    expect(err).not.toContain("starkeep user grant");
  });

  it("[ACCESS-620] shows, sets and clears an account's name", async () => {
    const read = async () => (await run("user", "name", "admin@example.com")).out;
    expect(await read()).toBe("No name.\n");
    const updated = { code: 0, out: "Updated admin@example.com.\n" };
    expect(await run("user", "name", "admin@example.com", " <b>Ana</b> Díaz ")).toMatchObject(
      updated,
    );
    expect(await read()).toBe("<b>Ana</b> Díaz\n");
    expect((await run("user", "list")).out).toMatch(/admin@.*\sactive\s+<b>Ana<\/b> Díaz\n/);
    expect(await run("user", "name", "admin@example.com", "--clear")).toMatchObject(updated);
    expect(await read()).toBe("No name.\n");
    expect(database.names.get("sub-sam")).toBe("Sam O'Neil");
  });

  it("[ACCESS-621] refuses a name it cannot store with exit status 2, and changes nothing", async () => {
    for (const [argv, message] of [
      [["Sam\nadmin"], "A name cannot have line breaks or hidden characters."],
      [["Sam \u202egnp"], "A name cannot have line breaks or hidden characters."],
      [["x".repeat(101)], "A name can have at most 100 characters."],
      [[""], "The name is empty. Use --clear to remove a name."],
      [["  "], "The name is empty. Use --clear to remove a name."],
      [["Sam", "Neil"], 'Put the name in quotes: starkeep user name <email> "<name>"'],
      [["Sam", "--clear"], "Use either a name or --clear."],
    ] as const) {
      const { code, err } = await run("user", "name", "sam@example.com", ...argv);
      expect({ code, err }, JSON.stringify(argv)).toEqual({
        code: 2,
        err: expect.stringContaining(message),
      });
    }
    expect((await run("user", "name")).code).toBe(2);
    expect(database.names).toEqual(new Map([["sub-sam", "Sam O'Neil"]]));
  });

  it("answers an account's name and the list's as JSON", async () => {
    const result = async (...argv: string[]) =>
      JSON.parse((await run("user", ...argv, "--json")).out.trim().split("\n").at(-1)!).data;
    expect(await result("name", "sam@example.com")).toEqual({
      username: "sub-sam",
      name: "Sam O'Neil",
    });
    expect(await result("name", "sam@example.com", " Sam ")).toMatchObject({ name: "Sam" });
    expect(await result("name", "kim@example.com")).toMatchObject({ name: "" });
    const listed = async () =>
      (await result("list")).users.map((u: { name: string | null }) => u.name);
    expect(await listed()).toEqual(["", "", "Sam"]);
    database.namesFail = new Error("connection refused");
    expect(await listed()).toEqual([null, null, null]);
  });

  it("names the update on a cloud without names, with exit status 1, and still lists the accounts (ACCESS-622)", async () => {
    const { CloudDatabaseBehindError } =
      await import("../../admin-installer/src/dsql-migrations/state");
    const { UserRefusal } = await import("@starkeep/operator/users");
    database.namesFail = new UserRefusal(new CloudDatabaseBehindError().message);
    for (const argv of [[], ["Sam"], ["--clear"]]) {
      const { code, err, out } = await run("user", "name", "sam@example.com", ...argv);
      expect(code, argv[0]).toBe(1);
      expect(err).toContain("Run `starkeep update --platform`.");
      expect(out).toBe("");
    }
    const { code, out } = await run("user", "list");
    expect(code).toBe(0);
    expect(out).toMatch(/sam@example\.com\s+—\s+yes\s+2\s+active\s+\?\n/);
  });

  it("says no account has an email that `user name` does not know, with exit status 1", async () => {
    const { code, err } = await run("user", "name", "nobody@example.com", "Sam");
    expect(code).toBe(1);
    expect(err).toContain('No account has the email or username "nobody@example.com".');
  });

  it("lists the user commands for `starkeep user`", async () => {
    const { code, err } = await run("user");
    expect(code).toBe(2);
    expect(err).toContain("Usage: starkeep user <command> [options]");
    expect(err).toContain("user reset-password");
  });
});
