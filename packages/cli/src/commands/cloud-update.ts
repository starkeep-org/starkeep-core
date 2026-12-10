/**
 * The cloud data server update that `starkeep cloud domain` and
 * `starkeep cloud cost report` run: the note that the update also deploys
 * this checkout's code, and the install itself, under the platform lock.
 */
import { platformLine, platformNeedsDeploy } from "@starkeep/operator/deployment-state";
import { PLATFORM_RUN_OWNERS } from "@starkeep/operator/operation-runs";
import { runCloud } from "../cloud";
import { CliError } from "../errors";
import type { Io } from "../io";
import { CLOUD_MIGRATION_CATALOG } from "@starkeep/admin-installer/dsql-migrations/catalog";
import { compareLedger, NEEDS_UPDATE_COMMAND_MESSAGE } from "@starkeep/storage-adapter";
import { readCloudState } from "./cloud";
import { readCloudDatabase } from "./cloud-database";
import { refuseBackward } from "./platform";

/**
 * The note a command prints before the update when the install would also
 * change the cloud data server's code, or the refusal when the cloud runs
 * commits this checkout lacks (CLOUD-SETUP-185). A cloud database upgrade
 * that changes stored data, pending or stopped partway, waits for
 * `starkeep update --platform`, which asks first (STA-295, CLOUD-SETUP-218).
 */
export async function cloudUpdateNote(io: Io): Promise<string | null> {
  const state = await readCloudState(io, { signIn: true });
  if (!state) throw new CliError("Could not read the cloud. Run `starkeep login --admin`.");
  refuseBackward(state.platform, []);
  const database = await readCloudDatabase(io);
  const migrations = compareLedger([...CLOUD_MIGRATION_CATALOG], database.ledger ?? []);
  if (database.maintenance || migrations.pendingBreaking) {
    throw new CliError(NEEDS_UPDATE_COMMAND_MESSAGE);
  }
  if (!platformNeedsDeploy(state.platform)) return null;
  return (
    "The update also deploys this checkout's cloud data server, which differs from the one " +
    `the cloud runs: ${platformLine(state.platform)}.`
  );
}

/** Run the cloud data server install, with the input the command names. */
export async function runCloudUpdate(
  io: Io,
  command: string,
  input: Record<string, unknown> = {},
  options: { refuseRunning?: boolean } = {},
): Promise<void> {
  io.event({
    type: "progress",
    message: "Updating the cloud. This takes 10 to 20 minutes.",
  });
  await runCloud(io, {
    name: "install-cloud-data-server",
    input,
    owner: PLATFORM_RUN_OWNERS.installCloudDataServer,
    lock: "platform",
    command,
    ...(options.refuseRunning ? { refuseRunning: true } : {}),
  });
}
