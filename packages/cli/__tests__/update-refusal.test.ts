/**
 * `starkeep update` of an app whose new version asks for a table that the
 * installed one cannot become: that app's folder and installs stay as they are.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const scratch = mkdtempSync(join(tmpdir(), "cli-update-refusal-"));
process.env.STARKEEP_DIR = join(scratch, "dot-starkeep");

const installed = vi.hoisted(() => ({
  local: null as null | Record<string, unknown>,
  cloud: null as null | Record<string, unknown>,
  others: [] as Record<string, unknown>[],
  reached: [] as string[],
}));

vi.mock("../src/app-steps", async (original) => ({
  ...(await original<typeof import("../src/app-steps")>()),
  requireDataServer: async () => {},
}));
vi.mock("@starkeep/operator/apps", async (original) => ({
  ...(await original<typeof import("@starkeep/operator/apps")>()),
  readRegistry: async () => (installed.local ? [installed.local] : []),
}));
vi.mock("../src/cloud", async (original) => ({
  ...(await original<typeof import("../src/cloud")>()),
  cloudInstalled: () => installed.cloud !== null,
  readCloudApps: async () => [installed.cloud, ...installed.others].filter((app) => app !== null),
  runCloud: async (_io: unknown, { owner }: { owner: string }) => {
    installed.reached.push(owner);
    if (installed.others.length > 0) return {};
    throw new Error("the update reached the cloud");
  },
}));

let main: typeof import("../src/main").main;
beforeAll(async () => {
  ({ main } = await import("../src/main"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

const manifest = (version: string, titleType: string, ...more: object[]) => ({
  id: "todo",
  name: "Todo",
  tier: "community",
  version,
  protocolMinVersion: "1.0.0",
  targets: ["local", "cloud"],
  infraRequirements: {
    appSpecificSyncable: {
      tables: [
        {
          name: "tasks",
          columns: [
            { name: "id", type: "text", notNull: true, primaryKey: true },
            { name: "title", type: titleType },
            ...more,
          ],
        },
      ],
    },
  },
});

const REFUSAL =
  'Todo cannot change the type of "title" in "tasks" from text to integer. Add a new field instead.';

describe("an update that the app's tables cannot follow", () => {
  let clone: string;
  let work: string;
  const publish = (next: object) => {
    writeFileSync(join(work, "starkeep.manifest.json"), JSON.stringify(next));
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "next");
    git(work, "push", "-q", "origin", "main");
  };
  const run = async (...args: string[]) => {
    let err = "";
    let out = "";
    const code = await main(["update", "--yes", ...args], {
      cwd: scratch,
      interactive: false,
      stdout: (t) => (out += t),
      stderr: (t) => (err += t),
    });
    return { code, err, out };
  };
  const update = (...flags: string[]) => run("todo", ...flags);

  beforeEach(() => {
    const dir = mkdtempSync(join(scratch, "case-"));
    work = join(dir, "work");
    clone = join(dir, "clone");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", join(dir, "upstream.git")]);
    execFileSync("git", ["clone", "-q", join(dir, "upstream.git"), work], { stdio: "ignore" });
    git(work, "checkout", "-q", "-B", "main");
    publish(manifest("1.0.0", "text"));
    execFileSync("git", ["clone", "-q", join(dir, "upstream.git"), clone]);
    const row = { appId: "todo", status: "active", manifest: manifest("1.0.0", "text") };
    installed.local = { ...row, sourceDir: clone };
    installed.others = [];
    installed.reached = [];
    installed.cloud = { ...row, folder: clone, webApp: true, behind: true, codeBehind: true };
  });

  it.each([
    ["on this computer", "--local"],
    ["in the cloud", "--cloud"],
  ])("[APP-LIFE-751] stops before the pull %s, and names the field", async (_, place) => {
    publish(manifest("2.0.0", "integer"));
    const before = git(clone, "rev-parse", "HEAD");
    const { code, err } = await update(place);
    expect(code).toBe(1);
    expect(err).toContain(REFUSAL);
    expect(err).toContain("No app changed.");
    expect(git(clone, "rev-parse", "HEAD")).toBe(before);
  });

  it("names one problem once, though both places have it", async () => {
    publish(manifest("2.0.0", "integer"));
    const { err } = await update();
    expect(err.split(REFUSAL)).toHaveLength(2);
  });

  it("[APP-LIFE-756] leaves out only the app that cannot follow, and ends with status 1", async () => {
    const other = { ...manifest("1.0.0", "text"), id: "notes", name: "Notes" };
    publish(manifest("2.0.0", "integer"));
    const before = git(clone, "rev-parse", "HEAD");
    for (const shares of [false, true]) {
      const dir = shares ? join(clone, "notes") : mkdtempSync(join(scratch, "notes-"));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "starkeep.manifest.json"), JSON.stringify(other));
      installed.others = [{ ...installed.cloud, appId: "notes", manifest: other, folder: dir }];
      installed.reached = [];
      const { code, err, out } = await run("--apps", "--cloud");
      expect(code).toBe(1);
      expect(err.split(REFUSAL)).toHaveLength(2);
      expect(git(clone, "rev-parse", "HEAD")).toBe(before);
      expect(out).toContain("Not updated: todo.");
      if (shares) {
        expect(installed.reached).toEqual([]);
        expect(out).toContain("Not updated: notes, which shares a repository with an app whose");
        expect(err).toContain("No app changed.");
      } else {
        expect(installed.reached.join()).toMatch(/^notes/);
        expect(err).toContain("The update left out todo.");
        expect(err).not.toContain("No app changed.");
      }
    }
  });

  it("names the app and the reason in the result of --json", async () => {
    publish(manifest("2.0.0", "integer"));
    const { code, out } = await update("--json");
    expect(code).toBe(1);
    const result = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .at(-1);
    expect(result).toMatchObject({ type: "result", ok: false });
    expect(JSON.stringify(result)).toContain(JSON.stringify({ todo: [REFUSAL] }));
  });

  it("[APP-LIFE-755] stops before a later version without a field, and takes a step back without it", async () => {
    const due = { name: "due", type: "timestamp" };
    installed.local = null;
    for (const [version, message] of [
      ["2.0.0", 'cannot leave out the field "due" of "tasks"'],
      ["0.9.0", "the update reached the cloud"],
    ] as const) {
      installed.cloud = { ...installed.cloud, manifest: manifest("1.0.0", "text", due) };
      publish(manifest(version, "text"));
      expect((await update("--cloud")).err, version).toContain(message);
    }
  });

  it("goes on with a new optional field", async () => {
    publish(manifest("2.0.0", "text", { name: "due", type: "timestamp" }));
    const before = git(clone, "rev-parse", "HEAD");
    const { err } = await update("--cloud");
    expect(err).toContain("the update reached the cloud");
    expect(git(clone, "rev-parse", "HEAD")).not.toBe(before);
  });
});
