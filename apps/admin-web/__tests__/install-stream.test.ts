/**
 * The three install routes that stream a Pulumi run to the browser:
 * `/api/cloud-data-server/install`, `/api/drive/install` and
 * `/api/apps/[appId]/cloud-install`.
 *
 * They share one design and it is the interesting part. Each runs its
 * installer **detached**, with the run's output and exit code on disk under
 * `~/.starkeep/installs/` (see `@starkeep/operator/runs`). A browser which
 * suspends — a closed laptop during a ten-minute deploy — reattaches to the run
 * in progress instead of starting a second one on top of it, and so does a
 * browser whose admin-web restarted mid-run. A second concurrent Pulumi run
 * against one stack is the failure this prevents.
 *
 * The child is faked (see `fake-spawn.ts`); these routes really do run Pulumi
 * against an AWS account otherwise.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jsonRequest, makeAppDir, makeDataDir, testAppManifest } from "./helpers";
import { lastChild, resetSpawns, spawnedChildren, type FakeChild } from "./fake-spawn";
import { lines, readSse } from "./sse";
import { readFolderManifest } from "@starkeep/admin-installer/app-discovery";
import { manifestDigest } from "@starkeep/admin-installer/manifest-approval";
import { encodeEventLine, type OperationEvent } from "@starkeep/operator/events";
import { FAKE_ADMIN, FAKE_ADMIN_CREDENTIALS, signInFake, signOutFake } from "./fake-admin-session";
vi.mock("@starkeep/operator/admin-session", async (original) =>
  (await import("./fake-admin-session")).fakeAdminSessionModule(await original()),
);

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: (await import("./fake-spawn")).fakeSpawn,
}));

const dataDir = makeDataDir("adminweb-install-stream-");
const configPath = join(dataDir, "config.json");
process.env.STARKEEP_DIR = dataDir;
// Nothing listens here: no app is installed, so the route resolves through the scan.
process.env.STARKEEP_LOCAL_DATA_SERVER_URL = "http://127.0.0.1:9";

// The apps an app install can name. The route resolves the app's folder and
// passes it to the installer with --app-dir.
const appsDir = join(dataDir, "apps");
const photosDir = makeAppDir(appsDir, "photos", testAppManifest({ id: "photos", name: "Photos" }));
const diceDir = makeAppDir(appsDir, "dice", testAppManifest({ id: "dice", name: "Dice" }));
// An app with a pnpm lockfile, whose dependency install Install runs first.
writeFileSync(join(diceDir, "package.json"), "{}");
writeFileSync(join(diceDir, "pnpm-lock.yaml"), "");
// An app whose manifest names a command off the approved list.
makeAppDir(
  appsDir,
  "odd",
  testAppManifest({ id: "odd", name: "Odd", installDependencies: { command: "make" } }),
);

/** The validated manifest in `dir`, or undefined when it holds none. */
function validManifest(dir: string) {
  const folder = readFolderManifest(dir);
  return folder.kind === "valid" ? folder.manifest : undefined;
}

/** The digest the route passes for the manifest in `dir`. */
function digestOf(dir: string): string {
  return manifestDigest(validManifest(dir)!);
}

/** The operation a spawned child runs, and its input. */
function operationOf(child: FakeChild): { name: string; input: Record<string, unknown> } {
  const at = child.args.indexOf("run-operation");
  expect(at, `run-operation in ${child.args.join(" ")}`).toBeGreaterThan(-1);
  return {
    name: child.args[at + 1]!,
    input: JSON.parse(child.args[at + 2]!) as Record<string, unknown>,
  };
}

/** The line an operation writes for its result. */
function resultLine(result: Omit<Extract<OperationEvent, { type: "result" }>, "type">): string {
  return `${encodeEventLine({ type: "result", ...result })}\n`;
}

/** Everything the two later passes require of the earlier one. */
const FULL_CONFIG = {
  stackPrefix: "sktest",
  userPoolId: "us-east-2_abc123",
  auroraEndpoint: "abc.dsql.us-east-2.on.aws",
  s3Bucket: "sktest-files",
  apiGatewayId: "gw123",
  apiGatewayUrl: "https://gw123.execute-api.us-east-2.amazonaws.com",
  publicBaseUrl: "https://d111.cloudfront.net",
  authorizerId: "auth123",
  sessionAuthorizerId: "sess123",
  apiGatewayExecutionArn: "arn:aws:execute-api:us-east-2:1:gw123",
  appParentDirs: [appsDir],
};

function writeConfig(config: unknown): void {
  writeFileSync(configPath, typeof config === "string" ? config : JSON.stringify(config));
}

type Call = (body?: Record<string, unknown>) => Promise<Response>;

// The routes mint the signed-in admin's credentials (`fake-admin-session.ts`).
const CREDS = {};

let cloudDataServer: Call;
let drive: Call;
let appInstall: Call;
let depsPlan: (appId: string) => Promise<Response>;
let depsInstall: (appId: string, body?: Record<string, unknown>) => Promise<Response>;

