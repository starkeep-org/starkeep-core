/**
 * Give every installed app's role the file access that this checkout's
 * policies grant, from the manifest the cloud recorded (STA-295, plan C6).
 * A platform update runs it when the stored files move, so each cloud app
 * opens its files again without a reinstall (SHARED-218).
 */
import { refreshRuntimePolicy } from "../iam";
import { readRecordedApps } from "../recorded-apps";
import { openCloud, withInstallerSql } from "./cloud-access";
import type { Operation } from "./context";

export interface RefreshAppRolesResult {
  refreshed: string[];
  /** Apps whose access stays as it was, which a reinstall fixes. */
  needReinstall: string[];
}

/** Its install writes its own role, with no file access from a manifest. */
const CLOUD_DATA_SERVER = "cloud-data-server";

export const refreshAppRolesOp: Operation<Record<string, never>, RefreshAppRolesResult> = async (
  ctx,
  _input,
  emit,
) => {
  const cloud = await openCloud(ctx);
  const apps = await withInstallerSql(ctx, cloud, readRecordedApps);
  const result: RefreshAppRolesResult = { refreshed: [], needReinstall: [] };
  for (const { appId, manifest } of apps) {
    if (appId === CLOUD_DATA_SERVER) continue;
    const access = manifest?.infraRequirements;
    // A row from before the stored manifest names no access, and a role that
    // is gone has none to refresh. Neither may hold the whole cloud back.
    const refreshed =
      access !== undefined &&
      (await refreshRuntimePolicy({
        stackPrefix: cloud.config.stackPrefix,
        appId,
        fileAccess: access.fileAccess,
        fileAccessAll: access.fileAccessAll,
        managerCreds: await cloud.manager(),
      }));
    result[refreshed ? "refreshed" : "needReinstall"].push(appId);
  }
  for (const appId of result.needReinstall) {
    emit({
      type: "progress",
      message: `${appId} cannot open files until you install it again.`,
    });
  }
  return result;
};
