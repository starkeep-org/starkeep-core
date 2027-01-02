import { resolve } from "node:path";
import { defineConfig } from "tsup";

export default defineConfig([
  {
    entry: [
      "src/index.ts",
      "src/load-env-auto.ts",
      "src/auth/index.ts",
      "src/auth/cookies.ts",
      "src/edge.ts",
      "src/lambda.ts",
      "src/web.ts",
      "src/hono.ts",
      "src/local.ts",
      "src/content-disposition.ts",
      "src/snapshot.ts",
    ],
    format: ["esm", "cjs"],
    dts: true,
    // No `clean` in either configuration: tsup runs both at once, and this
    // one's clean of `dist/` deleted the browser configuration's type
    // declarations under `dist/browser/`. The `build` script empties `dist/`
    // before tsup starts.
    sourcemap: true,
    platform: "node",
    // Keep the `node:` prefix. tsup strips it by default, and `node:sqlite`, which
    // the snapshot subpath imports, resolves only with the prefix: a bare
    // `sqlite` is an npm package name, not a builtin. Every Node this package
    // supports resolves the prefixed form of every builtin.
    removeNodeProtocol: false,
    // `writeShellWorker` (`./web`) finds `dist/shell/runtime.js` beside its
    // own module through `import.meta.url`, which the CommonJS build needs a
    // shim for.
    shims: true,
    // Chunk splitting stays on, which is tsup's default for ESM and what every
    // published version has shipped.
    //
    // Turning it off looked attractive while adding the `lambda` and `web`
    // entries — each would emit one self-contained file, easy to reason about
    // inside a Lambda zip. It is the wrong trade twice over. It would duplicate
    // `auth/verify.ts` into both `index.js` and `auth/index.js`, and an app
    // importing from both subpaths (all three do) would then hold two JWKS
    // caches instead of one. And it buys nothing: the only chunk `web` shares is
    // `lambda` itself, so the subpath is already free of `credentials.ts` and the
    // AWS SDK. `__tests__/subpath-deps.test.ts` follows the chunk graph and is
    // what actually holds that property.
  },
  // The offline copy's page entry and its worker (STA-95), built for the
  // browser: they import no Node built-in, and the app's bundler resolves
  // their dependencies.
  {
    entry: ["src/browser/index.ts", "src/browser/worker.ts", "src/browser/shared-data.ts"],
    outDir: "dist/browser",
    format: ["esm"],
    dts: true,
    sourcemap: true,
    platform: "browser",
    esbuildPlugins: [
      {
        name: "page-holds-no-key",
        setup(build) {
          build.onResolve({ filter: /^\.\/signed-ask$/ }, () => ({
            path: resolve("src/browser/signed-ask.ts"),
          }));
        },
      },
    ],
  },
  // The shell service worker's runtime (STA-95): one classic script with no
  // imports, because module service workers arrived late in Firefox and
  // Safari. `writeShellWorker` (`./web`) prepends the build's constants to it,
  // and copies the moving page's script into the app's `_immutable/` files.
  {
    entry: { runtime: "src/shell/entry.ts", moving: "src/shell/moving.ts" },
    outDir: "dist/shell",
    format: ["iife"],
    outExtension: () => ({ js: ".js" }),
    dts: false,
    sourcemap: false,
    platform: "browser",
  },
]);
