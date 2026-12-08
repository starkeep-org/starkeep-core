/**
 * Which app-client features the app under test serves (STA-316).
 *
 * Some journey steps drive a platform feature through the app's own server,
 * so they need the app-client code that serves it. Probe resolves core's
 * workspace app-client through `workspace:*` and serves every feature at once.
 * Another app pins a published app-client and adopts a feature only when it
 * moves to a release that has it. Such a step runs for an app that serves the
 * feature and skips, with the reason, for an app that does not.
 *
 * The app's dependency is the signal, so core keeps no list of apps. The app's
 * cloud bundle builds from the app's directory, and the app-client that
 * directory resolves is the one the cloud app runs.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The app-client features the journey drives through an app's own server.
 * `action` names what the feature serves, for the skip reason. `marker` is
 * the export that a version serving the feature carries.
 */
const FEATURES = {
  browserKey: {
    marker: "registerBrowserKey",
    action: "the browser-key session action POST /api/session/browser-key (STA-95)",
  },
} as const;

export type AppClientFeature = keyof typeof FEATURES;

export type AppClientAdoption = { serves: true } | { serves: false; reason: string };

/** Core's own app-client, which serves every feature. */
const WORKSPACE_APP_CLIENT = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "packages",
  "app-client",
);

/** The `@starkeep/app-client` folder that Node's lookup from `appDir` reaches. */
function findAppClient(appDir: string): string | undefined {
  let dir = resolve(appDir);
  for (;;) {
    const candidate = join(dir, "node_modules", "@starkeep", "app-client");
    if (existsSync(join(candidate, "package.json"))) return realpathSync(candidate);
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** Whether the app in `appDir` serves `feature`, and why not when it does not. */
export function appClientServes(appDir: string, feature: AppClientFeature): AppClientAdoption {
  const { marker, action } = FEATURES[feature];
  const pkgDir = findAppClient(appDir);
  if (!pkgDir) {
    return {
      serves: false,
      reason: `${appDir} resolves no @starkeep/app-client, so the app does not serve ${action}.`,
    };
  }
  // The workspace package may have no dist/ outside a build, so it is never
  // loaded: Probe runs the step, and fails it if the feature broke.
  if (existsSync(WORKSPACE_APP_CLIENT) && pkgDir === realpathSync(WORKSPACE_APP_CLIENT)) {
    return { serves: true };
  }
  const { version } = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf-8")) as {
    version?: string;
  };
  const label = `@starkeep/app-client ${version ?? "(no version)"} at ${pkgDir}`;
  let exported: Record<string, unknown>;
  try {
    exported = createRequire(import.meta.url)(pkgDir) as Record<string, unknown>;
  } catch (err) {
    return {
      serves: false,
      reason: `${label} failed to load (${err instanceof Error ? err.message : String(err)}), so the journey cannot tell whether the app serves ${action}.`,
    };
  }
  if (typeof exported[marker] === "function") return { serves: true };
  return {
    serves: false,
    reason: `${label} does not export ${marker}, so the app does not serve ${action}. The step runs once the app adopts an app-client release that has it.`,
  };
}
