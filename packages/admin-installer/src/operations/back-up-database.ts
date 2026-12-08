/**
 * Back up the cloud database now and wait for the backup to finish (STA-309,
 * plan D5). The CLI's `starkeep cloud backup now`, admin-web and STA-295's
 * platform update start it; the update passes `before-upgrade` with the
 * upgrade's id, so the list names the backup by its upgrade.
 *
 * The operation takes no platform lock: it changes no deployment, AWS queues
 * a backup behind a running one, and the update calls it while it holds the
 * platform lock.
 */
import { backUpCloudDatabase, type BackUpInput, type BackUpResult } from "../backups";
import type { Operation } from "./context";
import { loadInstallerConfig } from "./config";
import { OperationError } from "./errors";
import { backupAwsFor } from "./ensure-backups";

export type { BackUpInput, BackUpResult };

function validInput(input: unknown): BackUpInput {
  const i = input as Partial<{ kind: unknown; upgradeId: unknown }>;
  if (i?.kind === "on-demand") return { kind: "on-demand" };
  if (i?.kind === "before-upgrade" && typeof i.upgradeId === "string" && i.upgradeId.trim()) {
    return { kind: "before-upgrade", upgradeId: i.upgradeId.trim() };
  }
  throw new OperationError(
    "INVALID_INPUT",
    'A backup\'s input is { "kind": "on-demand" } or { "kind": "before-upgrade", "upgradeId": "<id>" }.',
  );
}

export const backUpDatabaseOp: Operation<BackUpInput, BackUpResult> = async (ctx, input, emit) => {
  const kind = validInput(input);
  const config = loadInstallerConfig(ctx.starkeepDir);
  return backUpCloudDatabase(await backupAwsFor(ctx, config), kind, emit);
};
