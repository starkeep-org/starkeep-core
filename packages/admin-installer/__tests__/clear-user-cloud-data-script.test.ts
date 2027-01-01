/**
 * scripts/clear-user-cloud-data.ts deletes one member's rows and files. It
 * reads the rows under this checkout's names, so a cloud that awaits its
 * upgrade must stop it before it deletes the files and leaves the rows.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { DELETE_GROUPS_OF_ONE_PERSON } from "../src/groups-of-one-person.js";

const USER = "11111111-2222-3333-4444-555555555555";
const cloud = vi.hoisted(() => ({
  /** The upgrades that finished, and one that still runs. */
  finished: [] as string[],
  running: [] as string[],
  keys: [] as string[],
  groups: [] as string[],
  /** The installed apps on the member's list, or why the read fails. */
  listed: [] as string[] | Error,
  /** How many views and links name the member, or why the read fails. */
  views: 0 as number | Error,
  places: 0 as number | Error,
  /** How many groups the member owns alone, or why the read fails. */
  ownGroups: 0 as number | Error,
  /** How many files the member's deleted groups have, or why the mark fails. */
  groupFiles: 0 as number | Error,
  /** The region of each AWS client that the script made. */
  regions: [] as string[],
  /** Whether the member has a name, or why the read fails. */
  named: false as boolean | Error,
  statements: [] as string[],
  deleted: [] as string[],
  /** The folder that AWS refuses, as one of an app without the app's tag. */
  refused: null as string | null,
}));