beforeAll(async () => {
  const cds = await import("../src/routes/cloud-data-server-install");
  cloudDataServer = (body = {}) =>
    (cds.POST as unknown as (r: Request) => Promise<Response>)(
      jsonRequest("/api/cloud-data-server/install", { ...CREDS, ...body }),
    );

  const dr = await import("../src/routes/drive-install");
  drive = (body = {}) =>
    (dr.POST as unknown as (r: Request) => Promise<Response>)(
      jsonRequest("/api/drive/install", { ...CREDS, ...body }),
    );

  const deps = await import("../src/routes/apps-dependencies");
  depsPlan = async (appId) =>
    deps.GET(new Request("http://localhost/"), { params: Promise.resolve({ appId }) });
  depsInstall = async (appId, body = {}) =>
    deps.POST(jsonRequest(`/api/apps/${appId}/dependencies`, body), {
      params: Promise.resolve({ appId }),
    });

  const app = await import("../src/routes/apps-cloud-install");
  appInstall = (body = {}) => {
    const appId = (body.appId as string) ?? "photos";
    // The dialog or tile approves the manifest the app's folder holds, unless
    // the test names another one or leaves it out.
    const approvedManifest =
      "approvedManifest" in body ? body.approvedManifest : validManifest(join(appsDir, appId));
    return (
      app.POST as unknown as (
        r: Request,
        ctx: { params: Promise<{ appId: string }> },
      ) => Promise<Response>
    )(
      jsonRequest(`/api/apps/${appId}/cloud-install`, {
        ...CREDS,
        ...body,
        approvedManifest,
      }),
      { params: Promise.resolve({ appId }) },
    );
  };
});

beforeEach(() => {
  resetSpawns();
  writeConfig(FULL_CONFIG);
  // Each test starts with no run on disk.
  rmSync(join(dataDir, "installs"), { recursive: true, force: true });
});

afterEach(async () => {
  // A run left going would read as in progress to the next test — which is
  // the very thing the reattach path keys off.
  for (const child of spawnedChildren()) child.exit(0);
});

/** Drive the stream to completion so the route's module state is cleared. */
async function finish(res: Response, child: FakeChild, code = 0) {
  const stream = readSse(res);
  child.exit(code);
  return stream.rest();
}

describe("an admin session is required before anything spawns", () => {
  it.each([
    ["cloud-data-server", () => cloudDataServer()],
    ["drive", () => drive()],
    ["an app", () => appInstall()],
  ])("%s answers 401 JSON, not an event stream", async (_label, call) => {
    signOutFake();
    try {
      const res = await call();
      expect(res.status).toBe(401);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(((await res.json()) as { code: string }).code).toBe("NOT_SIGNED_IN");
      expect(spawnedChildren()).toHaveLength(0);
    } finally {
      signInFake();
    }
  });
});

