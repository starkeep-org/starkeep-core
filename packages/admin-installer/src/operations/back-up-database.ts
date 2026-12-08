/**
 * Back up the cloud database now and wait for the backup to finish (STA-309,
 * plan D5), as two operations with the same input, result and errors:
 *
 * - `back-up-database` takes a backup on demand, for `starkeep cloud backup
 *   now` and admin-web. A second start while one runs follows the first.
 * - `back-up-before-upgrade` takes a backup before an upgrade, for STA-295's
 *   platform update, after it sets the maintenance flag. It runs in a slot of
 *   its own, so it never follows a backup on demand that started before the
 *   flag: AWS queues its job behind a running one, and the update gets a
 *   backup of the state the upgrade starts from, listed as "before upgrade
 *   <id>".
 *
 * Neither takes the platform lock of its own accord: a backup changes no
 * deployment. The update calls the second while it holds the platform lock.
 */
import { backUpCloudDatabase, type BackUpInput, type BackUpResult } from "../backups";
import type { Operation } from "./context";
import { loadInstallerConfig } from "./config";
import { OperationError } from "./errors";
import { backupAwsFor } from "./ensure-backups";

export type { BackUpInput, BackUpResult };

/** The input `operation` takes, or INVALID_INPUT naming the operation that takes it. */
function validInput(input: unknown, operation: "on-demand" | "before-upgrade"): BackUpInput {
  const i = input as Partial<{ kind: unknown; upgradeId: unknown }>;
  if (operation === "on-demand" && i?.kind === "on-demand") return { kind: "on-demand" };
  if (
    operation === "before-upgrade" &&
    i?.kind === "before-upgrade" &&
    typeof i.upgradeId === "string" &&
    i.upgradeId.trim()
  ) {
    return { kind: "before-upgrade", upgradeId: i.upgradeId.trim() };
  }
  throw new OperationError(
    "INVALID_INPUT",
    operation === "on-demand"
      ? 'back-up-database takes { "kind": "on-demand" }. A backup before an upgrade runs as back-up-before-upgrade.'
      : 'back-up-before-upgrade takes { "kind": "before-upgrade", "upgradeId": "<id>" }.',
  );
}

async function backUp(
  ctx: Parameters<Operation<BackUpInput, BackUpResult>>[0],
  input: BackUpInput,
  emit: Parameters<Operation<BackUpInput, BackUpResult>>[2],
): Promise<BackUpResult> {
  const config = loadInstallerConfig(ctx.starkeepDir);
  return backUpCloudDatabase(await backupAwsFor(ctx, config), input, emit);
}

export const backUpDatabaseOp: Operation<BackUpInput, BackUpResult> = async (ctx, input, emit) =>
  backUp(ctx, validInput(input, "on-demand"), emit);

export const backUpBeforeUpgradeOp: Operation<BackUpInput, BackUpResult> = async (
  ctx,
  input,
  emit,
) => backUp(ctx, validInput(input, "before-upgrade"), emit);