vi.mock("@starkeep/app-client/load-env", () => ({}));
vi.mock("@aws-sdk/client-cognito-identity-provider", async (original) => {
  const real = await original<typeof import("@aws-sdk/client-cognito-identity-provider")>();
  class CognitoIdentityProviderClient {
    constructor({ region }: { region: string }) {
      cloud.regions.push(region);
    }
    async send(command: unknown) {
      return command instanceof real.ListUsersCommand
        ? { Users: [{ Username: "member", Attributes: [] }] }
        : { Groups: cloud.groups.map((GroupName) => ({ GroupName })) };
    }
  }
  return { ...real, CognitoIdentityProviderClient };
});
vi.mock("@aws-sdk/client-s3", async (original) => {
  const real = await original<typeof import("@aws-sdk/client-s3")>();
  class S3Client {
    constructor({ region }: { region: string }) {
      cloud.regions.push(region);
    }
    async send(command: {
      input: {
        Prefix?: string;
        Delimiter?: string;
        ContinuationToken?: string;
        Delete?: { Objects: { Key: string }[] };
      };
    }) {
      if (command instanceof real.DeleteObjectsCommand) {
        const keys = command.input.Delete!.Objects!.map((o) => o.Key!);
        expect(keys.length).toBeLessThanOrEqual(1000);
        const refused = (key: string) => key.startsWith(cloud.refused ?? "nothing");
        cloud.deleted.push(...keys.filter((key) => !refused(key)));
        return { Errors: keys.filter(refused).map((Key) => ({ Key, Code: "AccessDenied" })) };
      }
      if (command.input.Delimiter) {
        const apps = cloud.keys.flatMap((key) => /^apps\/[^/]+\//.exec(key)?.[0] ?? []);
        return { CommonPrefixes: [...new Set(apps)].map((Prefix) => ({ Prefix })) };
      }
      // S3 lists at most 1,000 keys at once (`MaxKeys` of `ListObjectsV2Request` in
      // `@aws-sdk/client-s3`).
      const from = Number(command.input.ContinuationToken ?? 0);
      const found = cloud.keys.filter((k) => k.startsWith(command.input.Prefix!));
      return {
        Contents: found.slice(from, from + 1000).map((Key) => ({ Key })),
        NextContinuationToken: found.length > from + 1000 ? String(from + 1000) : undefined,
      };
    }
  }
  return { ...real, S3Client };
});
vi.mock("@aws-sdk/dsql-signer", () => ({
  DsqlSigner: class {
    constructor({ region }: { region: string }) {
      cloud.regions.push(region);
    }
    getDbConnectAdminAuthToken = async () => "token";
  },
}));
// Their statements run against Postgres in `app-group-files-routes.test.ts`.
vi.mock("../scripts/files-of-deleted-groups", () => ({
  countFilesOfPersonsGroups: async (_database: unknown, person: string) => {
    expect(person).toBe(USER);
    return cloud.groupFiles instanceof Error ? 0 : cloud.groupFiles;
  },
  removeFilesOfPersonsGroups: async (_database: unknown, person: string) => {
    expect(person).toBe(USER);
    cloud.statements.push("mark the files");
    if (cloud.groupFiles instanceof Error) throw cloud.groupFiles;
    return cloud.groupFiles;
  },
}));
vi.mock("pg", () => ({
  default: {
    Client: class {
      async connect() {}
      async end() {}
      async query(text: string, values: unknown[] = []) {
        cloud.statements.push(text);
        if (/app_entitlements/.test(text)) {
          if (cloud.listed instanceof Error) throw cloud.listed;
          // The registry decides, so the row of an uninstalled app lets nobody in.
          expect(text).toMatch(/JOIN platform\.app_registry r ON r\.app_id = e\.app_id/);
          expect(values).toEqual([USER]);
          return { rows: cloud.listed.map((app_id) => ({ app_id })) };
        }
        if (/library_views/.test(text)) {
          if (cloud.views instanceof Error) throw cloud.views;
          expect(text).toMatch(/ WHERE owner_user_id = \$1 OR viewer_user_id = \$1$/);
          expect(values).toEqual([USER]);
          return { rows: [{ n: cloud.views }], rowCount: cloud.views };
        }
        if (/app_groups/.test(text)) {
          if (cloud.ownGroups instanceof Error) throw cloud.ownGroups;
          expect(values[0]).toBe(USER);
          return { rows: [{ n: cloud.ownGroups }], rowCount: cloud.ownGroups };
        }
        if (/app_group_members/.test(text)) {
          if (cloud.places instanceof Error) throw cloud.places;
          expect(text).toMatch(/ WHERE user_id = \$1$/);
          expect(values).toEqual([USER]);
          return { rows: [{ n: cloud.places }], rowCount: cloud.places };
        }
        if (/display_name/.test(text)) {
          if (cloud.named instanceof Error) throw cloud.named;
          expect(values).toEqual([USER]);
          return { rows: cloud.named ? [{ user_id: USER }] : [] };
        }
        if (/information_schema\.tables/.test(text)) return { rows: [{ n: 1 }] };
        if (/schema_migrations/.test(text)) {
          const row = (id: string, finished_at: string | null) => ({ id, finished_at });
          return {
            rows: [
              ...cloud.finished.map((id) => row(id, "2026-12-12T00:00:00Z")),
              ...cloud.running.map((id) => row(id, null)),
            ],
          };
        }
        if (/information_schema\.columns/.test(text)) {
          return { rows: [{ t: "common_data.records" }, { t: "app_data.2do__tasks" }] };
        }
        if (/^SELECT count/.test(text)) return { rows: [{ n: 2 }] };
        return { rows: [], rowCount: 2 };
      }
    },
  },
}));

const dir = mkdtempSync(join(tmpdir(), "clear-user-"));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.resetModules();
  cloud.deleted = [];
  cloud.refused = null;
  cloud.groups = [];
  cloud.listed = [];
  cloud.views = 0;
  cloud.places = 0;
  cloud.ownGroups = 0;
  cloud.groupFiles = 0;
  cloud.regions = [];
  cloud.named = false;
  cloud.statements = [];
});

/** Runs the script with --yes and `flags`, and answers what it printed and its exit status. */
const run = (...flags: string[]) => start("--yes", ...flags);

/** Runs the script with `flags` alone, so without --yes it is a dry run. */
async function start(...flags: string[]): Promise<{ out: string; status: number }> {
  writeFileSync(
    join(dir, "config.json"),
    JSON.stringify({ auroraEndpoint: "db", s3Bucket: "files", userPoolId: "us-west-2_pool" }),
  );
  vi.stubEnv("STARKEEP_DIR", dir);
  const argv = process.argv;
  process.argv = ["node", "clear-user-cloud-data.ts", "--user", USER, ...flags];
  const lines: string[] = [];
  const hear = (...args: unknown[]) => void lines.push(args.join(" "));
  vi.spyOn(console, "log").mockImplementation(hear);
  vi.spyOn(console, "error").mockImplementation(hear);
  let status = 0;
  const ended = new Promise<void>((resolve) => {
    vi.spyOn(process, "exit").mockImplementation((code) => {
      status = Number(code);
      resolve();
      return undefined as never;
    });
  });
  try {
    await import("../scripts/clear-user-cloud-data");
    await Promise.race([
      ended,
      vi.waitFor(() =>
        expect(lines.some((l) => /^deleted .* objects|^\s*Dry run\./.test(l))).toBe(true),
      ),
    ]);
  } finally {
    process.argv = argv;
    vi.restoreAllMocks();
  }
  return { out: lines.join("\n"), status };
}