describe("the cloud-data-server pass", () => {
  it("refuses before the wizard has written a config", async () => {
    rmSync(configPath, { force: true });
    const res = await cloudDataServer();
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("config.json not found");
  });

  it("refuses before the Stack outputs step, naming the step", async () => {
    writeConfig({ stackPrefix: "sktest" });
    const res = await cloudDataServer();
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain("Stack outputs");
  });

  it("runs the installer operation, in the region the pool id implies", async () => {
    const res = await cloudDataServer();
    const child = lastChild();
    expect(child.command).toBe("pnpm");
    // A real install is never ephemeral: nothing in the input can ask for it.
    expect(operationOf(child)).toEqual({ name: "install-cloud-data-server", input: {} });
    expect(child.options.env).toMatchObject({
      AWS_ACCESS_KEY_ID: "AKIAFAKEADMIN",
      AWS_REGION: "us-east-2",
    });
    await finish(res, child);
  });

  it.each(["on", "off"] as const)(
    "hands the cost report switch's %s to the operation (CLOUD-SETUP-202, CLOUD-SETUP-204)",
    async (costReport) => {
      const res = await cloudDataServer({ costReport });
      const child = lastChild();
      expect(operationOf(child)).toEqual({
        name: "install-cloud-data-server",
        input: { costReport },
      });
      await finish(res, child);
    },
  );

  // A cost report change that followed another caller's update would report
  // success, although that update carries no costReport and leaves the switch.
  it.each(["on", "off"] as const)(
    "refuses a cost report change to %s with 409 while another cloud data server update runs, and starts nothing (CLOUD-SETUP-209)",
    async (costReport) => {
      const first = await cloudDataServer();
      const child = lastChild();
      readSse(first);

      const change = await cloudDataServer({ costReport });
      expect(change.status).toBe(409);
      expect(((await change.json()) as { error: string }).error).toBe(
        "Another cloud install is running (cloud data server install). Try again once it ends.",
      );
      expect(spawnedChildren()).toHaveLength(1);
      child.exit(0);
    },
  );

  // The admin's sign-in takes a moment, and another update may start in it.
  it("refuses a cost report change when another update starts while the change signs in (CLOUD-SETUP-209)", async () => {
    const plain = cloudDataServer();
    const change = cloudDataServer({ costReport: "on" });
    const first = await plain;
    const child = lastChild();
    readSse(first);
    const refused = await change;
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { error: string }).error).toBe(
      "Another cloud install is running (cloud data server install). Try again once it ends.",
    );
    expect(spawnedChildren()).toHaveLength(1);
    expect(operationOf(child).input).toEqual({});
    child.exit(0);
  });

  it("refuses a cost report change while another change runs, even to the same value", async () => {
    const first = await cloudDataServer({ costReport: "on" });
    const child = lastChild();
    readSse(first);
    const again = await cloudDataServer({ costReport: "on" });
    expect(again.status).toBe(409);
    expect(spawnedChildren()).toHaveLength(1);
    child.exit(0);
  });

  it("lets the switch's own reattach follow its cost report change", async () => {
    const first = await cloudDataServer({ costReport: "off" });
    const child = lastChild();
    readSse(first);
    const again = await cloudDataServer({ costReport: "off", reattach: true });
    expect(again.status).toBe(200);
    const stream = readSse(again);
    expect(JSON.parse((await stream.next())!.data)).toBe("[Reconnected to in-progress install]");
    expect(spawnedChildren()).toHaveLength(1);
    child.exit(0);
    expect((await stream.rest()).at(-1)!.event).toBe("done");
  });

  it.each([["yes"], [true], [""], [null]])(
    "refuses a costReport of %j with 400 and starts no run",
    async (costReport) => {
      const res = await cloudDataServer({ costReport });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("costReport must be on or off.");
      expect(spawnedChildren()).toHaveLength(0);
    },
  );

  it("ends with the outputs the wizard needs, read back off the config the run wrote", async () => {
    const res = await cloudDataServer();
    const child = lastChild();
    const stream = readSse(res);
    child.say("Deploying…\n");
    // The installer rewrites the config before exiting; the route reads it
    // afterwards rather than parsing them out of the log.
    writeConfig({ ...FULL_CONFIG, s3Bucket: "sktest-files-new" });
    child.exit(0);
    const events = await stream.rest();
    const done = events.at(-1)!;
    expect(done.event).toBe("done");
    expect(JSON.parse(done.data)).toMatchObject({
      bucketName: "sktest-files-new",
      auroraHostname: FULL_CONFIG.auroraEndpoint,
      apiGatewayUrl: FULL_CONFIG.apiGatewayUrl,
      publicBaseUrl: FULL_CONFIG.publicBaseUrl,
      sessionAuthorizerId: FULL_CONFIG.sessionAuthorizerId,
    });
  });

  it("sends a redeploy with an upgrade that changes stored data pending to the command (CLOUD-SETUP-218)", async () => {
    const res = await cloudDataServer();
    const child = lastChild();
    const stream = readSse(res);
    expect(operationOf(child).input.allowBreaking).toBeUndefined();
    child.say(
      resultLine({
        ok: false,
        error: {
          message: "This update changes stored data. Run `starkeep update --platform`.",
          code: "REFUSED",
        },
      }),
    );
    child.exit(1);
    const events = await stream.rest();
    expect(events.at(-1)!.event).toBe("error");
    expect(JSON.parse(events.at(-1)!.data)).toEqual({
      message: "This update changes stored data. Run `starkeep update --platform`.",
      code: "REFUSED",
    });
  });

  it("reports an error rather than a done when the outputs cannot be read back", async () => {
    // A run that succeeded and left an unreadable config is not a success the
    // wizard can act on: its next step needs those outputs.
    const res = await cloudDataServer();
    const child = lastChild();
    const stream = readSse(res);
    writeConfig("{ not json");
    child.exit(0);
    const events = await stream.rest();
    expect(events.at(-1)!.event).toBe("error");
    expect(JSON.parse(events.at(-1)!.data).message).toContain("reading outputs failed");
  });
});

describe("the Drive pass", () => {
  it("refuses until the cloud-data-server pass has left its outputs behind", async () => {
    writeConfig({ userPoolId: "us-east-2_abc123" });
    const res = await drive();
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "run the cloud-data-server install first",
    );
    expect(spawnedChildren()).toHaveLength(0);
  });

  it("runs the Drive installer and ends with a bare done", async () => {
    const res = await drive();
    const child = lastChild();
    expect(operationOf(child)).toEqual({ name: "install-drive", input: {} });
    const events = await finish(res, child);
    expect(events.at(-1)).toEqual({ event: "done", data: "{}" });
  });
});

