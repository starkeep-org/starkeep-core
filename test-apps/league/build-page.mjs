import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { writeShellWorker } from "@starkeep/app-client/web";
import { build } from "vite";

const here = (path) => fileURLToPath(new URL(path, import.meta.url));

/** Build League's page into `outDir`, for a server that answers under `base`. */
export async function buildPage(outDir, base) {
  await build({
    configFile: false,
    logLevel: "warn",
    root: here("./page"),
    base,
    worker: { format: "es" },
    build: { outDir, assetsDir: "_immutable", target: "es2022", emptyOutDir: true },
  });
  // The worker opens the page without a connection.
  await writeShellWorker({
    manifest: JSON.parse(readFileSync(here("./starkeep.manifest.json"), "utf8")),
    assetsDir: outDir,
    staticPaths: ["/_immutable/*"],
    shellPaths: ["/"],
  });
}