it("deletes the member's rows and files on an upgraded cloud", async () => {
  cloud.finished = ["0001_baseline", "0002_common_data", "0003_app_data"];
  cloud.running = [];
  cloud.keys = [`common-data/${USER}/image/a`, `shared/${USER}/image/a`];
  const { out, status } = await run();
  expect(status).toBe(0);
  expect(out).toContain("deleted 2 rows from common_data.records");
  expect(out).toContain("deleted 2 rows from app_data.2do__tasks");
  expect(cloud.deleted).toEqual(cloud.keys);
});

it.each([
  ["both upgrades", ["0001_baseline"], []],
  ["the move of the apps' tables", ["0001_baseline", "0002_common_data"], []],
  ["the rest of that move", ["0001_baseline", "0002_common_data"], ["0003_app_data"]],
])("deletes nothing on a cloud that awaits %s, and names the command", async (_, done, running) => {
  cloud.finished = done;
  cloud.running = running;
  cloud.keys = [`shared/${USER}/image/a`];
  const { out, status } = await run();
  expect(out).toContain("Run `starkeep update --platform`.");
  expect(status).toBe(1);
  expect(cloud.deleted).toEqual([]);
});

const UPGRADED = ["0001_baseline", "0002_common_data", "0003_app_data"];

it.each([
  ["has common data", ["starkeep-users"], [], [], "from starkeep-users first."],
  ["may use an installed app", [], ["photos", "probe"], [], "may still use photos, probe."],
  ["may use an installed app", [], ["photos"], ["--apps-only", "photos"], "may still use photos."],
])("deletes nothing while the member %s", async (_, groups, listed, flags, reason) => {
  Object.assign(cloud, { finished: UPGRADED, running: [], groups, listed });
  cloud.keys = [`common-data/${USER}/image/a`, `apps/photos/${USER}/a`];
  const { out, status } = await run(...flags);
  expect(out).toContain(reason);
  expect(status).toBe(1);
  expect(cloud.deleted).toEqual([]);
  expect(cloud.statements.filter((s) => s.startsWith("DELETE"))).toEqual([]);
});

it("deletes on a cloud from before the lists of apps", async () => {
  const listed = Object.assign(new Error("no such table"), { code: "42P01" });
  Object.assign(cloud, { finished: UPGRADED, running: [], listed });
  cloud.keys = [`common-data/${USER}/image/a`];
  expect((await run()).status).toBe(0);
  expect(cloud.deleted).toEqual(cloud.keys);
});

it("deletes nothing when the list of apps cannot be read", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [], listed: new Error("connection lost") });
  cloud.keys = [`common-data/${USER}/image/a`];
  expect((await run()).status).toBe(1);
  expect(cloud.deleted).toEqual([]);
});

const viewsDeleted = () =>
  cloud.statements.filter((s) => s.startsWith("DELETE FROM platform.library_views"));

it("ends the views that the member gave and holds, before the rows go (ACCESS-602)", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [], views: 3 });
  cloud.keys = [`common-data/${USER}/image/a`];
  const { out, status } = await run();
  expect(status).toBe(0);
  expect(out).toContain("deleted 3 rows from platform.library_views");
  expect(viewsDeleted()).toHaveLength(1);
  expect(cloud.statements.find((s) => s.startsWith("DELETE"))).toBe(viewsDeleted()[0]);
});

const groupChanges = () =>
  cloud.statements.filter((s) => /^\s*(?:update|delete)\b/i.test(s) && /app_groups/.test(s));

it("deletes the groups that the member owns alone, and says so before (ACCESS-1190)", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [], ownGroups: 2 });
  cloud.keys = [`common-data/${USER}/image/a`];
  const { out, status } = await run();
  expect(status).toBe(0);
  expect(out).toContain("DSQL platform.app_groups: 2 groups without other people");
  expect(out).toContain("deleted 2 groups without other people");
  expect(groupChanges()).toEqual([DELETE_GROUPS_OF_ONE_PERSON]);
});