describe("an app install", () => {
  it("reads the app id from the path and passes it to the installer", async () => {
    // The id arrives as a promise of the route parameters. A router change
    // reshapes that argument, and nothing else would catch a mis-wire.
    const res = await appInstall({ appId: "dice" });
    const child = lastChild();
    expect(operationOf(child)).toEqual({
      name: "install-cloud-app",
      input: { appId: "dice", appDir: diceDir, manifestDigest: digestOf(diceDir) },
    });
    await finish(res, child);
  });

  it("names the app in its done event, so a client can tell two installs apart", async () => {
    const res = await appInstall({ appId: "dice" });
    const events = await finish(res, lastChild());
    expect(events.at(-1)!.event).toBe("done");
    expect(JSON.parse(events.at(-1)!.data)).toEqual({ appId: "dice" });
  });

  it("passes the folder the scan found, so the installer deploys the copy the Dashboard shows", async () => {
    const res = await appInstall({ appId: "photos" });
    const child = lastChild();
    expect(operationOf(child).input.appDir).toBe(photosDir);
    await finish(res, child);
  });

  // The route deploys only the manifest the person approved, and hands the
  // CLI its digest so a folder that changes after this check deploys nothing.
  it("passes the digest of the folder's manifest it checked", async () => {
    const res = await appInstall({ appId: "photos" });
    const child = lastChild();
    expect(operationOf(child).input.manifestDigest).toBe(digestOf(photosDir));
    await finish(res, child);
  });

  it("refuses a folder that changed after the approval, and spawns nothing", async () => {
    const res = await appInstall({
      appId: "photos",
      approvedManifest: testAppManifest({ id: "photos", name: "Photos", version: "9.9.9" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: `App photos's folder ${photosDir} changed after you approved its manifest. Review the new manifest and deploy again.`,
      // The code tells the client its card is stale, so it re-reads the folder.
      code: "MANIFEST_NOT_APPROVED",
    });
    expect(spawnedChildren()).toHaveLength(0);
  });

  it("refuses a request that names no approved manifest, and spawns nothing", async () => {
    const res = await appInstall({ appId: "photos", approvedManifest: undefined, approved: true });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(
      "the manifest the user approved",
    );
    expect(spawnedChildren()).toHaveLength(0);
  });

  it("refuses an app the scan does not find, and spawns nothing", async () => {
    const res = await appInstall({ appId: "no-such-app" });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain("no-such-app");
    expect(spawnedChildren()).toHaveLength(0);
  });

  it.each([
    [["web"], ["web"]],
    [["mobile"], ["mobile"]],
    [
      ["web", "mobile"],
      ["web", "mobile"],
    ],
    [[], undefined],
  ])("passes surfaces %j to the installer as %j", async (surfaces, passed) => {
    const res = await appInstall({ appId: "photos", surfaces });
    const child = lastChild();
    expect(operationOf(child).input.surfaces).toEqual(passed);
    await finish(res, child);
  });

  it("passes no surfaces when the body names none, so the installer installs every surface", async () => {
    const res = await appInstall({ appId: "photos" });
    const child = lastChild();
    expect(operationOf(child).input).not.toHaveProperty("surfaces");
    await finish(res, child);
  });

  it("ignores a surface it does not know rather than passing it on", async () => {
    const res = await appInstall({ appId: "photos", surfaces: ["desktop", "mobile"] });
    const child = lastChild();
    expect(operationOf(child).input.surfaces).toEqual(["mobile"]);
    await finish(res, child);
  });

  it("uses the admin session's region, whatever the body says", async () => {
    const res = await appInstall({ region: "eu-west-1" });
    const child = lastChild();
    expect(child.options.env).toMatchObject({ AWS_REGION: "us-east-2" });
    await finish(res, child);
  });
});

describe("an app installed on this machine", () => {
  // The local data server's registry answers with these rows; every other
  // fetch is unexpected here.
  function registryAnswers(rows: Array<Record<string, unknown>>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.endsWith("/admin/apps")
          ? Response.json({ apps: rows })
          : Response.json({ error: `unexpected ${url}` }, { status: 404 }),
      ),
    );
  }

  function pinnedRow(appId: string, dir: string) {
    const folder = readFolderManifest(dir);
    if (folder.kind !== "valid") throw new Error(`${dir} holds no valid manifest`);
    return { appId, status: "active", manifest: folder.manifest, sourceDir: dir };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("deploys from its pinned folder, not the copy the scan finds", async () => {
    const pinned = makeAppDir(
      join(dataDir, "elsewhere"),
      "photos",
      testAppManifest({ id: "photos", name: "Photos" }),
    );
    registryAnswers([pinnedRow("photos", pinned)]);
    const res = await appInstall({ appId: "photos" });
    const child = lastChild();
    expect(operationOf(child).input.appDir).toBe(pinned);
    await finish(res, child);
  });

  it("refuses while its folder holds a changed manifest, and spawns nothing", async () => {
    const pinned = makeAppDir(
      join(dataDir, "elsewhere"),
      "dice",
      testAppManifest({ id: "dice", name: "Dice" }),
    );
    registryAnswers([pinnedRow("dice", pinned)]);
    makeAppDir(
      join(dataDir, "elsewhere"),
      "dice",
      testAppManifest({ id: "dice", name: "Dice", version: "2.0.0" }),
    );
    const res = await appInstall({ appId: "dice" });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: `App dice's folder ${pinned} holds a changed manifest. Choose Start or Redeploy to update it.`,
      code: "MANIFEST_NOT_APPROVED",
    });
    expect(spawnedChildren()).toHaveLength(0);
  });

  // The update dialog approves the folder's changed manifest, and deploys it
  // to the cloud before the local install updates.
  it("deploys its folder's changed manifest once the update dialog approves it", async () => {
    const pinned = makeAppDir(
      join(dataDir, "elsewhere"),
      "dice",
      testAppManifest({ id: "dice", name: "Dice" }),
    );
    registryAnswers([pinnedRow("dice", pinned)]);
    makeAppDir(
      join(dataDir, "elsewhere"),
      "dice",
      testAppManifest({ id: "dice", name: "Dice", version: "2.0.0" }),
    );
    const res = await appInstall({
      appId: "dice",
      approvedManifest: testAppManifest({ id: "dice", name: "Dice", version: "2.0.0" }),
    });
    const child = lastChild();
    expect(operationOf(child).input).toMatchObject({
      appDir: pinned,
      manifestDigest: digestOf(pinned),
    });
    await finish(res, child);
  });

  it("refuses while its folder holds an invalid manifest, says to fix it, and spawns nothing", async () => {
    const pinned = makeAppDir(
      join(dataDir, "elsewhere"),
      "dice",
      testAppManifest({ id: "dice", name: "Dice" }),
    );
    registryAnswers([pinnedRow("dice", pinned)]);
    makeAppDir(join(dataDir, "elsewhere"), "dice", testAppManifest({ id: "other", name: "Dice" }));
    const res = await appInstall({ appId: "dice" });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      `App dice's folder ${pinned} holds an invalid manifest (id: "other" is not this app's id "dice"). Fix the manifest first.`,
    );
    expect(spawnedChildren()).toHaveLength(0);
  });
});

