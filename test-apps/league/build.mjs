#!/usr/bin/env node
/**
 * Build League's `dist.zip` for a cloud install, at `STARKEEP_BUNDLE_OUT`. The
 * bundle holds every dependency, because the Lambda runtime provides none.
 */
import { execSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildPage } from "./build-page.mjs";

const out = process.env.STARKEEP_BUNDLE_OUT;
if (!out) throw new Error("STARKEEP_BUNDLE_OUT is not set (cli-install-app sets it)");

const pkgDir = dirname(fileURLToPath(import.meta.url));
const staging = join(pkgDir, ".build-staging");
execSync('pnpm --filter "@starkeep/app-client" build', {
  cwd: resolve(pkgDir, "..", ".."),
  stdio: "inherit",
});

rmSync(staging, { recursive: true, force: true });
mkdirSync(staging, { recursive: true });
await build({
  entryPoints: [join(pkgDir, "src", "static-handler.ts")],
  bundle: true,
  platform: "node",
  target: "node24",
  format: "esm",
  outfile: join(staging, "static-handler.mjs"),
  external: ["node:*"],
  banner: {
    // The bundle pulls in CommonJS dependencies that expect `require`.
    js: "import { createRequire as __cr } from 'node:module';\nconst require = __cr(import.meta.url);",
  },
});
await buildPage(join(staging, "assets"), "/apps/league/");

mkdirSync(dirname(out), { recursive: true });
rmSync(out, { force: true });
execSync(`zip -rq "${out}" static-handler.mjs assets`, { cwd: staging, stdio: "inherit" });
rmSync(staging, { recursive: true });
console.log(`Built: ${out}`);