describe("the files of the member's deleted groups", () => {
  const MARK = "mark the files";
  beforeEach(() => {
    Object.assign(cloud, { finished: UPGRADED, running: [], groupFiles: 3 });
    // No request may name them, because the bucket refuses them to everybody but the app.
    cloud.keys = [`common-data/${USER}/image/a`, "apps/todo/set-1/syncable/a"];
  });

  it("are marked after the groups, for the app to delete (ACCESS-1190)", async () => {
    cloud.ownGroups = 1;
    const { out, status } = await run();
    expect(status).toBe(0);
    expect(cloud.statements.filter((s) => s === DELETE_GROUPS_OF_ONE_PERSON || s === MARK)).toEqual(
      [DELETE_GROUPS_OF_ONE_PERSON, MARK],
    );
    expect(out).toContain("marked 3 files of deleted groups as removed");
    expect(cloud.deleted).toEqual([`common-data/${USER}/image/a`]);
  });

  it("are marked in a second run, which finds no group to delete", async () => {
    expect((await run()).status).toBe(0);
    expect(cloud.statements).toContain(MARK);
  });

  it("stay in a dry run, which names them and changes nothing", async () => {
    Object.assign(cloud, { ownGroups: 1, places: 1, views: 1, named: true });
    const { out, status } = await start();
    expect(status).toBe(0);
    expect(out).toContain("DSQL: 3 files in deleted groups");
    expect(cloud.deleted).toEqual([]);
    expect(cloud.statements.filter((s) => !/^\s*SELECT\b/i.test(s))).toEqual([]);
  });

  it("stay while the member is not shut out, and for one app's files alone", async () => {
    cloud.listed = ["todo"];
    expect((await run()).status).toBe(1);
    cloud.listed = [];
    cloud.keys = [`apps/todo/${USER}/syncable/a`];
    vi.resetModules();
    await run("--apps-only", "todo");
    expect(cloud.statements).not.toContain(MARK);
  });

  it.each([
    ["the connection ends", new Error("no connection")],
    // Not a cloud from before the groups, so the files of other apps are still unmarked.
    ["one app's table is gone", Object.assign(new Error("no table"), { code: "42P01" })],
  ])("end the run with an error when %s, before the library's files go", async (_, failure) => {
    cloud.groupFiles = failure;
    const { out, status } = await run();
    expect(status).toBe(1);
    expect(out).toContain(failure.message);
    expect(cloud.deleted).toEqual([]);
  });
});

describe("the files of the member's library", () => {
  beforeEach(() => void Object.assign(cloud, { finished: UPGRADED, running: [] }));

  it("end the run with an error when AWS refuses one of them", async () => {
    cloud.keys = [`common-data/${USER}/image/a`, `common-data/${USER}/image/b`];
    cloud.refused = `common-data/${USER}/image/b`;
    const { out, status } = await run();
    expect(status).toBe(1);
    expect(out).toContain("1 files of the user are still in the storage.");
    expect(out).toContain("Run the same command again for the files of the library.");
  });

  it("go whole, also when S3 lists them in parts", async () => {
    cloud.keys = Array.from({ length: 2500 }, (_, i) => `common-data/${USER}/image/${i}`);
    expect((await run()).status).toBe(0);
    expect(cloud.deleted).toEqual(cloud.keys);
  });

  it("end the run with an error when AWS refuses them, and the next command (ACCESS-1196)", async () => {
    cloud.keys = ["todo", "huddle"].map((app) => `apps/${app}/${USER}/syncable/a`);
    cloud.refused = "apps/todo/";
    const { out, status } = await run();
    expect(status).toBe(1);
    expect(out).toContain("refused: AccessDenied");
    expect(out).toContain(`deleted 0 of 1 objects under apps/todo/${USER}/`);
    expect(out).toContain("1 files of the user are still in the storage.");
    expect(out).toContain("As a principal with the tag starkeep:appId=todo, run:");
    expect(out).toContain(`clear-user-cloud-data.ts --user ${USER} --apps-only todo --yes`);
    expect(out).not.toContain("--apps-only huddle");
    // The command finds nobody once the account is gone.
    expect(out).toContain("Keep the account until no file is left");
    // The refusal of one app stops no other.
    expect(cloud.deleted).toEqual([`apps/huddle/${USER}/syncable/a`]);
  });
});