describe("an app's dependency install", () => {
  it("names the command Install would run, and where", async () => {
    const res = await depsPlan("dice");
    expect(await res.json()).toEqual({
      kind: "run",
      display: "pnpm install --frozen-lockfile",
      cwd: diceDir,
    });
  });

  it("runs the approved command in the app's folder and streams its output to the exit", async () => {
    const res = await depsInstall("dice");
    const child = lastChild();
    expect(child.command).toBe("pnpm");
    // Admin runs pnpm with no terminal, so pnpm may delete a stale node_modules
    // without asking.
    expect(child.args).toEqual([
      "install",
      "--frozen-lockfile",
      "--config.confirm-modules-purge=false",
    ]);
    expect(child.options.cwd).toBe(diceDir);
    const stream = readSse(res);
    child.say("Packages: +12\n");
    child.exit(0);
    const events = await stream.rest();
    expect(lines(events)).toEqual(["Packages: +12"]);
    expect(events.at(-1)).toEqual({ event: "done", data: JSON.stringify({ appId: "dice" }) });
  });

  it("ends a failed command with an error naming it", async () => {
    const res = await depsInstall("dice");
    const events = await finish(res, lastChild(), 1);
    expect(events.at(-1)!.event).toBe("error");
    expect(events.at(-1)!.data).toContain("pnpm install --frozen-lockfile");
    expect(events.at(-1)!.data).toContain("code 1");
  });

  it("refuses a command off the approved list, and spawns nothing", async () => {
    expect(await (await depsPlan("odd")).json()).toMatchObject({
      kind: "refused",
      display: "make",
    });
    const res = await depsInstall("odd");
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain("not an approved");
    expect(spawnedChildren()).toHaveLength(0);
  });
});

describe("the one run slot every cloud app install shares", () => {
  it.each([
    ["another surface of the same app", { appId: "photos", surfaces: ["mobile"] }],
    ["another app", { appId: "dice", surfaces: ["web"] }],
    ["the same app with every surface", { appId: "photos" }],
  ])(
    "answers a POST mid-run for %s with a 409 naming the running install",
    async (_label, body) => {
      const first = await appInstall({ appId: "photos", surfaces: ["web"] });
      const child = lastChild();
      readSse(first);

      const second = await appInstall(body);
      expect(second.status).toBe(409);
      expect(((await second.json()) as { error: string }).error).toBe(
        "Another cloud install is running (photos (web)). Try again once it ends.",
      );
      expect(spawnedChildren()).toHaveLength(1);
      child.exit(0);
    },
  );

  it("follows the run for a POST mid-run for the same app and surface", async () => {
    const first = await appInstall({ appId: "photos", surfaces: ["mobile"] });
    const child = lastChild();
    readSse(first);

    const second = await appInstall({ appId: "photos", surfaces: ["mobile"] });
    expect(second.status).toBe(200);
    const stream = readSse(second);
    expect(JSON.parse((await stream.next())!.data)).toBe("[Reconnected to in-progress deploy]");
    expect(spawnedChildren()).toHaveLength(1);
    child.exit(0);
    expect((await stream.rest()).at(-1)!.event).toBe("done");
  });

  // A reconnecting browser follows the deploy it started, and the folder may
  // have changed since. The reattach starts nothing, so it checks nothing.
  it("lets a reattach follow the run without naming an approved manifest", async () => {
    const first = await appInstall({ appId: "photos", surfaces: ["web"] });
    const child = lastChild();
    readSse(first);
    const again = await appInstall({
      appId: "photos",
      surfaces: ["web"],
      reattach: true,
      approvedManifest: undefined,
    });
    expect(again.status).toBe(200);
    expect(spawnedChildren()).toHaveLength(1);
    const stream = readSse(again);
    expect(await stream.next()).toEqual({
      event: "message",
      data: '"[Reconnected to in-progress deploy]"',
    });
    child.exit(0);
    await stream.rest();
  });

  it("starts a run for another surface once the slot's run has ended", async () => {
    const first = await appInstall({ appId: "photos", surfaces: ["web"] });
    await finish(first, lastChild());

    const second = await appInstall({ appId: "photos", surfaces: ["mobile"] });
    expect(second.status).toBe(200);
    expect(spawnedChildren()).toHaveLength(2);
    expect(operationOf(lastChild()).input.surfaces).toEqual(["mobile"]);
    await finish(second, lastChild());
  });
});

