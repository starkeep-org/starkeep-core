/**
 * The two builds of the cloud data server. The ordinary build, which every
 * live cloud runs, reads no file of the test tools and holds no proof but the
 * genuine phone's. The build for emulators, which only a disposable test cloud
 * runs, replaces `phone-proofs.ts` alone and never touches the checkout's
 * `dist.zip` (ACCESS-460, the checkout that last prepared a test cloud).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildEmulatorBundle } from "../../../../../e2e-aws/src/emulator-cloud/bundle.js";

const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST_ZIP = join(PACKAGE_DIR, "dist.zip");
const BUNDLE_TIMEOUT_MS = 120_000;

interface Bundler {
  bundleCloudDataServer(options?: {
    outputZip?: string;
    replace?: { module: string; with: string };
  }): Promise<{ outputZip: string; inputs: string[] }>;
}

const bundler = async () =>
  (await import(pathToFileURL(join(PACKAGE_DIR, "bundle.mjs")).href)) as Bundler;

function digest(path: string): string | null {
  return existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null;
}

function apiHandler(zip: string, dir: string): string {
  execFileSync("unzip", ["-q", "-o", zip, "api-handler.js", "-d", dir]);
  return readFileSync(join(dir, "api-handler.js"), "utf-8");
}

describe("the cloud data server's builds", () => {
  let dir: string;
  let distBefore: string | null;
  let ordinary: { outputZip: string; inputs: string[] };
  let emulators: Awaited<ReturnType<typeof buildEmulatorBundle>>;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "cloud-data-server-builds-"));
    distBefore = digest(DIST_ZIP);
    const { bundleCloudDataServer } = await bundler();
    ordinary = await bundleCloudDataServer({ outputZip: join(dir, "ordinary.zip") });
    emulators = await buildEmulatorBundle(dir);
  }, BUNDLE_TIMEOUT_MS);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("leaves the checkout's dist.zip as it was when it builds for emulators (ACCESS-460)", () => {
    expect(digest(DIST_ZIP)).toBe(distBefore);
    expect(emulators.zipPath.startsWith(dir)).toBe(true);
  });

  it("builds the ordinary build from no file of the test tools, with the genuine phone's proof alone (ACCESS-460)", () => {
    expect(ordinary.inputs.filter((input) => input.startsWith("e2e-aws/"))).toEqual([]);
    expect(ordinary.inputs).toContain(
      "packages/admin-installer/builtin-apps/cloud-data-server/src/phone-proofs.ts",
    );
    const code = apiHandler(ordinary.outputZip, join(dir, "ordinary"));
    expect(code).toContain("genuine-phone");
    expect(code).not.toContain("android-emulator");
    expect(code).not.toContain("Droid Unregistered Device CA");
    expect(code).not.toContain("__setAttestationForTests");
  });

  it("replaces the cloud's list of proofs with the emulator's, and nothing else", () => {
    expect(emulators.inputs).toContain("e2e-aws/src/emulator-cloud/phone-proofs.ts");
    expect(emulators.inputs).not.toContain(
      "packages/admin-installer/builtin-apps/cloud-data-server/src/phone-proofs.ts",
    );
    const outside = emulators.inputs.filter(
      (input) => input.startsWith("e2e-aws/") && !ordinary.inputs.includes(input),
    );
    expect(outside).toEqual(["e2e-aws/src/emulator-cloud/phone-proofs.ts"]);
    const code = apiHandler(emulators.zipPath, join(dir, "emulators"));
    expect(code).toContain("android-emulator");
    expect(emulators.sha256).toBe(
      createHash("sha256").update(readFileSync(emulators.zipPath)).digest("base64"),
    );
  });

  it(
    "refuses a replacement that no source imports",
    async () => {
      const { bundleCloudDataServer } = await bundler();
      await expect(
        bundleCloudDataServer({
          outputZip: join(dir, "none.zip"),
          replace: { module: "no-such-module", with: join(dir, "x.ts") },
        }),
      ).rejects.toThrow("No source imports ./no-such-module.js, so nothing was replaced.");
      expect(existsSync(join(dir, "none.zip"))).toBe(false);
    },
    BUNDLE_TIMEOUT_MS,
  );
});

describe("build.mjs, which every ordinary install runs", () => {
  afterEach(() => {
    vi.doUnmock("node:child_process");
    vi.doUnmock("../bundle.mjs");
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("asks for the ordinary build, also in a shell that holds a test run's variables (ACCESS-460)", async () => {
    const bundle = vi.fn(async (..._options: unknown[]) => ({ outputZip: DIST_ZIP, inputs: [] }));
    vi.doMock("node:child_process", () => ({ execSync: vi.fn() }));
    vi.doMock("../bundle.mjs", () => ({ bundleCloudDataServer: bundle }));
    vi.stubEnv("STARKEEP_AWS_TESTS", "1");
    vi.stubEnv("STARKEEP_AWS_EMULATOR_CLOUD", "1");
    vi.stubEnv("STARKEEP_AWS_STACK_PREFIX", "sktestlive");

    // @ts-expect-error: a plain JavaScript script, which exports nothing.
    await import("../build.mjs");

    expect(bundle.mock.calls).toEqual([[]]);
  });
});
