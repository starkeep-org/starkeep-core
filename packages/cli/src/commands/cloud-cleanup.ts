/**
 * `starkeep update --cleanup`: delete the originals that the move to the
 * common data layout left under `shared/` (STA-295, R47). The move keeps them
 * until the operator has seen members' devices work.
 */
import type { CleanUpResult } from "@starkeep/admin-installer/operations";
import {
  NOTHING_TO_CLEAN_UP,
  NO_OLD_LAYOUT,
} from "@starkeep/admin-installer/dsql-migrations/catalog";
import { PLATFORM_RUN_OWNERS } from "@starkeep/operator/operation-runs";
import { cloudInstalled, runCloud } from "../cloud";
import { CliError } from "../errors";
import type { Io } from "../io";
import { commonDataMove, readCloudDatabase } from "./cloud-database";
import { fileCount, fileSize, surveyOldLayout } from "./cloud-upgrade";

const COMMAND = "starkeep update --cleanup";

/** What the cleanup deleted, or null when the cloud never held the old layout or lost it already. */
export async function cleanUpOldFiles(
  io: Io,
  options: { yes: boolean },
): Promise<CleanUpResult | null> {
  if (!cloudInstalled()) {
    throw new CliError("This computer has no cloud. Run `starkeep setup --cloud` first.");
  }
  const move = commonDataMove(await readCloudDatabase(io));
  if (move.cleanedUp) {
    io.event({ type: "progress", message: NO_OLD_LAYOUT });
    return null;
  }
  if (!move.finished) throw new CliError(NOTHING_TO_CLEAN_UP);
  const {
    files,
    bytes,
    withoutCopy = 0,
  } = await surveyOldLayout(io, { command: COMMAND, forCleanUp: true });
  // A cleanup that stopped after its last delete finds none, and records so.
  if (files > 0) {
    io.event({
      type: "progress",
      message:
        `The cleanup deletes ${fileCount(files)} (${fileSize(bytes)}) under shared/.` +
        withoutCopyText(withoutCopy),
    });
    const question = "Delete them? They can be recovered for 30 days.";
    if (!(await io.confirm(question, options))) {
      throw new CliError("The cleanup was declined. Nothing was deleted.");
    }
  }
  const result = (await runCloud(io, {
    name: "clean-up-old-layout",
    input: { confirmed: true },
    owner: PLATFORM_RUN_OWNERS.cleanUpOldLayout,
    lock: "platform",
    command: COMMAND,
  })) as CleanUpResult;
  io.event({
    type: "progress",
    message:
      "Next: run `starkeep update --bootstrap` to remove shared/ from the permission boundaries.",
  });
  return result;
}

/** The cleanup copies every other file that lacks its copy, also one in the Trash (F53). */
function withoutCopyText(count: number): string {
  if (count === 0) return "";
  return count === 1
    ? " 1 of them has no copy, because no record names it."
    : ` ${count.toLocaleString("en-US")} of them have no copy, because no record names them.`;
}