describe("line framing, which is where a long Pulumi log goes wrong", () => {
  it("reassembles a line split across two chunks into one frame", async () => {
    const res = await drive();
    const child = lastChild();
    const stream = readSse(res);
    child.say("Creating iam:Role sktest-");
    child.say("user-data-owner-role\n");
    child.exit(0);
    expect(lines(await stream.rest())).toEqual(["Creating iam:Role sktest-user-data-owner-role"]);
  });

  it("emits a trailing line with no newline when the child exits", async () => {
    // Pulumi's last line of output often arrives without one, and losing it
    // loses the reason a failed install failed.
    const res = await drive();
    const child = lastChild();
    const stream = readSse(res);
    child.say("error: the last thing that happened");
    child.exit(1);
    const events = await stream.rest();
    expect(lines(events)).toEqual(["error: the last thing that happened"]);
    expect(events.at(-1)!.event).toBe("error");
  });

  it("delivers many lines from one chunk in order", async () => {
    const res = await drive();
    const child = lastChild();
    const stream = readSse(res);
    child.say("one\ntwo\nthree\n");
    child.exit(0);
    expect(lines(await stream.rest())).toEqual(["one", "two", "three"]);
  });
});

describe("an operation's result", () => {
  it.each(["CREDENTIALS_EXPIRED", "NOT_SIGNED_IN"])(
    "ends with EXPIRED_TOKEN for a result coded %s",
    async (code) => {
      // The wizard reads this code to send the operator back to the sign-in
      // step rather than showing a stack trace with no remedy in it. The
      // installer sorts the failure where it happens; the route reads the code.
      const res = await drive();
      const child = lastChild();
      const stream = readSse(res);
      child.sayErr("ExpiredTokenException: The security token is expired\n");
      child.say(resultLine({ ok: false, error: { message: "AWS rejected it", code } }));
      child.exit(1);
      const events = await stream.rest();
      expect(events.at(-1)!.event).toBe("error");
      expect(JSON.parse(events.at(-1)!.data)).toMatchObject({ code: "EXPIRED_TOKEN" });
    },
  );

  it("passes another code through with the operation's own message", async () => {
    const res = await appInstall({ appId: "photos" });
    const child = lastChild();
    const stream = readSse(res);
    child.say(
      resultLine({
        ok: false,
        error: { message: "The folder changed after approval.", code: "MANIFEST_NOT_APPROVED" },
      }),
    );
    child.exit(1);
    const events = await stream.rest();
    expect(JSON.parse(events.at(-1)!.data)).toEqual({
      message: "The folder changed after approval.",
      code: "MANIFEST_NOT_APPROVED",
    });
  });

  it("shows progress as lines, never the event lines themselves", async () => {
    const res = await drive();
    const child = lastChild();
    const stream = readSse(res);
    child.say(
      `${encodeEventLine({ type: "progress", message: "Starkeep Drive install\n  Region : us-east-2" })}\n`,
    );
    child.say("pulumi: updating\n");
    child.say(resultLine({ ok: true, data: { installed: true } }));
    child.exit(0);
    const events = await stream.rest();
    expect(lines(events)).toEqual([
      "Starkeep Drive install",
      "  Region : us-east-2",
      "pulumi: updating",
    ]);
    expect(events.at(-1)).toEqual({ event: "done", data: "{}" });
  });

  it("trusts the result over the exit code", async () => {
    const res = await drive();
    const child = lastChild();
    const stream = readSse(res);
    child.say(
      resultLine({ ok: false, error: { message: "Install failed: boom", code: "INSTALL_FAILED" } }),
    );
    child.exit(0);
    const events = await stream.rest();
    expect(events.at(-1)!.event).toBe("error");
    expect(JSON.parse(events.at(-1)!.data).message).toBe("Install failed: boom");
  });

  it("no longer reads an expired session from a log line alone", async () => {
    // A run that wrote no result, such as one killed mid-way, falls back to
    // its exit code. The text of its log decides nothing.
    const res = await drive();
    const child = lastChild();
    const stream = readSse(res);
    child.sayErr("ExpiredTokenException: The security token is expired\n");
    child.exit(1);
    const events = await stream.rest();
    expect(JSON.parse(events.at(-1)!.data).code).toBeUndefined();
  });

  it("reports an ordinary failure with no code, so the wizard offers a retry", async () => {
    const res = await drive();
    const child = lastChild();
    const stream = readSse(res);
    child.sayErr("error: resource already exists\n");
    child.exit(1);
    const events = await stream.rest();
    const payload = JSON.parse(events.at(-1)!.data) as { message: string; code?: string };
    expect(payload.code).toBeUndefined();
    expect(payload.message).toContain("exited with code 1");
  });

  it("reports a spawn failure as an error with the spawn's own message", async () => {
    const res = await drive();
    const child = lastChild();
    const stream = readSse(res);
    child.fail("spawn pnpm ENOENT");
    const events = await stream.rest();
    expect(events.at(-1)!.event).toBe("error");
    expect(JSON.parse(events.at(-1)!.data).message).toContain("ENOENT");
  });
});

