/**
 * The build of the cloud data server that a test cloud prepared for emulators
 * runs: the ordinary sources, with `phone-proofs.ts` of this folder in place of
 * the cloud's own. The build goes to a folder the caller names, never to the
 * checkout's `dist.zip`, which stays the ordinary build.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

/** The cloud data server's package, whose `bundle.mjs` does the bundling. */
export const CLOUD_DATA_SERVER_DIR = resolve(
  HERE,
  "../../../packages/admin-installer/builtin-apps/cloud-data-server",
);

/** The module that replaces the cloud's `phone-proofs.ts` in this build. */
export const EMULATOR_PROOFS_MODULE = join(HERE, "phone-proofs.ts");

interface BundleModule {
  bundleCloudDataServer(options?: {
    outputZip?: string;
    replace?: { module: string; with: string };
  }): Promise<{ outputZip: string; inputs: string[] }>;
}

/** `bundle.mjs` of the cloud data server, loaded at run time because it is plain JavaScript. */
export async function cloudDataServerBundler(): Promise<BundleModule> {
  return (await import(
    pathToFileURL(join(CLOUD_DATA_SERVER_DIR, "bundle.mjs")).href
  )) as BundleModule;
}

export interface EmulatorBundle {
  readonly zipPath: string;
  /** Base64 SHA-256 of the zip, which Lambda reports as the function's `CodeSha256`. */
  readonly sha256: string;
  /** The source files the bundles read, relative to the repository root. */
  readonly inputs: readonly string[];
}

/** Build the emulator's build of the cloud data server into `dir`. */
export async function buildEmulatorBundle(dir: string): Promise<EmulatorBundle> {
  const { bundleCloudDataServer } = await cloudDataServerBundler();
  const { outputZip, inputs } = await bundleCloudDataServer({
    outputZip: join(dir, "cloud-data-server-emulators.zip"),
    replace: { module: "phone-proofs", with: EMULATOR_PROOFS_MODULE },
  });
  const sha256 = createHash("sha256").update(readFileSync(outputZip)).digest("base64");
  return { zipPath: outputZip, sha256, inputs };
}
