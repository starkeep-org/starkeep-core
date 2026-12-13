/**
 * Whether an app's code can sign members in on an own address (STA-392).
 *
 * On an own address, sessions live in `__Host-` cookies, which
 * `@starkeep/app-client` reads from 0.16.0 on. An app built on an older app
 * client sends members back to its Sign In page after every sign-in there.
 * The check reads the version of `@starkeep/app-client` that the app's folder
 * resolves, which is the code an install deploys.
 *
 * The package's `exports` map hides `package.json`, so the check walks up
 * from the folder through each `node_modules/@starkeep/app-client`. A
 * workspace link resolves to the linked package, whose version counts. An app
 * that declares no app client, or one whose version does not parse, counts as
 * ready: no known harm follows, and a refusal needs one.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SourceCommit } from "./deployed-source";
import { sourceCommitOf } from "./deployed-source";

/** The first `@starkeep/app-client` that reads the own address's session cookies. */
export const FIRST_OWN_ADDRESS_APP_CLIENT = "0.16.0";

export type OwnAddressReadiness =
  | { state: "ready"; version: string | null; warning?: string }
  | { state: "not-ready"; version: string }
  | { state: "unknown" };

const PACKAGE = "@starkeep/app-client";

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** The version the folder resolves, else the one its package.json declares, else null. */
function appClientVersion(appDir: string): string | null {
  for (let dir = appDir; ; dir = dirname(dir)) {
    const installed = join(dir, "node_modules", PACKAGE, "package.json");
    if (existsSync(installed)) {
      const version = readJson(installed)?.version;
      if (typeof version === "string") return version;
    }
    if (dirname(dir) === dir) break;
  }
  // A folder whose dependencies are not installed yet: the declared range's
  // lowest version is what an install of it would at least bring.
  const manifest = readJson(join(appDir, "package.json"));
  for (const field of ["dependencies", "devDependencies", "peerDependencies"]) {
    const declared = (manifest?.[field] as Record<string, unknown> | undefined)?.[PACKAGE];
    // A link names no version; its folder answers once the install runs.
    if (typeof declared === "string" && /^(workspace|link|file|portal):/.test(declared))
      return null;
    if (typeof declared === "string") return declared.replace(/^[\^~>=<\s]+/, "");
  }
  return null;
}

function parse(version: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function below(a: [number, number, number], b: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/** Whether the app in `appDir` can sign members in on an own address. */
export function ownAddressReadiness(appDir: string): OwnAddressReadiness {
  const version = appClientVersion(appDir);
  if (version === null) return { state: "ready", version: null };
  const parsed = parse(version);
  if (!parsed) {
    return {
      state: "ready",
      version,
      warning: `could not read ${PACKAGE} version "${version}", so its own-address support is unchecked.`,
    };
  }
  return below(parsed, parse(FIRST_OWN_ADDRESS_APP_CLIENT)!)
    ? { state: "not-ready", version }
    : { state: "ready", version };
}

/**
 * Readiness of an app the cloud runs, judged by its folder on this computer
 * only when the folder holds the commit the cloud runs, without uncommitted
 * changes (F100). Otherwise "unknown".
 */
export async function deployedReadiness(opts: {
  appDir: () => string | null;
  deployed: () => Promise<SourceCommit | null>;
  /** Tests stand in for git. */
  commitOf?: (dir: string) => SourceCommit;
}): Promise<OwnAddressReadiness> {
  const dir = opts.appDir();
  if (dir === null) return { state: "unknown" };
  const deployed = await opts.deployed();
  const here = (opts.commitOf ?? sourceCommitOf)(dir);
  if (!deployed?.commit || here.dirty || here.commit !== deployed.commit) {
    return { state: "unknown" };
  }
  return ownAddressReadiness(dir);
}

/** What the cloud operator reads about an app's own-address support (APP-LIFE-340 to 343). */
export const readinessMessages = {
  /** An app that follows the default or a stored own choice stays on the shared address. */
  staysShared: (appId: string, version: string) =>
    `${appId} stays on the shared address: its ${PACKAGE} ${version} cannot sign members in on an own address. Rebuild it on ${FIRST_OWN_ADDRESS_APP_CLIENT} or later.`,
  /** An explicit request for an own address. */
  refused: (appId: string, version: string) =>
    `${appId} cannot answer on its own address: its ${PACKAGE} ${version} cannot sign members in there. Rebuild it on ${FIRST_OWN_ADDRESS_APP_CLIENT} or later.`,
  /** An app that already answers on an own address it cannot use (F101). */
  stuck: (appId: string, version: string) =>
    `${appId} answers on its own address, but its ${PACKAGE} ${version} cannot sign members in there. To move it to the shared address, run \`starkeep update ${appId} --cloud --shared-address\`.`,
  /** An explicit move onto an own address of an app whose code this computer cannot check. */
  uncheckedMove: (appId: string) =>
    `${appId} keeps its address until \`starkeep update ${appId} --cloud --own-address\` checks its code.`,
  /** An app whose code this computer cannot check (F100). */
  unchecked: (appId: string) =>
    `${appId} stays on the shared address until \`starkeep update ${appId} --cloud\` checks its code.`,
};