describe("reattaching to a run in progress", () => {
  it("does not spawn a second installer when a POST arrives mid-run", async () => {
    // The backgrounded-tab case: the browser suspends, the SSE connection
    // drops, the child keeps going, and the page reconnects. A second Pulumi
    // run against one stack is what this prevents.
    const first = await drive();
    const child = lastChild();
    const firstStream = readSse(first);
    child.say("Creating resources…\n");

    const second = await drive();
    expect(spawnedChildren()).toHaveLength(1);

    const secondStream = readSse(second);
    expect(await secondStream.next()).toEqual({
      event: "message",
      data: '"[Reconnected to in-progress Drive install]"',
    });

    // Both connections see the child's output from here on, so a page that
    // reconnected shows the run's progress rather than a blank log.
    child.say("Still going…\n");
    expect(JSON.parse((await firstStream.next())!.data)).toBe("Creating resources…");
    expect(JSON.parse((await firstStream.next())!.data)).toBe("Still going…");
    expect(JSON.parse((await secondStream.next())!.data)).toBe("Still going…");

    child.exit(0);
    expect((await secondStream.rest()).at(-1)).toEqual({ event: "done", data: "{}" });
  });

  it("sends the terminal event to every connection following the run", async () => {
    // Each connection follows the run's log on its own, so the one a sleeping
    // browser left open ends cleanly too instead of hanging.
    const first = await drive();
    const child = lastChild();
    const firstStream = readSse(first);
    const second = await drive();
    const secondStream = readSse(second);
    await secondStream.next(); // the reconnect notice

    child.exit(0);
    expect((await secondStream.rest()).at(-1)!.event).toBe("done");
    expect((await firstStream.rest()).at(-1)!.event).toBe("done");
  });

  it("starts a fresh run with the new credentials when the one it reattached to fails", async () => {
    // The reconnecting POST mints fresh credentials. If the run it joined was
    // the one that failed on stale ones, retrying is the point of reconnecting.
    const first = await drive();
    const firstChild = lastChild();
    readSse(first);

    // The second POST mints fresh credentials from the session.
    FAKE_ADMIN.stsCredentials = { ...FAKE_ADMIN_CREDENTIALS, accessKeyId: "AKIA-FRESH" };
    const second = await drive().finally(() => {
      FAKE_ADMIN.stsCredentials = FAKE_ADMIN_CREDENTIALS;
    });
    const secondStream = readSse(second);
    expect(await secondStream.next()).toMatchObject({ event: "message" });

    firstChild.exit(1);
    // The follower sees the failure on its next look at the run.
    await vi.waitFor(() => expect(spawnedChildren()).toHaveLength(2));
    expect(lastChild().options.env).toMatchObject({ AWS_ACCESS_KEY_ID: "AKIA-FRESH" });
    expect(JSON.parse((await secondStream.next())!.data)).toContain("starting fresh");

    lastChild().say("Retrying…\n");
    lastChild().exit(0);
    const events = await secondStream.rest();
    expect(lines(events)).toContain("Retrying…");
    expect(events.at(-1)!.event).toBe("done");
  });

  it("forgets the finished run, so the next POST spawns rather than reattaching", async () => {
    const first = await drive();
    const firstChild = lastChild();
    const firstStream = readSse(first);
    firstChild.exit(0);
    expect((await firstStream.rest()).at(-1)!.event).toBe("done");

    resetSpawns();
    const second = await drive();
    expect(spawnedChildren()).toHaveLength(1);
    const stream = readSse(second);
    lastChild().say("Creating resources…\n");
    // No reconnect notice: this is a new run, and its log starts at its own
    // first line.
    expect(JSON.parse((await stream.next())!.data)).toBe("Creating resources…");
    lastChild().exit(0);
    await stream.rest();
  });
});

