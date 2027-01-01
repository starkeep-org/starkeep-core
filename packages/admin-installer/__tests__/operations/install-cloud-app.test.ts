/**
 * `installCloudAppOp`: every refusal it makes before it deploys, then the
 * deploy, the bundle it builds and the probe it runs afterwards.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@starkeep/protocol-primitives";
import { validateManifest } from "@starkeep/admin-manifest";
import { join } from "node:path";
import { installCloudAppOp } from "../../src/operations/install-cloud-app.js";
import { manifestDigest } from "../../src/manifest-approval.js";
import type { InstallInput } from "../../src/orchestrator.js";
import type { ProbeReport } from "../../src/post-install-probe.js";
import type { SourceCommit } from "../../src/deployed-source.js";
import type { OwnAddressRow, RecordedAddress } from "../../src/registry.js";
import { execFileSync } from "node:child_process";
import {
  CREDS,
  INSTALLED_CONFIG,
  exampleApp,
  fullAddressRows,
  starkeepDirWith,
  testContext,
  withCode,
} from "./helpers.js";

const APPROVED_BUNDLE = { command: "pnpm", args: ["run", "bundle"] };

const healthy = (version: string | null = PROTOCOL_VERSION) =>
  (async () =>
    new Response(
      JSON.stringify({ status: "ok", ...(version ? { protocolVersion: version } : {}) }),
      {
        headers: { "content-type": "application/json" },
      },
    )) as unknown as typeof fetch;

const QUIET_PROBE: ProbeReport = {
  exposed: false,
  dataPaths: [],
  publicPaths: [],
  trailingSlashPaths: [],
  unreachablePublicPaths: [],
  coldStart: null,
};

function setup(
  options: {
    manifest?: Record<string, unknown>;
    bundleExit?: number;
    probe?: ProbeReport;
    version?: string | null;
    deployed?: SourceCommit | null;
    siteAnswers?: boolean;
    config?: Record<string, unknown>;
    pointsAt?: (name: string, target: string) => Promise<boolean>;
    recorded?: RecordedAddress | null;
    rows?: OwnAddressRow[];
    foreignRecords?: (opts: { name: string; hostedZoneId: string }) => Promise<string[]>;
  } = {},
) {
  const appDir = exampleApp({ bundle: APPROVED_BUNDLE, ...options.manifest });
  const installs: InstallInput[] = [];
  const commands: string[] = [];
  const siteProbes: string[] = [];
  const t = testContext(starkeepDirWith({ ...INSTALLED_CONFIG, ...options.config }), {
    fetch: healthy(options.version === undefined ? PROTOCOL_VERSION : options.version),
    runCommand: async (spec) => {
      commands.push(`${spec.command} ${spec.args.join(" ")}`);
      const out = spec.env?.STARKEEP_BUNDLE_OUT;
      if (out && (options.bundleExit ?? 0) === 0) writeFileSync(out, "zip bytes");
      return out ? (options.bundleExit ?? 0) : 0;
    },
    installApp: async (input) => {
      installs.push(input);
      return { appRoleArn: "arn:role", receipt: null };
    },
    probeAnonymousSurface: async () => options.probe ?? QUIET_PROBE,
    probePublicSite: async (baseUrl, appId) => {
      siteProbes.push(appId);
      const url = `${baseUrl}/sites/${appId}/`;
      return options.siteAnswers === false
        ? { url, status: 404, ok: false, advice: "The deployment predates public sites." }
        : { url, status: 200, ok: true, advice: null };
    },
    deployedAppSource: async () => options.deployed ?? null,
    recordedAddress: async () => options.recorded ?? null,
    ownAddressRows: async () => options.rows ?? [],
    ...(options.pointsAt ? { domainPointsAt: options.pointsAt } : {}),
    ...(options.foreignRecords ? { findForeignRecords: options.foreignRecords } : {}),
  });
  return { appDir, installs, commands, siteProbes, t };
}

describe("installCloudAppOp", () => {
  it("builds the bundle, installs the web app, and names its address", async () => {
    const { appDir, installs, commands, t } = setup();
    const result = await installCloudAppOp(
      t.ctx,
      { appId: "example-app", appDir, surfaces: ["web"] },
      t.emit,
    );
    expect(result).toEqual({
      appId: "example-app",
      surfaces: ["web"],
      url: "https://d123.cloudfront.net/apps/example-app",
    });
    expect(commands.at(-1)).toBe("pnpm run bundle");
    expect(installs).toHaveLength(1);
    expect(installs[0]!.zipBuffer?.toString()).toBe("zip bytes");
    expect(installs[0]!.surfaces).toEqual(["web"]);
    expect(installs[0]!.registryCredentials).toEqual(CREDS);
    expect(installs[0]!.webSourceDir).toBe(appDir);
  });

  describe("a public site", () => {
    const site = { publicSite: { bundleDir: "site" } };
    const compute = JSON.parse(
      readFileSync(join(exampleApp(), "starkeep.manifest.json"), "utf8"),
    ).infraRequirements;

    it("names the site's address beside the app's", async () => {
      const { appDir, siteProbes, t } = setup({
        manifest: { infraRequirements: { ...compute, ...site } },
      });
      const result = await installCloudAppOp(
        t.ctx,
        { appId: "example-app", appDir, surfaces: ["web"] },
        t.emit,
      );
      expect(siteProbes).toEqual(["example-app"]);
      expect(result).toMatchObject({
        url: "https://d123.cloudfront.net/apps/example-app",
        siteUrl: "https://d123.cloudfront.net/sites/example-app/",
      });
      expect(t.progress()).toContain(
        "Public site: https://d123.cloudfront.net/sites/example-app/ answered 200.",
      );
      expect(t.progress()).toContain(
        "Its public site is at:\n  https://d123.cloudfront.net/sites/example-app/",
      );
    });

    it("names only the site for an app with no compute", async () => {
      const { appDir, installs, commands, t } = setup({
        manifest: { targets: ["cloud"], infraRequirements: site },
      });
      const result = await installCloudAppOp(
        t.ctx,
        { appId: "example-app", appDir, surfaces: ["web"] },
        t.emit,
      );
      expect(result).toEqual({
        appId: "example-app",
        surfaces: ["web"],
        siteUrl: "https://d123.cloudfront.net/sites/example-app/",
      });
      expect(commands.at(-1)).toBe("pnpm run bundle");
      expect(installs[0]!.zipBuffer?.toString()).toBe("zip bytes");
      expect(t.progress()).not.toContain("/apps/example-app");
    });

    it("warns with the probe's advice when the site does not answer", async () => {
      const { appDir, t } = setup({
        manifest: { infraRequirements: { ...compute, ...site } },
        siteAnswers: false,
      });
      await installCloudAppOp(t.ctx, { appId: "example-app", appDir, surfaces: ["web"] }, t.emit);
      expect(t.progress()).toContain(
        "Warning: the public site https://d123.cloudfront.net/sites/example-app/ answered 404. " +
          "The deployment predates public sites.",
      );
    });

    it("probes no site for an app without one", async () => {
      const { appDir, siteProbes, t } = setup();
      await installCloudAppOp(t.ctx, { appId: "example-app", appDir, surfaces: ["web"] }, t.emit);
      expect(siteProbes).toEqual([]);
    });
  });

  it("installs the data side alone with no bundle when asked for no surface", async () => {
    const { appDir, installs, commands, t } = setup();
    await installCloudAppOp(t.ctx, { appId: "example-app", appDir, surfaces: [] }, t.emit);
    expect(commands).toEqual([]);
    expect(installs[0]!.zipBuffer).toBeUndefined();
    expect(t.progress()).toContain("example-app is installed.");
  });

  it("reports MANIFEST_NOT_APPROVED for a folder that changed after approval, before signing in", async () => {
    const { appDir, installs, t } = setup();
    await expect(
      installCloudAppOp(
        t.ctx,
        { appId: "example-app", appDir, manifestDigest: "0".repeat(64) },
        t.emit,
      ),
    ).rejects.toEqual(withCode("MANIFEST_NOT_APPROVED"));
    expect(installs).toEqual([]);
    expect(t.lanes).toEqual([]);
  });

  it("goes on when the folder still holds the approved manifest", async () => {
    const { appDir, installs, t } = setup();
    const manifest = validateManifest(
      JSON.parse(readFileSync(join(appDir, "starkeep.manifest.json"), "utf8")),
    ).manifest!;
    await installCloudAppOp(
      t.ctx,
      { appId: "example-app", appDir, manifestDigest: manifestDigest(manifest) },
      t.emit,
    );
    expect(installs).toHaveLength(1);
  });

  it("reports COMMAND_NOT_APPROVED for a bundle command off the approved list", async () => {
    const { appDir, installs, t } = setup({
      manifest: { bundle: { command: "node", args: ["x.mjs"] } },
    });
    const err = await installCloudAppOp(t.ctx, { appId: "example-app", appDir }, t.emit).catch(
      (e) => e,
    );
    expect(err).toEqual(withCode("COMMAND_NOT_APPROVED"));
    expect(err.message).toContain("The manifest's bundle command `node x.mjs` is not approved");
    expect(installs).toEqual([]);
  });

  it("reports BUNDLE_FAILED when the bundle command fails", async () => {
    const { appDir, installs, t } = setup({ bundleExit: 2 });
    await expect(
      installCloudAppOp(t.ctx, { appId: "example-app", appDir }, t.emit),
    ).rejects.toEqual(withCode("BUNDLE_FAILED"));
    expect(installs).toEqual([]);
  });

  it("reports PROTOCOL_MISMATCH for an app that needs a newer platform", async () => {
    const { appDir, t } = setup({ manifest: { protocolMinVersion: "99.0.0" } });
    await expect(
      installCloudAppOp(t.ctx, { appId: "example-app", appDir }, t.emit),
    ).rejects.toEqual(withCode("PROTOCOL_MISMATCH"));
  });

  it("refuses entries that belong together or get numbers on a cloud that does not know them", async () => {
    const id = { name: "id", type: "text", notNull: true, primaryKey: true };
    const text = (name: string) => ({ ...id, name, notNull: false, primaryKey: false });
    const manifest = {
      protocolMinVersion: "1.12.0",
      infraRequirements: {
        appSharedData: {
          tables: [
            {
              name: "tasks",
              changeBy: "everyone",
              numberedBy: "number",
              columns: [id, { ...text("number"), type: "integer" }],
            },
            {
              name: "comments",
              changeBy: "author",
              belongsTo: [{ table: "tasks", field: "task_id" }],
              columns: [id, text("task_id")],
            },
          ],
        },
      },
    };
    const older = setup({ manifest, version: "1.11.0" });
    const err = await installCloudAppOp(
      older.t.ctx,
      { appId: "example-app", appDir: older.appDir },
      older.t.emit,
    ).catch((e) => e);
    expect(err).toEqual(withCode("PROTOCOL_MISMATCH"));
    expect((err as Error).message).toContain("the cloud data server speaks 1.11.0");
    expect(older.installs).toEqual([]);

    const current = setup({ manifest });
    await installCloudAppOp(
      current.t.ctx,
      { appId: "example-app", appDir: current.appDir },
      current.t.emit,
    );
    expect(current.installs).toHaveLength(1);
  });

  it("reports MANIFEST_INVALID for a folder that holds another app or no valid manifest", async () => {
    let { appDir, t } = setup();
    await expect(installCloudAppOp(t.ctx, { appId: "photos", appDir }, t.emit)).rejects.toEqual(
      withCode("MANIFEST_INVALID"),
    );
    ({ appDir, t } = setup({ manifest: { infraRequirements: "nope" } }));
    await expect(
      installCloudAppOp(t.ctx, { appId: "example-app", appDir }, t.emit),
    ).rejects.toEqual(withCode("MANIFEST_INVALID"));
  });

  it("reports MANIFEST_INVALID naming the id for an id that cannot be an address", async () => {
    for (const id of [
      "Dice_Game",
      "d".repeat(64),
      "-dice",
      "www",
      "auth",
      "api",
      "apps",
      "connect",
    ]) {
      const { appDir, installs, commands, t } = setup({ manifest: { id } });
      const err = await installCloudAppOp(t.ctx, { appId: id, appDir }, t.emit).catch((e) => e);
      expect(err, id).toEqual(withCode("MANIFEST_INVALID"));
      expect((err as Error).message, id).toContain(`id: "${id}"`);
      expect(installs, id).toEqual([]);
      expect(commands, id).toEqual([]);
    }
  });

  it("reports MANIFEST_INVALID naming the offline flag for an offline copy with no table to hold", async () => {
    const { appDir, installs, commands, t } = setup({
      manifest: { protocolMinVersion: "1.2.0", infraRequirements: { offline: { replica: true } } },
    });
    const err = await installCloudAppOp(t.ctx, { appId: "example-app", appDir }, t.emit).catch(
      (e) => e,
    );
    expect(err).toEqual(withCode("MANIFEST_INVALID"));
    expect((err as Error).message).toContain("infraRequirements.offline.replica");
    expect(installs).toEqual([]);
    expect(commands).toEqual([]);
  });

  it("reports INVALID_INPUT for a surface the manifest does not offer, or an unknown one", async () => {
    const { appDir, t } = setup();
    await expect(
      installCloudAppOp(t.ctx, { appId: "example-app", appDir, surfaces: ["mobile"] }, t.emit),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
    await expect(
      installCloudAppOp(
        t.ctx,
        { appId: "example-app", appDir, surfaces: ["desktop" as never] },
        t.emit,
      ),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
  });

  it("reports CONFIG_INCOMPLETE before the cloud data server is installed", async () => {
    const { appDir } = setup();
    const { s3Bucket: _s, ...partial } = INSTALLED_CONFIG;
    const t = testContext(starkeepDirWith(partial));
    await expect(
      installCloudAppOp(t.ctx, { appId: "example-app", appDir }, t.emit),
    ).rejects.toEqual(withCode("CONFIG_INCOMPLETE"));
  });

  it("reports INSTALL_FAILED with the takedown command for an exposed app", async () => {
    const { appDir, t } = setup({ probe: { ...QUIET_PROBE, exposed: true } as ProbeReport });
    const err = await installCloudAppOp(t.ctx, { appId: "example-app", appDir }, t.emit).catch(
      (e) => e,
    );
    expect(err).toEqual(withCode("INSTALL_FAILED"));
    expect(err.message).toContain("EXPOSED");
    expect(err.message).toContain("starkeep uninstall example-app --web");
  });

  it("reports NOT_SIGNED_IN once every local check passed", async () => {
    const { appDir } = setup();
    const t = testContext(
      starkeepDirWith(INSTALLED_CONFIG),
      { fetch: healthy() },
      { signedIn: false },
    );
    await expect(
      installCloudAppOp(t.ctx, { appId: "example-app", appDir }, t.emit),
    ).rejects.toEqual(withCode("NOT_SIGNED_IN"));
  });

  describe("the backward-deploy guard", () => {
    /** Make the app folder a repository with a commit on `main` and one on `feature`. */
    function branches(appDir: string): { feature: string } {
      const git = (...args: string[]) =>
        execFileSync("git", ["-C", appDir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
          encoding: "utf8",
        }).trim();
      git("init", "-q", "-b", "main");
      git("add", ".");
      git("commit", "-q", "-m", "app");
      git("checkout", "-q", "-b", "feature");
      writeFileSync(join(appDir, "feature.ts"), "new route");
      git("add", "feature.ts");
      git("commit", "-q", "-m", "add the new route");
      const feature = git("rev-parse", "HEAD");
      git("checkout", "-q", "main");
      return { feature };
    }

    it("reports DEPLOY_BACKWARD before it builds when the cloud runs a commit the folder lacks", async () => {
      const first = setup();
      const { feature } = branches(first.appDir);
      const { installs, commands, t } = setup({
        deployed: { commit: feature, dirty: false, branch: null },
      });
      const failure = installCloudAppOp(
        t.ctx,
        { appId: "example-app", appDir: first.appDir, surfaces: ["web"] },
        t.emit,
      );
      await expect(failure).rejects.toEqual(withCode("DEPLOY_BACKWARD"));
      await expect(failure).rejects.toThrow(
        /example-app in the cloud runs 1 commit\(s\)[\s\S]*add the new route[\s\S]*--force/,
      );
      expect(commands).toEqual([]);
      expect(installs).toEqual([]);
    });

    it("deploys anyway with allowBackward, and says so", async () => {
      const first = setup();
      const { feature } = branches(first.appDir);
      const { installs, t } = setup({ deployed: { commit: feature, dirty: false, branch: null } });
      await installCloudAppOp(
        t.ctx,
        { appId: "example-app", appDir: first.appDir, surfaces: [], allowBackward: true },
        t.emit,
      );
      expect(installs).toHaveLength(1);
      expect(installs[0]!.sourceDir).toBe(first.appDir);
      expect(t.progress()).toContain("this deploy removes them (forced)");
    });

    it("deploys a folder that holds the recorded commit", async () => {
      const first = setup();
      branches(first.appDir);
      const head = execFileSync("git", ["-C", first.appDir, "rev-parse", "HEAD"], {
        encoding: "utf8",
      }).trim();
      const { installs, t } = setup({ deployed: { commit: head, dirty: false, branch: null } });
      await installCloudAppOp(
        t.ctx,
        { appId: "example-app", appDir: first.appDir, surfaces: [] },
        t.emit,
      );
      expect(installs).toHaveLength(1);
    });
  });
});

