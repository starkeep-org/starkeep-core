/**
 * The cloud targets of `install`, `uninstall`, `list` and `update`, at the CLI
 * layer: a real local data server and stand-in apps in git repositories, and
 * a stand-in for the cloud module, which records each cloud run instead of
 * deploying. The operations behind the runs have their own tests, and tier 3
 * drives a real one.
 */
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import {
  answering,
  git,
  portOf,
  result,
  root,
  served,
  standInRepo,
  starkeep,
  writeStandIn,
  type StandInRepo,
} from "./harness";

interface Run {
  name: string;
  input: Record<string, unknown>;
  owner: string;
  lock: string;
  command: string;
}

const cloud = vi.hoisted(() => ({
  apps: [] as Array<Record<string, unknown>>,
  /** The apps outside `apps` whose last cloud install or uninstall did not finish. */
  unfinished: [] as string[],
  runs: [] as Run[],
  /** The run name that fails, if any. */
  fail: null as string | null,
  /** The order of cloud runs and local steps, as the output shows them. */
  timeline: [] as string[],
  /** Whether an admin session is open, so the cloud's apps can be read. */
  signedIn: true,
  /** A stand-in for the platform checkout, so `--platform` pulls a throwaway repository. */
  platformRoot: null as string | null,
  /** Each cloud run's result, by the run's name. */
  results: {} as Record<string, unknown>,
}));

vi.mock("@starkeep/operator/repo-root", async (original) => {
  const real = await original<typeof import("@starkeep/operator/repo-root")>();
  return { ...real, repoRoot: () => cloud.platformRoot ?? real.repoRoot() };
});

vi.mock("../../src/commands/platform", async (original) => {
  const real = await original<typeof import("../../src/commands/platform")>();
  return {
    ...real,
    // The platform's own steps have their tests; here only their place in the order matters.
    applyPlatform: async () => {
      cloud.timeline.push("platform");
      return {
        restarted: [],
        bootstrap: "skipped",
        cloudDataServer: "skipped",
        drive: "skipped",
        backups: "skipped",
      };
    },
  };
});

vi.mock("../../src/cloud", async (original) => {
  const real = await original<typeof import("../../src/cloud")>();
  const { CliError } = await import("../../src/errors");
  return {
    ...real,
    cloudInstalled: () => true,
    adminSessionOpen: () => cloud.signedIn,
    readCloudApps: async () => (cloud.signedIn ? cloud.apps : null),
    cloudStepsUnfinished: async (_io: unknown, appId: string) => cloud.unfinished.includes(appId),
    runCloud: async (io: { event: (e: unknown) => void }, run: Run) => {
      cloud.runs.push(run);
      cloud.timeline.push(`cloud:${run.name}`);
      io.event({ type: "progress", message: `[cloud run] ${run.name}` });
      if (cloud.fail === run.name) throw new CliError("The cloud refused the deploy.");
      return cloud.results[run.name] ?? {};
    },
  };
});

const apps = join(root, "apps");
let dice: StandInRepo;

function deployedManifest(appId: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(join(apps, appId, "starkeep.manifest.json"), "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return null;
  }
}

/** A cloud registry row for `appId`, compared with its folder as `listCloudApps` does. */
function cloudRow(appId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    appId,
    version: "0.1.0",
    name: appId,
    installedAt: "2026-11-26T00:00:00.000Z",
    updatedAt: "2026-11-26T00:00:00.000Z",
    webApp: true,
    mobileApp: false,
    // The deployed manifest: the folder's own, as after a deploy from it.
    manifest: deployedManifest(appId),
    behind: false,
    codeBehind: false,
    folder: join(apps, appId),
    ...extra,
  };
}

/** Make the stand-in at `dir` ask for an offline copy, with the syncable table the copy needs. */
function offlineReady(dir: string): void {
  const path = join(dir, "starkeep.manifest.json");
  const manifest = JSON.parse(readFileSync(path, "utf8")) as {
    protocolMinVersion: string;
    infraRequirements: Record<string, unknown>;
  };
  manifest.protocolMinVersion = "1.2.0";
  manifest.infraRequirements.appSpecificSyncable = {
    tables: [{ name: "scores", columns: [{ name: "id", type: "text", primaryKey: true }] }],
  };
  manifest.infraRequirements.offline = { replica: true };
  writeFileSync(path, JSON.stringify(manifest, null, 2));
}

async function quietly(args: string[]) {
  const { main } = await import("../../src/main");
  let out = "";
  let err = "";
  const code = await main(args, {
    cwd: root,
    interactive: false,
    stdout: (t) => (out += t),
    stderr: (t) => (err += t),
  });
  return { code, out, err };
}