describe("a run that outlives admin-web", () => {
  /** A fresh copy of a route module, as a restarted admin-web loads it. */
  async function restartedDrive(body: Record<string, unknown> = {}): Promise<Response> {
    vi.resetModules();
    const fresh = await import("../src/routes/drive-install");
    return (fresh.POST as unknown as (r: Request) => Promise<Response>)(
      jsonRequest("/api/drive/install", { ...CREDS, ...body }),
    );
  }

  it("starts the installer detached, so a restart of admin-web does not end it", async () => {
    const res = await drive();
    expect(lastChild().options.detached).toBe(true);
    await finish(res, lastChild());
  });

  it("is followed by a restarted admin-web, which starts no second installer", async () => {
    const first = await drive();
    const child = lastChild();
    const firstStream = readSse(first);
    child.say("Building protocol-primitives…\n");
    const seen = (await firstStream.next())!;
    expect(seen.id).toMatch(/^[0-9a-f]+:\d+$/);

    // The browser's stream dropped with the old process. The installer wrote
    // on while admin-web restarted, then the browser reconnects.
    child.say("Policy changed — waiting 60s for IAM propagation\n");
    const again = await restartedDrive({ reattach: true, resumeFrom: seen.id });
    const stream = readSse(again);
    expect(spawnedChildren()).toHaveLength(1);
    expect(JSON.parse((await stream.next())!.data)).toBe(
      "[Reconnected to in-progress Drive install]",
    );

    child.say("Deploying…\n");
    child.exit(0);
    const events = await stream.rest();
    // The line from the restart's gap arrives, and nothing the browser already had.
    expect(lines(events)).toEqual([
      "Policy changed — waiting 60s for IAM propagation",
      "Deploying…",
    ]);
    expect(events.at(-1)).toEqual({ event: "done", data: "{}" });
  });

  it("delivers the lines a finished run wrote while the browser was away, then the outcome", async () => {
    const first = await drive();
    const child = lastChild();
    const firstStream = readSse(first);
    child.say("one\n");
    const seen = (await firstStream.next())!;
    child.say("two\nthree\n");
    child.exit(0);

    const events = await readSse(
      await restartedDrive({ reattach: true, resumeFrom: seen.id }),
    ).rest();
    expect(lines(events)).toEqual(["[The Drive install ended while disconnected]", "two", "three"]);
    expect(events.at(-1)).toEqual({ event: "done", data: "{}" });
  });

  it("replays a run from its start for a browser whose last line came from another run", async () => {
    const first = await drive();
    const firstStream = readSse(first);
    lastChild().say("old run\n");
    const stale = (await firstStream.next())!;
    lastChild().exit(1);
    await firstStream.rest();

    const second = await drive();
    readSse(second);
    lastChild().say("new run\n");
    const again = readSse(await restartedDrive({ reattach: true, resumeFrom: stale.id }));
    lastChild().exit(0);
    const events = await again.rest();
    expect(lines(events)).toEqual(["[Reconnected to in-progress Drive install]", "new run"]);
  });

  it("reports how the run ended when the browser reconnects after it finished", async () => {
    const first = await drive();
    const child = lastChild();
    const firstStream = readSse(first);
    child.exit(0);
    await firstStream.rest();

    const again = await restartedDrive({ reattach: true });
    const events = await readSse(again).rest();
    expect(spawnedChildren()).toHaveLength(1);
    expect(lines(events)).toEqual(["[The Drive install ended while disconnected]"]);
    expect(events.at(-1)).toEqual({ event: "done", data: "{}" });
    // A restarted admin-web's spawns land in the same registry, so the counts
    // above would have caught a second installer.
    await restartedDrive();
    expect(spawnedChildren()).toHaveLength(2);
  });

  it("reports an expired session that ended the run while the browser was away", async () => {
    const first = await drive();
    const child = lastChild();
    const firstStream = readSse(first);
    child.say(
      resultLine({ ok: false, error: { message: "expired", code: "CREDENTIALS_EXPIRED" } }),
    );
    child.exit(1);
    await firstStream.rest();

    const events = await readSse(await restartedDrive({ reattach: true })).rest();
    expect(JSON.parse(events.at(-1)!.data)).toMatchObject({ code: "EXPIRED_TOKEN" });
    expect(spawnedChildren()).toHaveLength(1);
  });

  it("refuses to reconnect when no run ever started, and starts none", async () => {
    const events = await readSse(await drive({ reattach: true })).rest();
    expect(events.at(-1)!.event).toBe("error");
    expect(JSON.parse(events.at(-1)!.data).message).toContain("No Drive install to reconnect to");
    expect(spawnedChildren()).toHaveLength(0);
  });

  it("ends with an error when the run's process died without recording an exit code", async () => {
    const res = await drive();
    const events = await finish(res, lastChild(), null as unknown as number);
    expect(events.at(-1)!.event).toBe("error");
    expect(JSON.parse(events.at(-1)!.data).message).toContain("exited with code null");
  });

  it("keeps the AWS credentials off the disk", async () => {
    const res = await cloudDataServer();
    lastChild().say("Deploying…\n");
    await finish(res, lastChild());
    const dir = join(dataDir, "installs", "cloud-data-server");
    for (const name of readdirSync(dir)) {
      const text = readFileSync(join(dir, name), "utf8");
      expect(text, name).not.toContain(FAKE_ADMIN_CREDENTIALS.secretAccessKey);
      expect(text, name).not.toContain(FAKE_ADMIN_CREDENTIALS.sessionToken);
    }
  });
});
