/**
 * Bundle the cloud data server's entry points and zip them: the half of
 * `build.mjs` that runs after the workspace packages are built.
 *
 * `build.mjs` calls {@link bundleCloudDataServer} with no options and gets the
 * ordinary `dist.zip`. The test tools of `e2e-aws/src/emulator-cloud/` call it
 * with another output and one replaced module, for the build that a disposable
 * test cloud runs when it accepts emulators. The ordinary build never reads a
 * file outside this package's sources and the workspace packages.
 *
 * Each entry's bundle is CommonJS, because Lambda's default loader expects it
 * unless the zip carries a package.json with type=module or the file is named
 * .mjs. The zip's layout is "files at the zip root", so `api-handler.handler`
 * resolves to api-handler.js's `handler` export.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const pkgDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(pkgDir, "..", "..", "..", "..");

/** The ordinary artifact, which the install deploys. */
export const DIST_ZIP = join(pkgDir, "dist.zip");

/**
 * Each entry's output name, and the source file it bundles. The session,
 * origin and delegated authorizers, and the notice authorizer that IoT Core
 * invokes on each device's CONNECT (STA-353), share the broker's artifact; the
 * program deploys the notice authorizer only with the bootstrap's push
 * capability. The job dispatcher shares the broker's code and role.
 */
export const ENTRIES = {
  "api-handler": "api-handler",
  "session-authorizer": "session-authorizer",
  "origin-authorizer": "origin-authorizer",
  "delegated-authorizer": "delegated-authorizer",
  dispatcher: "dispatcher-handler",
  "push-authorizer": "push-authorizer",
};

/**
 * Bundle every entry and zip the result to `outputZip`.
 *
 * `replace`, when given, swaps the module that the sources import as
 * `./<replace.module>.js` for the file `replace.with`. The bundle throws when
 * no source imported the module, so a renamed module never yields a build that
 * silently kept the original.
 *
 * Returns the source files the bundles read, relative to the repository root.
 *
 * @param {{ outputZip?: string, replace?: { module: string, with: string } }} [options]
 * @returns {Promise<{ outputZip: string, inputs: string[] }>}
 */
export async function bundleCloudDataServer(options = {}) {
  const outputZip = resolve(options.outputZip ?? DIST_ZIP);
  const replace = options.replace;
  let replaced = 0;
  const plugins = replace
    ? [
        {
          name: "replace-module",
          setup(b) {
            const filter = new RegExp(`^\\./${replace.module}(\\.js|\\.ts)?$`);
            b.onResolve({ filter }, (args) => {
              if (dirname(args.importer) !== join(pkgDir, "src")) return undefined;
              replaced += 1;
              return { path: resolve(replace.with) };
            });
          },
        },
      ]
    : [];

  const staging = mkdtempSync(join(tmpdir(), "cloud-data-server-bundle-"));
  const inputs = new Set();
  try {
    for (const [entry, source] of Object.entries(ENTRIES)) {
      console.log(`Bundling ${entry} with esbuild…`);
      const result = await build({
        entryPoints: [join(pkgDir, "src", `${source}.ts`)],
        bundle: true,
        platform: "node",
        target: "node24",
        format: "cjs",
        outfile: join(staging, `${entry}.js`),
        external: [],
        metafile: true,
        plugins,
      });
      for (const input of Object.keys(result.metafile.inputs)) {
        inputs.add(relative(repoRoot, resolve(input)));
      }
    }
    if (replace && replaced === 0) {
      throw new Error(`No source imports ./${replace.module}.js, so nothing was replaced.`);
    }
    console.log(`Creating ${outputZip}…`);
    if (existsSync(outputZip)) rmSync(outputZip);
    execFileSync("zip", ["-j", outputZip, ...Object.keys(ENTRIES).map((entry) => `${entry}.js`)], {
      cwd: staging,
      stdio: "inherit",
    });
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { outputZip, inputs: [...inputs].sort() };
}