beforeAll(() => {
  dice = standInRepo(apps, "dice");
  writeStandIn(join(apps, "notes"), "notes");
  writeStandIn(join(apps, "tally"), "tally");
  offlineReady(join(apps, "tally"));
  const setup = starkeep(["setup", "--local", "--yes", "--no-link", "--no-install"]);
  expect(setup.code, setup.err).toBe(0);
  expect(starkeep(["source", "add", apps]).code).toBe(0);
});

afterAll(() => {
  starkeep(["stop"]);
});

beforeEach(() => {
  cloud.apps = [];
  cloud.unfinished = [];
  cloud.runs = [];
  cloud.fail = null;
  cloud.timeline = [];
  cloud.signedIn = true;
  cloud.platformRoot = null;
  cloud.results = {};
});

describe("install with a cloud target", () => {
  it.each([
    [["--cloud"], undefined],
    [["--web"], ["web"]],
    [["--mobile"], ["mobile"]],
  ])("asks once and installs the surfaces %s names (APP-LIFE-112)", async (flags, surfaces) => {
    const run = await answering(["install", "notes", ...flags], ["y"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Install Notes in the cloud?");
    expect(run.err.match(/Approve and install\? \[y\/N\]/g)).toHaveLength(1);
    expect(cloud.runs).toHaveLength(1);
    expect(cloud.runs[0]).toMatchObject({ name: "install-cloud-app", lock: "app-notes" });
    expect(cloud.runs[0]!.input.surfaces).toEqual(surfaces);
    expect(typeof cloud.runs[0]!.input.manifestDigest).toBe("string");
  });

  it("stops with status 3 before any deploy when no terminal can approve (APP-LIFE-247)", async () => {
    const run = await quietly(["install", "notes", "--cloud"]);
    expect(run.code).toBe(3);
    expect(run.err).toContain("Pass --yes to approve.");
    expect(cloud.runs).toHaveLength(0);
  });

  it("installs in the cloud first, then on this computer, with one consent (APP-LIFE-245)", async () => {
    const run = await answering(["install", "dice", "--local", "--cloud"], ["y", "n"]);
    expect(run.code, run.err).toBe(0);
    expect(run.err.match(/Approve and install\? \[y\/N\]/g)).toHaveLength(1);
    const cloudAt = run.out.indexOf("[cloud run] install-cloud-app");
    const localAt = run.out.indexOf("Installing Dice on this computer…");
    expect(cloudAt).toBeGreaterThanOrEqual(0);
    expect(localAt).toBeGreaterThan(cloudAt);
    expect(run.out.indexOf("Installed Dice.")).toBeGreaterThan(localAt);
    expect(cloud.runs[0]!.command).toBe("starkeep install dice --cloud");
  });

  it("leaves this computer as it was when the cloud step fails", async () => {
    cloud.fail = "install-cloud-app";
    const run = await quietly(["install", "notes", "--local", "--cloud", "--yes"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain("The cloud refused the deploy.");
    expect(run.out).not.toContain("Installing Notes on this computer");
    const list = result(starkeep(["list", "--json"]).out).data!.apps as Array<{
      appId: string;
      local: string;
    }>;
    expect(list.find((a) => a.appId === "notes")?.local).toBe("not installed");
  });
});

describe("a cloud install of an app whose manifest is not valid", () => {
  // STA-163: by id the command finds no app; by path it stops at the first error, without
  // the other errors or the warning.
  it.fails("lists every error and the warning, and deploys nothing (APP-LIFE-114)", async () => {
    const dir = join(apps, "broken");
    writeStandIn(dir, "broken");
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const path = join(dir, "starkeep.manifest.json");
    const manifest = JSON.parse(readFileSync(path, "utf8")) as {
      infraRequirements: Record<string, unknown>;
    };
    // Three errors that the schema lets through, and one warning.
    manifest.infraRequirements.fileAccessAll = true;
    manifest.infraRequirements.brokerPower = true;
    manifest.infraRequirements.fileAccess = [
      { types: ["other/other"], access: "read", rationale: "Reads every other file." },
      {
        types: ["image/png"],
        access: "readwrite",
        metadataWrite: true,
        rationale: "Edits the member's PNG files.",
      },
    ];
    writeFileSync(path, JSON.stringify(manifest, null, 2));

    // By id, as the scenario runs it, and by the folder's path.
    for (const ref of ["broken", dir]) {
      const run = await quietly(["install", ref, "--cloud", "--yes"]);
      const said = `${run.out}${run.err}`;
      expect(run.code, ref).not.toBe(0);
      expect(said, ref).toContain('type "other/other" is in the Drive-only');
      expect(said, ref).toContain("infraRequirements.fileAccessAll may only be true");
      expect(said, ref).toContain("infraRequirements.brokerPower may only be true");
      expect(said, ref).toContain("metadataWrite is redundant");
      expect(cloud.runs, ref).toHaveLength(0);
    }
  });
});

describe("the offline copy's consent (APP-LIFE-297, APP-LIFE-311)", () => {
  const copy =
    "  - Keeps a copy of your data for this app in each browser you use it in, so it works offline.";
  const shared = "  - Other apps on the shared address can read this copy.";

  it.each([
    [[], true],
    [["--shared-address"], true],
    [["--own-address"], false],
  ])("prints the offline lines for a cloud install %s", async (flags, sharedLine) => {
    const run = await answering(["install", "tally", "--cloud", ...flags], ["y"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(`Offline copy:\n${copy}`);
    // This test cloud has no custom domain, so its default is the shared address.
    expect(run.out.includes(shared)).toBe(sharedLine);
  });

  it("prints them for a local and cloud install, which asks once for both", async () => {
    const run = await answering(["install", "tally", "--local", "--cloud"], ["y", "n"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(`Offline copy:\n${copy}\n${shared}`);
    expect(run.err.match(/Approve and install\? \[y\/N\]/g)).toHaveLength(1);
    starkeep(["uninstall", "tally", "--local", "--yes"]);
  });

  it("asks at a cloud install of an app approved on this computer, and leaves the lines out of the local install", async () => {
    const local = await answering(["install", "tally", "--local"], ["y", "n"]);
    expect(local.code, local.err).toBe(0);
    expect(local.out).not.toContain("Offline copy:");
    const cloudRun = await answering(["install", "tally", "--cloud"], ["n"]);
    expect(cloudRun.out).toContain("Install Tally in the cloud?");
    expect(cloudRun.out).toContain(`Offline copy:\n${copy}`);
    expect(cloudRun.out).toContain("Not installed: Tally.");
    expect(cloud.runs).toHaveLength(0);
    starkeep(["uninstall", "tally", "--local", "--yes"]);
  });
});

describe("a cloud app's address (APP-LIFE-291, APP-LIFE-292)", () => {
  it("passes the address flag, or none, to the cloud install (APP-LIFE-291)", async () => {
    const cases: Array<[string[], string | undefined]> = [
      [[], undefined],
      [["--own-address"], "own"],
      [["--shared-address"], "shared"],
    ];
    for (const [flags, address] of cases) {
      cloud.runs = [];
      const run = await quietly(["install", "notes", "--cloud", "--yes", ...flags]);
      expect(run.code, `${flags.join(" ")}: ${run.err}`).toBe(0);
      expect(cloud.runs[0]!.input.address, flags.join(" ")).toBe(address);
    }
  });

  it("refuses both flags, and either flag without a cloud target, before any deploy", async () => {
    for (const args of [
      ["install", "notes", "--cloud", "--yes", "--own-address", "--shared-address"],
      ["install", "notes", "--local", "--yes", "--own-address"],
      ["update", "dice", "--local", "--shared-address"],
      ["update", "--apps", "--cloud", "--own-address"],
      ["update", "dice", "--cloud", "--default-address", "--own-address"],
      ["update", "dice", "--local", "--default-address"],
      ["install", "notes", "--cloud", "--yes", "--default-address"],
    ]) {
      const run = await quietly(args);
      expect(run.code, args.join(" ")).toBe(2);
    }
    expect(cloud.runs).toHaveLength(0);
  });

  it("moves a named app after its update", async () => {
    cloud.apps = [cloudRow("dice")];
    const run = await quietly(["update", "dice", "--cloud", "--own-address", "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(cloud.runs).toEqual([
      expect.objectContaining({
        name: "set-cloud-app-address",
        input: { appId: "dice", address: "own" },
        lock: "app-dice",
        command: "starkeep update dice --cloud --own-address",
      }),
    ]);
    expect(result(run.out).data).toMatchObject({ moved: ["dice"] });
  });
});

describe("a move to the shared address of an app that keeps offline copies (APP-LIFE-312)", () => {
  const moves = () => cloud.runs.filter((r) => r.name === "set-cloud-app-address");

  it("says other apps can read the copies, and moves nothing on a no", async () => {
    cloud.apps = [cloudRow("tally", { ownAddress: "tally.example.com" })];
    const run = await answering(["update", "tally", "--cloud", "--shared-address"], ["n"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Other apps on the shared address can read members' offline copies.");
    expect(run.out).not.toContain("keeps an offline copy");
    expect(run.err).toContain("Move tally to the shared address? [y/N]");
    expect(run.out).toContain("Not moved: tally.");
    expect(moves()).toHaveLength(0);
  });

  it("moves the app on a yes", async () => {
    cloud.apps = [cloudRow("tally", { ownAddress: "tally.example.com" })];
    const run = await answering(["update", "tally", "--cloud", "--shared-address"], ["y"]);
    expect(run.code, run.err).toBe(0);
    expect(moves()).toEqual([
      expect.objectContaining({ input: { appId: "tally", address: "shared" } }),
    ]);
  });

  it("needs --yes without a terminal, and moves with it", async () => {
    cloud.apps = [cloudRow("tally", { ownAddress: "tally.example.com" })];
    const refused = await quietly(["update", "tally", "--cloud", "--shared-address"]);
    expect(refused.code).toBe(3);
    expect(moves()).toHaveLength(0);
    const run = await quietly(["update", "tally", "--cloud", "--shared-address", "--yes"]);
    expect(run.code, run.err).toBe(0);
    expect(moves()).toHaveLength(1);
  });

  /** Tally's cloud row before its offline flag: the folder's manifest adds it. */
  const beforeTheFlag = () => {
    const manifest = deployedManifest("tally") as { infraRequirements: Record<string, unknown> };
    delete manifest.infraRequirements["offline"];
    return cloudRow("tally", { ownAddress: "tally.example.com", manifest });
  };

  it("asks when the update adds the offline flag in the same command", async () => {
    cloud.apps = [beforeTheFlag()];
    const run = await answering(["update", "tally", "--cloud", "--shared-address"], ["y", "n"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Other apps on the shared address can read members' offline copies.");
    expect(run.err).toContain("Move tally to the shared address? [y/N]");
    expect(run.out).toContain("Not moved: tally.");
    expect(moves()).toHaveLength(0);
  });

  it("asks nothing when the person declines the update that adds the flag", async () => {
    cloud.apps = [beforeTheFlag()];
    const run = await answering(["update", "tally", "--cloud", "--shared-address"], ["n"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Not updated: tally.");
    expect(run.out).not.toContain(
      "Other apps on the shared address can read members' offline copies.",
    );
    expect(cloud.runs.map((r) => r.name)).toEqual(["set-cloud-app-address"]);
  });

  it("asks nothing for an app without offline copies", async () => {
    cloud.apps = [cloudRow("dice", { ownAddress: "dice.example.com" })];
    const run = await quietly(["update", "dice", "--cloud", "--shared-address"]);
    expect(run.code, run.err).toBe(0);
    expect(moves()).toHaveLength(1);
  });
});

describe("an app that offers views again after a version without them (ACCESS-645)", () => {
  const path = () => join(apps, "tally", "starkeep.manifest.json");
  const sentence = "People who already view another person's scores in Tally will also see";
  let before: string;
  beforeEach(() => {
    before = readFileSync(path(), "utf8");
    const manifest = JSON.parse(before) as {
      protocolMinVersion: string;
      targets: string[];
      infraRequirements: Record<string, unknown>;
    };
    manifest.protocolMinVersion = "1.3.0";
    manifest.targets = ["local", "cloud"];
    manifest.infraRequirements.libraryViews = { consent: { library: "scores" } };
    writeFileSync(path(), JSON.stringify(manifest, null, 2));
  });
  afterEach(() => writeFileSync(path(), before));

  it.each([
    ["install", true],
    ["install", false],
    ["update", true],
    ["update", false],
  ] as const)("starkeep %s says so only when a view remains: %s", async (command, hasViews) => {
    cloud.apps = [cloudRow("tally", { manifest: JSON.parse(before), behind: true, hasViews })];
    const run = await answering([command, "tally", "--cloud"], ["n"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("You can let another person view your scores.");
    expect(run.out.includes(sentence)).toBe(hasViews);
    expect(cloud.runs).toHaveLength(0);
  });
});

describe("an app on an own address its app client cannot serve (STA-392)", () => {
  const moves = () => cloud.runs.filter((r) => r.name === "set-cloud-app-address");

  it("asks after the app's update whether to move it, and moves it on a yes (APP-LIFE-342)", async () => {
    // The folder holds new commits, so the update deploys (APP-LIFE-342's When).
    cloud.apps = [cloudRow("dice", { codeBehind: true, ownAddress: "dice.example.com" })];
    cloud.results["install-cloud-app"] = {
      ownAddressUnusable: { version: "0.12.0", offline: false },
    };
    const run = await answering(["update", "dice", "--cloud"], ["y"]);
    expect(run.code, run.err).toBe(0);
    expect(run.err).toContain("Move dice to the shared address? [y/N]");
    expect(moves()).toEqual([
      expect.objectContaining({
        input: { appId: "dice", address: "shared" },
        command: "starkeep update dice --cloud --shared-address",
      }),
    ]);
  });

  it("leaves the app where it is on Enter, and without a terminal (APP-LIFE-344)", async () => {
    // The folder holds new commits, so the update deploys (APP-LIFE-342's When).
    cloud.apps = [cloudRow("dice", { codeBehind: true, ownAddress: "dice.example.com" })];
    cloud.results["install-cloud-app"] = {
      ownAddressUnusable: { version: "0.12.0", offline: false },
    };
    const enter = await answering(["update", "dice", "--cloud"], [""]);
    expect(enter.code, enter.err).toBe(0);
    expect(enter.out).toContain("Not moved: dice.");
    const quiet = await quietly(["update", "dice", "--cloud"]);
    expect(quiet.code, quiet.err).toBe(0);
    expect(moves()).toEqual([]);
  });
});

describe("a cloud app's return to the default address (APP-LIFE-302)", () => {
  it("returns a named app to the deployment's default after its update", async () => {
    cloud.apps = [cloudRow("dice")];
    const run = await quietly(["update", "dice", "--cloud", "--default-address", "--json"]);
    expect(run.code, run.err).toBe(0);
    expect(cloud.runs).toEqual([
      expect.objectContaining({
        name: "set-cloud-app-address",
        input: { appId: "dice", address: "default" },
        lock: "app-dice",
        command: "starkeep update dice --cloud --default-address",
      }),
    ]);
    expect(result(run.out).data).toMatchObject({ moved: ["dice"] });
  });
});

describe("the list's cloud column", () => {
  it("shows each app's surfaces and which are behind, with a row for a cloud-only app (APP-LIFE-252)", async () => {
    cloud.apps = [
      cloudRow("dice", { mobileApp: true, codeBehind: true }),
      cloudRow("notes", { webApp: false }),
      cloudRow("ghost", { folder: null }),
    ];
    const run = await quietly(["list"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/^APP +SOURCE +LOCAL +CLOUD$/m);
    expect(run.out).toMatch(/^dice .* web\+mobile {2}\(behind\)$/m);
    expect(run.out).toMatch(/^notes .* data$/m);
    expect(run.out).toMatch(/^ghost /m);
  });
});

describe("the list without an admin session", () => {
  it("shows ? in the cloud column and warns, with no sign-in (APP-LIFE-253)", async () => {
    cloud.signedIn = false;
    const run = await quietly(["list"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/^dice .* \?$/m);
    expect(run.out).toMatch(/^notes .* \?$/m);
    expect(run.err).toContain("Sign in with `starkeep login --admin` to see the CLOUD column.");
  });
});

describe("uninstall with a cloud target", () => {
  it("says an app the cloud does not hold is not installed there (APP-LIFE-254)", async () => {
    const run = await quietly(["uninstall", "notes", "--cloud"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain("notes is not installed in the cloud.");
    expect(cloud.runs).toHaveLength(0);
  });

  it("uninstalls an app whose first cloud install failed (APP-LIFE-506)", async () => {
    cloud.unfinished = ["notes"];
    const run = await quietly(["uninstall", "notes", "--cloud"]);
    expect(run.code, run.err).toBe(0);
    expect(cloud.runs.map((r) => [r.name, r.input])).toEqual([
      ["uninstall-cloud-app", { appId: "notes" }],
    ]);
  });

  it("refuses to remove one surface of an app whose first cloud install failed (APP-LIFE-507)", async () => {
    cloud.unfinished = ["notes"];
    const run = await quietly(["uninstall", "notes", "--web"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain(
      "The last install or uninstall of notes in the cloud did not finish. Remove the whole app: starkeep uninstall notes --cloud",
    );
    expect(cloud.runs).toHaveLength(0);
  });

  it("uninstalls a half-installed app before it deletes the data, and says first that earlier data goes too (APP-LIFE-509)", async () => {
    cloud.unfinished = ["notes"];
    const argv = ["uninstall", "notes", "--cloud", "--delete-data"];
    const refused = await answering(argv, ["nope"]);
    expect(refused.code).toBe(1);
    expect(refused.out + refused.err).toContain(
      "The deletion also removes any data kept from an earlier install of notes.",
    );
    expect(cloud.runs).toHaveLength(0);

    const run = await answering(argv, ["notes"]);
    expect(run.code, run.err).toBe(0);
    expect(cloud.runs.map((r) => r.name)).toEqual(["uninstall-cloud-app", "delete-app-data"]);
  });

  it("removes the app from the cloud and keeps its data (APP-LIFE-153)", async () => {
    cloud.apps = [cloudRow("notes")];
    const run = await quietly(["uninstall", "notes", "--cloud"]);
    expect(run.code, run.err).toBe(0);
    expect(cloud.runs.map((r) => r.name)).toEqual(["uninstall-cloud-app"]);
  });

  it("asks for the id before any change, and a mismatch removes nothing", async () => {
    cloud.apps = [cloudRow("dice")];
    const run = await answering(
      ["uninstall", "dice", "--local", "--cloud", "--delete-data"],
      ["nope"],
    );
    expect(run.code).toBe(1);
    expect(run.err).toContain("Type dice to delete its data on this computer and in the cloud:");
    expect(run.err).toContain(
      "Nothing changed: the typed id did not match, so dice stays installed with its data.",
    );
    expect(cloud.runs).toHaveLength(0);
    const list = result(starkeep(["list", "--json"]).out).data!.apps as Array<{
      appId: string;
      local: string;
    }>;
    expect(list.find((a) => a.appId === "dice")?.local).toBe("installed");
  });

  it("deletes cloud data without a terminal only with --yes (APP-LIFE-162)", async () => {
    cloud.apps = [cloudRow("notes")];
    const run = await quietly(["uninstall", "notes", "--cloud", "--delete-data"]);
    expect(run.code).toBe(3);
    expect(run.err).toContain(
      "Type the app id to delete its data. No terminal is attached to answer. Pass --yes to delete without typing the app id.",
    );
    expect(cloud.runs).toHaveLength(0);
    const yes = await quietly(["uninstall", "notes", "--cloud", "--delete-data", "--yes"]);
    expect(yes.code, yes.err).toBe(0);
    expect(cloud.runs.map((r) => r.name)).toEqual(["uninstall-cloud-app", "delete-app-data"]);
    expect(cloud.runs[1]!.input.confirm).toBe("notes");
  });

  it("previews the cloud data of an app the cloud no longer runs before it asks", async () => {
    const run = await answering(["uninstall", "notes", "--cloud", "--delete-data"], ["notes"]);
    expect(run.code, run.err).toBe(0);
    expect(cloud.runs.map((r) => [r.name, r.input.preview ?? r.input.confirm])).toEqual([
      ["delete-app-data", true],
      ["delete-app-data", "notes"],
    ]);
  });
});

describe("update with a cloud install", () => {
  it("updates the cloud first, then this computer (APP-LIFE-256)", async () => {
    dice.publish({ version: "v2" });
    cloud.apps = [cloudRow("dice")];
    const run = await quietly(["update", "dice"]);
    expect(run.code, run.err).toBe(0);
    const cloudAt = run.out.indexOf("Updating dice in the cloud (web)…");
    expect(cloudAt).toBeGreaterThanOrEqual(0);
    expect(run.out.indexOf("Updated dice.")).toBeGreaterThan(cloudAt);
    // The cloud read happened before the pull, so the pull forces the redeploy.
    expect(cloud.runs.map((r) => r.name)).toEqual(["install-cloud-app"]);
    expect(cloud.runs[0]!.input.surfaces).toEqual(["web"]);
  });

  it("spares a cloud install that already runs the folder (APP-LIFE-257)", async () => {
    cloud.apps = [cloudRow("dice")];
    const run = await quietly(["update", "dice", "--cloud"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("dice: the cloud already runs this folder.");
    expect(cloud.runs).toHaveLength(0);
  });

  it("redeploys only the surfaces the app has in the cloud (APP-LIFE-259)", async () => {
    cloud.apps = [cloudRow("dice", { behind: true, mobileApp: false })];
    const run = await quietly(["update", "dice", "--cloud"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Updating dice in the cloud (web)…");
    expect(cloud.runs[0]!.input.surfaces).toEqual(["web"]);
  });

  it("names the folder a cloud-only app needs (APP-LIFE-260)", async () => {
    cloud.apps = [cloudRow("ghost", { folder: null })];
    const run = await quietly(["update", "ghost", "--cloud"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain(
      "ghost is installed in the cloud, but no discovery folder holds it. Add its folder with `starkeep source add <dir>`.",
    );
    expect(cloud.runs).toHaveLength(0);
  });

  it("updates only the cloud with --cloud, and only this computer with --local (APP-LIFE-261)", async () => {
    cloud.apps = [cloudRow("dice", { behind: true })];
    const onlyCloud = await quietly(["update", "dice", "--cloud"]);
    expect(onlyCloud.code, onlyCloud.err).toBe(0);
    expect(cloud.runs).toHaveLength(1);
    expect(onlyCloud.out).not.toContain("Updated dice.");
    cloud.runs = [];
    const onlyLocal = await quietly(["update", "dice", "--local"]);
    expect(onlyLocal.code, onlyLocal.err).toBe(0);
    expect(cloud.runs).toHaveLength(0);
  });

  it("asks before the pull when the cloud gets new access, and a no leaves both places and the folder (APP-LIFE-258)", async () => {
    const before = dice.head();
    dice.publish({ version: "v3", reads: ["image/png", "video/mp4"] });
    cloud.apps = [
      cloudRow("dice", {
        manifest: {
          id: "dice",
          infraRequirements: {
            fileAccess: [{ types: ["image/png"], access: "read", rationale: "x" }],
          },
        },
      }),
    ];
    const run = await answering(["update", "dice"], ["n"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(
      "dice's new version asks for different access here and in the cloud:",
    );
    expect(run.err).toContain("Approve dice's new access and update? [y/N]");
    expect(run.out).toContain("Not updated: dice.");
    expect(dice.head()).toBe(before);
    expect(cloud.runs).toHaveLength(0);
  });

  it("keeps this computer on the old version when the cloud deploy fails, and says so (APP-LIFE-274)", async () => {
    // The folder already holds its upstream, so the update pulls nothing.
    git(dice.clone, "pull", "-q", "--ff-only");
    cloud.apps = [cloudRow("dice", { behind: true })];
    cloud.fail = "install-cloud-app";
    const run = await quietly(["update", "dice", "--yes"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain("The cloud refused the deploy.");
    expect(run.err).toContain(
      "dice stays on the old version on this computer, because its cloud update failed.",
    );
    expect(run.err).not.toContain("--to");
    expect(run.out).not.toContain("Updated dice.");
  });

  it("names the return when the failed cloud update follows a pull (APP-LIFE-274)", async () => {
    const before = dice.head();
    dice.publish({ version: "v4" });
    cloud.apps = [cloudRow("dice")];
    cloud.fail = "install-cloud-app";
    const run = await quietly(["update", "dice", "--yes"]);
    expect(run.code).toBe(1);
    expect(run.err).toContain(
      `The folder holds the pulled code. \`starkeep update dice --to ${before.slice(0, 8)}\` returns it.`,
    );
    expect(run.out).not.toContain("Updated dice.");
    const back = await quietly(["update", "dice", "--local", "--yes", "--to", before.slice(0, 8)]);
    expect(back.code, back.err).toBe(0);
    expect(dice.head()).toBe(before);
  });

  it("warns after a local-only update that the cloud runs older code, through an open session only (APP-LIFE-278)", async () => {
    dice.publish({ version: "v5" });
    cloud.apps = [cloudRow("dice", { behind: true })];
    const run = await quietly(["update", "dice", "--local", "--yes"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out.trim().endsWith("Updated dice.")).toBe(true);
    expect(run.err).toContain(
      "dice runs older code in the cloud. Until the cloud catches up, this computer's uploads for dice can stall. Run `starkeep update dice --cloud`.",
    );
    expect(cloud.runs).toHaveLength(0);

    dice.publish({ version: "v6" });
    cloud.signedIn = false;
    const quiet = await quietly(["update", "dice", "--local", "--yes"]);
    expect(quiet.code, quiet.err).toBe(0);
    expect(quiet.err).not.toContain("runs older code in the cloud");
  });

  it("warns after a local-only return that the cloud runs other code, and names the cloud's own return (APP-LIFE-281)", async () => {
    const older = dice.head();
    dice.publish({ version: "v8" });
    expect((await quietly(["update", "dice", "--local", "--yes"])).code).toBe(0);
    cloud.apps = [cloudRow("dice", { behind: true })];
    const short = older.slice(0, 8);
    const run = await quietly(["update", "dice", "--local", "--yes", "--to", short]);
    expect(run.code, run.err).toBe(0);
    expect(dice.head()).toBe(older);
    expect(run.err).toContain(
      `dice runs other code in the cloud than this folder now holds. To move the cloud there too, run \`starkeep update dice --cloud --to ${short}\`.`,
    );
    expect(run.err).not.toContain("runs older code in the cloud");
    expect(cloud.runs).toHaveLength(0);
  });

  it("returns an app to an older commit in the cloud without --force, naming the commits the guard may drop (APP-LIFE-242)", async () => {
    const newer = dice.head();
    dice.publish({ version: "v7" });
    expect((await quietly(["update", "dice", "--local", "--yes"])).code).toBe(0);
    cloud.apps = [cloudRow("dice")];
    const upstream = dice.head();
    const run = await quietly(["update", "dice", "--to", newer, "--yes"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain(
      `Moved ${dice.clone}: ${upstream.slice(0, 8)} → ${newer.slice(0, 8)}.`,
    );
    expect(dice.head()).toBe(newer);
    expect(cloud.runs.map((r) => r.name)).toEqual(["install-cloud-app"]);
    expect(cloud.runs[0]!.input.allowBackward).toBeUndefined();
    expect(cloud.runs[0]!.input.heldCommits).toEqual([upstream]);
    expect(run.out.indexOf("Updating dice in the cloud")).toBeLessThan(
      run.out.indexOf("Updated dice."),
    );
  });
});

describe("update --redeploy-apps", () => {
  let todo: StandInRepo;
  let platform: StandInRepo;

  beforeAll(() => {
    todo = standInRepo(apps, "todo");
    platform = standInRepo(join(root, "platform-checkout"), "platform");
    expect(starkeep(["install", "todo", "--local", "--yes"]).code).toBe(0);
  });

  afterAll(() => {
    starkeep(["stop", "dice", "todo"]);
  });

  /** The apps each cloud run deployed, in order. */
  const deployed = () => cloud.runs.map((r) => r.input.appId);

  it("refuses the flag without apps to redeploy", async () => {
    const run = await quietly(["update", "--platform", "--redeploy-apps"]);
    expect(run.code).toBe(2);
    expect(run.err).toContain(
      "--redeploy-apps redeploys apps, so name them, or pass --apps or --all with it.",
    );
  });

  it("redeploys a cloud install that already runs the folder (APP-LIFE-282)", async () => {
    // Bring the folder to its upstream, then let the cloud hold the same code.
    expect((await quietly(["update", "dice", "--local", "--yes"])).code).toBe(0);
    cloud.apps = [cloudRow("dice")];
    const spared = await quietly(["update", "dice", "--cloud"]);
    expect(spared.out).toContain("dice: the cloud already runs this folder.");
    expect(cloud.runs).toHaveLength(0);

    const run = await quietly(["update", "dice", "--cloud", "--redeploy-apps"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain("Updating dice in the cloud (web)…");
    expect(run.out).not.toContain("dice: the cloud already runs this folder.");
    expect(deployed()).toEqual(["dice"]);
    expect(cloud.runs[0]!.input.surfaces).toEqual(["web"]);
  });

  it("restarts a running app whose folder did not change (APP-LIFE-283)", async () => {
    expect(starkeep(["start", "dice"]).code).toBe(0);
    const spared = await quietly(["update", "dice", "--local"]);
    expect(spared.out).toContain("dice is up to date.");
    expect(spared.out).not.toContain("Stopping dice…");

    const run = await quietly(["update", "dice", "--local", "--redeploy-apps"]);
    expect(run.code, run.err).toBe(0);
    const stopped = run.out.indexOf("Stopping dice…");
    expect(stopped).toBeGreaterThanOrEqual(0);
    expect(run.out.slice(stopped)).toMatch(/Started dice on http:\/\/localhost:\d+\./);
    const port = portOf("dice");
    expect(port).not.toBeNull();
    expect(await served(port!)).not.toBeNull();
    expect(cloud.runs).toHaveLength(0);
  });

  it("deploys each app once, after the platform, and restarts both here (APP-LIFE-284)", async () => {
    cloud.platformRoot = platform.clone;
    expect(starkeep(["start", "todo"]).code).toBe(0);
    dice.publish({ version: "v8" });
    cloud.apps = [cloudRow("dice"), cloudRow("todo")];
    const run = await quietly(["update", "--all", "--redeploy-apps", "--yes"]);
    expect(run.code, run.err).toBe(0);
    expect(cloud.timeline[0]).toBe("platform");
    expect([...deployed()].sort()).toEqual(["dice", "todo"]);
    expect(dice.head()).toBe(git(dice.work, "rev-parse", "HEAD"));
    for (const id of ["dice", "todo"]) {
      const stopped = run.out.indexOf(`Stopping ${id}…`);
      expect(stopped, id).toBeGreaterThanOrEqual(0);
      expect(run.out.slice(stopped)).toMatch(
        new RegExp(`Started ${id} on http://localhost:\\d+\\.`),
      );
      expect(portOf(id), id).not.toBeNull();
    }
    expect(await served(portOf("dice")!)).toContain("v8");
  });

  it("never installs an app in a place it lacks (APP-LIFE-285)", async () => {
    cloud.apps = [];
    const run = await quietly(["update", "todo", "--redeploy-apps"]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/Started todo on http:\/\/localhost:\d+\./);
    expect(cloud.runs).toHaveLength(0);
  });
});