it("deletes no group while the member is not shut out, and for one app's files alone", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [], ownGroups: 2, listed: ["photos"] });
  expect((await run()).status).toBe(1);
  expect(groupChanges()).toEqual([]);
  cloud.listed = [];
  cloud.keys = [`apps/photos/${USER}/syncable/a`];
  vi.resetModules();
  await run("--apps-only", "photos");
  expect(groupChanges()).toEqual([]);
});

it("takes the member off the lists of groups, and touches no group (ACCESS-959)", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [], places: 2 });
  cloud.keys = [`common-data/${USER}/image/a`];
  const { out, status } = await run();
  expect(status).toBe(0);
  expect(out).toContain("deleted 2 rows from platform.app_group_members");
  expect(groupChanges()).toEqual([]);
  const missing = Object.assign(new Error("no such table"), { code: "42P01" });
  cloud.places = missing;
  cloud.ownGroups = missing;
  cloud.statements = [];
  vi.resetModules();
  expect((await run()).status).toBe(0);
  expect(cloud.statements.filter((s) => s.startsWith("DELETE FROM platform.app_group"))).toEqual(
    [],
  );
});

it("ends no view while the member is not shut out, and for one app's files alone", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [], views: 3, listed: ["photos"] });
  cloud.keys = [`apps/photos/${USER}/a`];
  expect((await run()).status).toBe(1);
  cloud.listed = [];
  vi.resetModules();
  expect((await run("--apps-only", "photos")).status).toBe(0);
  expect(viewsDeleted()).toEqual([]);
});

it("deletes on a cloud from before the views, and nothing when they cannot be read", async () => {
  const missing = Object.assign(new Error("no such table"), { code: "42P01" });
  Object.assign(cloud, { finished: UPGRADED, running: [], views: missing });
  cloud.keys = [`common-data/${USER}/image/a`];
  expect((await run()).status).toBe(0);
  expect(cloud.deleted).toEqual(cloud.keys);
  Object.assign(cloud, { views: new Error("connection lost"), deleted: [] });
  vi.resetModules();
  expect((await run()).status).toBe(1);
  expect(cloud.deleted).toEqual([]);
});

it("works in the region of the deployment, which only the user pool's ID names", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [], keys: [`common-data/${USER}/image/a`] });
  expect((await run()).status).toBe(0);
  expect(cloud.regions).toEqual(["us-west-2", "us-west-2", "us-west-2"]);
});

/** The statements that change the member's row in `platform.accounts`. */
const accountChanges = () =>
  cloud.statements.filter((s) => /platform\.accounts/.test(s) && !s.startsWith("SELECT"));

it("clears the member's name and keeps the account's row, which limits its apps (ACCESS-623)", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [], named: true });
  cloud.keys = [`common-data/${USER}/image/a`];
  const { out, status } = await run();
  expect(status).toBe(0);
  expect(out).toContain("cleared the name");
  expect(accountChanges()).toEqual([
    "UPDATE platform.accounts SET display_name = NULL WHERE user_id = $1",
  ]);
});

it("keeps the member's name while the member is not shut out, and for one app's files alone", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [], named: true, listed: ["photos"] });
  cloud.keys = [`apps/photos/${USER}/a`];
  expect((await run()).status).toBe(1);
  cloud.listed = [];
  vi.resetModules();
  expect((await run("--apps-only", "photos")).status).toBe(0);
  expect(accountChanges()).toEqual([]);
});

it.each([["42P01"], ["42703"]])("deletes on a cloud from before the names (%s)", async (code) => {
  const named = Object.assign(new Error("not there"), { code });
  Object.assign(cloud, { finished: UPGRADED, running: [], named });
  cloud.keys = [`common-data/${USER}/image/a`];
  expect((await run()).status).toBe(0);
  expect(cloud.deleted).toEqual(cloud.keys);
  expect(accountChanges()).toEqual([]);
});

it("takes no set of an app's users for a member, so shared entries stay (ACCESS-643)", async () => {
  Object.assign(cloud, { finished: UPGRADED, running: [] });
  cloud.keys = ["apps/league/set-everyone/syncable/a"];
  const { argv } = process;
  process.argv = ["node", "clear-user-cloud-data.ts", "--user", "set-everyone", "--yes"];
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`exit ${String(code)}`);
  });
  try {
    await expect(import("../scripts/clear-user-cloud-data")).rejects.toThrow("exit 2");
  } finally {
    process.argv = argv;
    vi.restoreAllMocks();
  }
  expect(cloud.deleted).toEqual([]);
  expect(cloud.statements).toEqual([]);
});