describe("installCloudAppOp with an own address (STA-95)", () => {
  const STORE = "arn:aws:cloudfront::123456789012:key-value-store/abc";
  const DIST = "E1DIST";
  const HOST = "example-app.cloud.example.com";
  const status = (over: Record<string, unknown> = {}) => ({
    name: "cloud.example.com",
    mode: "route53",
    status: "active",
    hostedZoneId: "Z1",
    aliasTarget: "d123.cloudfront.net",
    wildcard: true,
    ...over,
  });
  const ready = { distributionId: DIST, customDomainStatus: status() };
  const install = (
    t: ReturnType<typeof setup>["t"],
    appDir: string,
    address?: "own" | "shared",
    surfaces: ("web" | "mobile")[] = ["web"],
  ) =>
    installCloudAppOp(
      t.ctx,
      { appId: "example-app", appDir, surfaces, ...(address ? { address } : {}) },
      t.emit,
    );

  it("installs the app at <appId>.<domain> and names that address", async () => {
    const { appDir, installs, t } = setup({ config: ready });
    const result = await install(t, appDir, "own");
    expect(installs[0]!.address).toEqual({ choice: "own", ownAddress: HOST });
    expect(installs[0]!.config.distributionId).toBe(DIST);
    expect(result.url).toBe(`https://${HOST}/apps/example-app`);
    expect(result.ownAddress).toBe(HOST);
  });

  // An explicit record at <appId>.<domain> outranks the wildcard record, so
  // the main address's redirect would send members to whatever it names.
  const SHADOW = `CNAME ${HOST} (elsewhere.example.net)`;
  const shadowed = async (opts: { name: string; hostedZoneId: string }) =>
    opts.name === HOST && opts.hostedZoneId === "Z1" ? [SHADOW] : [];

  it("refuses an own address that a Route53 record at <appId>.<domain> hides, before anything deploys", async () => {
    const { appDir, installs, t } = setup({ config: ready, foreignRecords: shadowed });
    const refused = install(t, appDir, "own");
    await expect(refused).rejects.toEqual(withCode("REFUSED"));
    await expect(refused).rejects.toThrow(`Route53 already has ${SHADOW}`);
    expect(installs).toHaveLength(0);
  });

  it("refuses a default own address that a Route53 record hides", async () => {
    const { appDir, installs, t } = setup({ config: ready, foreignRecords: shadowed });
    await expect(install(t, appDir)).rejects.toThrow(`Route53 already has ${SHADOW}`);
    expect(installs).toHaveLength(0);
  });

  it("installs on the shared address despite a record at <appId>.<domain>", async () => {
    const { appDir, installs, t } = setup({ config: ready, foreignRecords: shadowed });
    await install(t, appDir, "shared");
    expect(installs[0]!.address).toEqual({ choice: "shared", ownAddress: null });
  });

  it("skips the record lookup when the admin's role cannot read the zone's records yet", async () => {
    const { appDir, installs, t } = setup({
      config: ready,
      foreignRecords: async () => {
        throw Object.assign(new Error("denied"), { name: "AccessDenied" });
      },
    });
    await install(t, appDir, "own");
    expect(installs[0]!.address).toEqual({ choice: "own", ownAddress: HOST });
  });

  it("puts a first install on its own address by default on a custom domain (APP-LIFE-288)", async () => {
    const { appDir, installs, t } = setup({ config: ready });
    const result = await install(t, appDir);
    expect(installs[0]!.address).toEqual({ choice: null, ownAddress: HOST });
    expect(result.url).toBe(`https://${HOST}/apps/example-app`);
  });

  it("puts a first install on the shared address by default without a custom domain (APP-LIFE-289)", async () => {
    const { appDir, installs, t } = setup({ config: { distributionId: DIST } });
    const result = await install(t, appDir);
    expect(installs[0]!.address).toEqual({ choice: null, ownAddress: null });
    expect(result.url).toBe("https://d123.cloudfront.net/apps/example-app");
  });

  it("keeps the app on the shared address when the operator asks (APP-LIFE-291)", async () => {
    const { appDir, installs, t } = setup({ config: ready });
    const result = await install(t, appDir, "shared");
    expect(installs[0]!.address).toEqual({ choice: "shared", ownAddress: null });
    expect(result.url).toBe("https://d123.cloudfront.net/apps/example-app");
  });

  // STA-95: without a custom domain the install refuses an own address.
  it.fails(
    "gives the app a cloudfront.net name of its own when the operator asks, without a custom domain (APP-LIFE-290, APP-LIFE-291)",
    async () => {
      const { appDir, installs, t } = setup({ config: { distributionId: DIST } });
      const result = await install(t, appDir, "own");
      expect(installs).toHaveLength(1);
      expect(result.ownAddress).toMatch(/\.cloudfront\.net$/);
      expect(result.ownAddress).not.toBe("d123.cloudfront.net");
      expect(result.url).toBe(`https://${result.ownAddress}/apps/example-app`);
    },
  );

  it("keeps the recorded choice on a reinstall without a setting", async () => {
    const { appDir, installs, t } = setup({
      config: ready,
      recorded: { choice: "shared", ownAddress: null },
    });
    await install(t, appDir);
    expect(installs[0]!.address).toEqual({ choice: "shared", ownAddress: null });
  });

  it("keeps a recorded own choice that the cloud cannot serve now, on the shared address, and says so", async () => {
    const { appDir, installs, t } = setup({
      config: { distributionId: DIST },
      recorded: { choice: "own", ownAddress: HOST },
    });
    await install(t, appDir);
    expect(installs[0]!.address).toEqual({ choice: "own", ownAddress: null });
    expect(t.progress()).toContain("keeps its own-address setting");
  });

  it("gives no address on a cloud data server that predates own addresses", async () => {
    const { appDir, installs, t } = setup({ config: { customDomainStatus: status() } });
    await install(t, appDir);
    expect(installs[0]!.address).toEqual({ choice: null, ownAddress: null });
  });

  // APP-LIFE-384: the edge of a cloud from before STA-409 reads the old store.
  it("refuses a web app on a cloud that still holds the old own-address store, before anything deploys", async () => {
    const { appDir, installs, commands, t } = setup({
      config: { ownAddressStoreArn: STORE, customDomainStatus: status() },
    });
    const err = await install(t, appDir).catch((e: unknown) => e);
    expect(err).toEqual(withCode("REFUSED"));
    expect((err as Error).message).toBe(
      "This cloud predates the current own addresses. Update the platform first: starkeep update --all.",
    );
    expect(installs).toEqual([]);
    expect(commands).toEqual([]);
  });

  it("installs a mobile app alone on a cloud that still holds the old store", async () => {
    const { appDir, installs, t } = setup({
      config: { ownAddressStoreArn: STORE, customDomainStatus: status() },
      manifest: {
        mobile: {
          android: {
            package: "com.example.app",
            signingCertSha256: ["a".repeat(64)],
            callbackScheme: "exampleapp",
          },
        },
      },
    });
    await install(t, appDir, undefined, ["mobile"]);
    expect(installs).toHaveLength(1);
    expect(installs[0]!.address).toBeUndefined();
  });

  describe("an edge whose address map has no room (F141, APP-LIFE-385)", () => {
    const FULL = fullAddressRows("example-app", "cloud.example.com");

    const NO_ROOM =
      "example-app was not installed, and nothing changed. " +
      "The cloud's edge has no room for more web apps. This limit was anticipated. " +
      "Contact the maintainer, or file an issue at https://github.com/starkeep-org/starkeep-core/issues, " +
      "and the maintainers will resolve it.\nAs a quick workaround, uninstall a web app.";

    it("refuses an asked-for own address before anything deploys", async () => {
      const { appDir, installs, commands, t } = setup({ config: ready, rows: FULL });
      // Only the dependency install runs, which the app client's check reads.
      const err = await install(t, appDir, "own").catch((e: unknown) => e);
      expect(err).toEqual(withCode("REFUSED"));
      expect((err as Error).message).toBe(NO_ROOM);
      expect(installs).toEqual([]);
      expect(commands.some((c) => c.includes("bundle"))).toBe(false);
    });

    it("refuses an app that follows the default or asks for the shared address, before anything deploys", async () => {
      for (const address of [undefined, "shared"] as const) {
        const { appDir, installs, t } = setup({ config: ready, rows: FULL });
        const err = await install(t, appDir, address).catch((e: unknown) => e);
        expect(err).toEqual(withCode("REFUSED"));
        expect((err as Error).message).toBe(NO_ROOM);
        expect(installs).toEqual([]);
      }
    });

    it("installs again an app the room already holds, on its own address", async () => {
      const { appDir, installs, t } = setup({
        config: ready,
        rows: [...FULL.slice(1), { appId: "example-app", ownAddress: HOST, movedAt: null }],
        recorded: { choice: null, ownAddress: HOST, webApp: true },
      });
      await install(t, appDir);
      expect(installs[0]!.address?.ownAddress).toBe(HOST);
    });
  });

  // A move records its time only when the web app answered somewhere before.
  it("counts an address change as a move only for a web app that was installed", async () => {
    const first = setup({ config: ready });
    await install(first.t, first.appDir);
    expect(first.installs[0]!.address).toEqual({ choice: null, ownAddress: HOST });
    const again = setup({
      config: ready,
      recorded: { choice: null, ownAddress: null, webApp: true },
    });
    await install(again.t, again.appDir);
    expect(again.installs[0]!.address).toEqual({
      choice: null,
      ownAddress: HOST,
      answeredBefore: true,
    });
  });

  describe("an app built on an app client from before own addresses (STA-392)", () => {
    /** Gives the app's folder an installed @starkeep/app-client at `version`. */
    function onAppClient(appDir: string, version: string): string {
      const pkg = join(appDir, "node_modules", "@starkeep", "app-client");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(
        join(pkg, "package.json"),
        JSON.stringify({ name: "@starkeep/app-client", version }),
      );
      return appDir;
    }

    it("installs it on the shared address, keeps the choice, and says why (APP-LIFE-340)", async () => {
      const { appDir, installs, t } = setup({ config: ready });
      const result = await install(t, onAppClient(appDir, "0.12.0"));
      expect(installs[0]!.address).toEqual({ choice: null, ownAddress: null });
      expect(result.ownAddress).toBeUndefined();
      expect(t.progress()).toContain(
        "example-app stays on the shared address: its @starkeep/app-client 0.12.0 predates 0.16.0.",
      );

      // A stored own choice stays stored.
      const chosen = setup({ config: ready, recorded: { choice: "own", ownAddress: null } });
      await install(chosen.t, onAppClient(chosen.appDir, "0.12.0"));
      expect(chosen.installs[0]!.address).toEqual({ choice: "own", ownAddress: null });
      // The reason is the app client, not the cloud.
      expect(chosen.t.progress()).not.toContain("this cloud cannot serve an own address");
    });

    it("refuses an own address before anything deploys, and exits with the reason (APP-LIFE-341)", async () => {
      const { appDir, installs, commands, t } = setup({ config: ready });
      const err = await install(t, onAppClient(appDir, "0.12.0"), "own").catch((e: unknown) => e);
      expect(err).toEqual(withCode("REFUSED"));
      expect((err as Error).message).toBe(
        "example-app cannot answer on its own address: its @starkeep/app-client 0.12.0 predates 0.16.0.",
      );
      expect(installs).toEqual([]);
      expect(commands.some((c) => c.includes("bundle"))).toBe(false);
    });

    it("judges the app client that the dependency install brings, not the one installed before", async () => {
      const host = "example-app.cloud.example.com";
      const { appDir, installs, t } = setup({
        config: ready,
        recorded: { choice: null, ownAddress: host },
        manifest: {},
      });
      onAppClient(appDir, "0.12.0");
      // The lockfile names 0.17.0, so the install replaces the older copy.
      const run = t.ctx.overrides!.runCommand!;
      t.ctx.overrides!.runCommand = async (spec, emit) => {
        if (!spec.env?.STARKEEP_BUNDLE_OUT) onAppClient(appDir, "0.17.0");
        return run(spec, emit);
      };
      const result = await install(t, appDir);
      expect(installs[0]!.address).toEqual({ choice: null, ownAddress: host });
      expect(result.ownAddressUnusable).toBeUndefined();
      expect(t.progress()).not.toContain("cannot sign members in");
    });

    it("leaves it on the own address it answers on, warns, and reports it (APP-LIFE-342)", async () => {
      const host = "example-app.cloud.example.com";
      const { appDir, installs, t } = setup({
        config: ready,
        recorded: { choice: null, ownAddress: host },
        manifest: {},
      });
      const result = await install(t, onAppClient(appDir, "0.12.0"));
      expect(installs[0]!.address).toEqual({ choice: null, ownAddress: host });
      expect(result.ownAddressUnusable).toEqual({ version: "0.12.0", offline: false });
      expect(t.progress()).toContain(
        "Warning: example-app's @starkeep/app-client 0.12.0 cannot sign members in on its own address: `starkeep update example-app --cloud --shared-address` moves it.",
      );
    });

    it("gives an own address to an app on 0.16.0 or later, and to a prerelease of 0.16.0", async () => {
      for (const version of ["0.16.0", "0.17.0", "0.16.0-next.1"]) {
        const { appDir, installs, t } = setup({ config: ready });
        await install(t, onAppClient(appDir, version));
        expect(installs[0]!.address?.ownAddress).toBe("example-app.cloud.example.com");
      }
    });
  });

  describe("a site-only app (SITES-039)", () => {
    const siteOnly = {
      manifest: { targets: ["cloud"], infraRequirements: { publicSite: { bundleDir: "site" } } },
    };

    it("stays on the shared address by default, where its site answers", async () => {
      const { appDir, installs, t } = setup({ ...siteOnly, config: ready });
      const result = await install(t, appDir);
      expect(installs[0]!.address).toEqual({ choice: null, ownAddress: null });
      expect(result.ownAddress).toBeUndefined();
    });

    it("drops an own address the app had while it had compute", async () => {
      const { appDir, installs, t } = setup({
        ...siteOnly,
        config: ready,
        recorded: { choice: "own", ownAddress: HOST },
      });
      await install(t, appDir);
      expect(installs[0]!.address).toEqual({ choice: "own", ownAddress: null });
      expect(t.progress()).not.toContain("keeps its own-address setting");
    });

    it("refuses an own address, before anything deploys", async () => {
      const { appDir, installs, t } = setup({ ...siteOnly, config: ready });
      const refused = install(t, appDir, "own");
      await expect(refused).rejects.toEqual(withCode("INVALID_INPUT"));
      await expect(refused).rejects.toThrow(
        "example-app has only a public site, which answers on the main address.",
      );
      expect(installs).toHaveLength(0);
    });
  });

  it("leaves the address alone on an install without the web app", async () => {
    const { appDir, installs, t } = setup({ config: ready });
    await install(t, appDir, undefined, []);
    expect(installs[0]!.address).toBeUndefined();
  });

  it.each([
    ["no custom domain", { distributionId: DIST }],
    [
      "a certificate without the wildcard name",
      { ...ready, customDomainStatus: status({ wildcard: false }) },
    ],
    [
      "a domain still awaiting DNS",
      { ...ready, customDomainStatus: status({ status: "awaiting-dns" }) },
    ],
    ["a cloud data server that predates own addresses", { customDomainStatus: status() }],
    [
      "a cloud that still holds the old own-address store (APP-LIFE-384)",
      { ownAddressStoreArn: STORE, customDomainStatus: status() },
    ],
  ])("refuses an asked-for own address before deploying on %s", async (_label, config) => {
    const { appDir, installs, commands, t } = setup({ config });
    await expect(install(t, appDir, "own")).rejects.toEqual(withCode("REFUSED"));
    expect(installs).toEqual([]);
    expect(commands).toEqual([]);
  });

  it("refuses an external domain until the wildcard name points at the cloud (CLOUD-SETUP-176)", async () => {
    const asked: string[] = [];
    const external = {
      ...ready,
      customDomainStatus: status({ mode: "external", hostedZoneId: undefined }),
    };
    const pointsAt = async (name: string) => {
      asked.push(name);
      return false;
    };
    const { appDir, installs, t } = setup({ config: external, pointsAt });
    const err = await install(t, appDir, "own").catch((e: unknown) => e);
    expect(err).toEqual(withCode("REFUSED"));
    expect((err as Error).message).toContain("*.cloud.example.com");
    expect(asked).toEqual([HOST]);
    expect(installs).toEqual([]);
  });

  it("defaults to the shared address on an external domain whose wildcard name does not point at the cloud (CLOUD-SETUP-176)", async () => {
    const external = {
      ...ready,
      customDomainStatus: status({ mode: "external", hostedZoneId: undefined }),
    };
    const { appDir, installs, t } = setup({ config: external, pointsAt: async () => false });
    await install(t, appDir);
    expect(installs[0]!.address).toEqual({ choice: null, ownAddress: null });
  });

  it("installs on an external domain once the wildcard name points at the cloud", async () => {
    const external = {
      ...ready,
      customDomainStatus: status({ mode: "external", hostedZoneId: undefined }),
    };
    const { appDir, installs, t } = setup({ config: external, pointsAt: async () => true });
    await install(t, appDir, "own");
    expect(installs[0]!.address?.ownAddress).toBe(HOST);
  });

  it("refuses an address longer than DNS allows, which a long id on a long domain makes", async () => {
    // The longest domain a deployment takes, 239 characters, leaves 13 for
    // the app id and its dot within DNS's 253.
    const domain = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(47)}`;
    expect(domain).toHaveLength(239);
    const appId = "a-long-app-id";
    const longId = `${appId}x`;
    const config = { ...ready, customDomainStatus: status({ name: domain }) };

    const fits = setup({ config, manifest: { id: appId } });
    await installCloudAppOp(
      fits.t.ctx,
      { appId, appDir: fits.appDir, surfaces: ["web"], address: "own" },
      fits.t.emit,
    );
    expect(fits.installs[0]!.address?.ownAddress).toHaveLength(253);

    const { appDir, installs, commands, t } = setup({ config, manifest: { id: longId } });
    const err = await installCloudAppOp(
      t.ctx,
      { appId: longId, appDir, surfaces: ["web"], address: "own" },
      t.emit,
    ).catch((e: unknown) => e);
    expect(err).toEqual(withCode("REFUSED"));
    expect((err as Error).message).toContain(longId);
    expect(installs).toEqual([]);
    expect(commands).toEqual([]);
  });

  it("refuses an address for an install with no web app", async () => {
    const { appDir, t } = setup({ config: ready });
    await expect(install(t, appDir, "own", [])).rejects.toEqual(withCode("INVALID_INPUT"));
    await expect(install(t, appDir, "shared", [])).rejects.toEqual(withCode("INVALID_INPUT"));
  });

  it("refuses an unknown address", async () => {
    const { appDir, t } = setup({ config: ready });
    await expect(
      installCloudAppOp(
        t.ctx,
        { appId: "example-app", appDir, surfaces: ["web"], address: "elsewhere" as never },
        t.emit,
      ),
    ).rejects.toEqual(withCode("INVALID_INPUT"));
  });
});
