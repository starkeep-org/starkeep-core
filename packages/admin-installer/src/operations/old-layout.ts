/**
 * The three operations on the files of the old layout (STA-295, plan C5).
 * `starkeep update --platform` runs the survey before its question, and the
 * move inside the maintenance window. `starkeep update --cleanup` runs the
 * survey again, and then the cleanup.
 */
import { COMMON_DATA_MIGRATION_ID } from "../dsql-migrations/catalog";
import { readCloudLedger, readMaintenance } from "../dsql-migrations/state";
import { withOldLayoutAccess } from "../old-layout-access";
import {
  abortUploadsInProgress,
  cleanUpOldLayout,
  copyToCommonData,
  surveyOldLayout,
  type FilesBucket,
  type OldLayoutSurvey,
} from "../old-layout-objects";
import type { MoveObjectsWork } from "../temp-policies";
import { openCloud, withAdminSql, withInstallerSql, type OpenCloud } from "./cloud-access";
import type { Operation, OperationContext } from "./context";
import { OperationError } from "./errors";
import type { Emit } from "./events";

export type { OldLayoutSurvey };

/** The cleanup's refusal before the move finished (CLOUD-SETUP-225). */
export const NOTHING_TO_CLEAN_UP =
  "Nothing to clean up yet: the cloud has not finished the move to the common data layout.";

/**
 * How long before the move's end the cleanup still copies an original that
 * lacks its copy. The end comes from the operator's clock and a file's arrival
 * from S3's. AWS refuses a caller whose clock is off by much less than this.
 */
const CLOCK_MARGIN_MS = 60 * 60 * 1000;

function withFiles<T>(
  cloud: OpenCloud,
  work: MoveObjectsWork,
  body: (files: FilesBucket) => Promise<T>,
): Promise<T> {
  return withOldLayoutAccess(
    {
      stackPrefix: cloud.config.stackPrefix,
      region: cloud.region,
      accountId: cloud.accountId,
      filesBucket: cloud.config.s3Bucket,
      work,
      manager: cloud.manager,
    },
    body,
  );
}

export const files = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "file" : "files"}`;

/** One line for every 500 copies, so a long copy shows that it goes on. */
function copyProgress(emit: Emit): (done: number, total: number) => void {
  return (done, total) => {
    if (done % 500 === 0 && done < total) {
      emit({
        type: "progress",
        message: `Copied ${done.toLocaleString("en-US")} of ${files(total)}.`,
      });
    }
  };
}

export const surveyOldLayoutOp: Operation<Record<string, never>, OldLayoutSurvey> = async (ctx) =>
  withFiles(await openCloud(ctx), "survey", surveyOldLayout);

export interface MoveObjectsInput {
  /** The copy after the migration, which says nothing when nothing arrived meanwhile. */
  catchUp?: boolean;
}

export interface MoveObjectsResult {
  cancelledUploads: number;
  copied: number;
  bytes: number;
}

export const moveObjectsOp: Operation<MoveObjectsInput, MoveObjectsResult> = async (
  ctx,
  input,
  emit,
) =>
  withFiles(await openCloud(ctx), "move", async (bucket) => {
    const cancelledUploads = await abortUploadsInProgress(bucket);
    if (cancelledUploads > 0) {
      emit({
        type: "progress",
        message:
          cancelledUploads === 1
            ? "Cancelled 1 upload in progress. Its device sends it again after the upgrade."
            : `Cancelled ${cancelledUploads} uploads in progress. Devices send them again after the upgrade.`,
      });
    }
    const { copied, bytes } = await copyToCommonData(bucket, { onProgress: copyProgress(emit) });
    if (copied > 0 || !input.catchUp) {
      emit({ type: "progress", message: `Copied ${files(copied)} to common-data/.` });
    }
    return { cancelledUploads, copied, bytes };
  });

export interface CleanUpInput {
  /** The operator approved the deletion. */
  confirmed?: boolean;
}

export interface CleanUpResult {
  deleted: number;
  /** Files that arrived after the move, which the cleanup copied first. */
  copied: number;
}

/** When the move finished, or a refusal while it has not (CLOUD-SETUP-225). */
async function moveEnd(ctx: OperationContext, cloud: OpenCloud): Promise<Date> {
  const { ledger, flag } = await withInstallerSql(ctx, cloud, async (run) => ({
    ledger: await readCloudLedger(run),
    flag: await readMaintenance(run),
  }));
  const finishedAt = ledger?.find((row) => row.id === COMMON_DATA_MIGRATION_ID)?.finishedAt;
  // The flag stays until the copy after the migration and the cloud's check.
  if (!finishedAt || flag) throw new OperationError("REFUSED", NOTHING_TO_CLEAN_UP);
  return new Date(finishedAt);
}

export const cleanUpOldLayoutOp: Operation<CleanUpInput, CleanUpResult> = async (
  ctx,
  input,
  emit,
) => {
  if (input.confirmed !== true) {
    throw new OperationError("NOT_CONFIRMED", "The cleanup deletes files, so it needs a yes.");
  }
  const cloud = await openCloud(ctx);
  const movedAt = await moveEnd(ctx, cloud);
  const result = await withFiles(cloud, "cleanup", (bucket) =>
    cleanUpOldLayout(bucket, {
      arrivedSince: new Date(movedAt.getTime() - CLOCK_MARGIN_MS),
      onProgress: copyProgress(emit),
    }),
  );
  await withAdminSql(ctx, cloud, (admin) => admin.recordCleanUp(COMMON_DATA_MIGRATION_ID));
  emit({ type: "progress", message: `Deleted ${files(result.deleted)} under shared/.` });
  return result;
};
