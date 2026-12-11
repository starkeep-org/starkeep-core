/**
 * The three operations on the files of the old layout (STA-295, plan C5).
 * `starkeep update --platform` runs the survey before its question, and the
 * move inside the maintenance window. `starkeep update --cleanup` runs the
 * survey again, and then the cleanup.
 */
import { COMMON_DATA_MIGRATION_ID, cleanupId } from "../dsql-migrations/catalog";
import { readCloudLedger, readMaintenance } from "../dsql-migrations/state";
import { withOldLayoutAccess } from "../old-layout-access";
import {
  abortUploadsInProgress,
  cleanUpOldLayout,
  copyToCommonData,
  countWithoutCopy,
  surveyOldLayout,
  type CopyOptions,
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
 * The cleanup's refusal once the ledger holds it. A new database beside a
 * kept bucket holds it from the start, and the files in that bucket can be
 * the only copy, so the operation refuses whatever `shared/` holds.
 */
export const NO_OLD_LAYOUT =
  "Nothing to clean up: the cloud never held the old layout, or the cleanup already ran.";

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

export interface SurveyInput {
  /** The survey before a cleanup, which also counts what the cleanup deletes without a copy. */
  forCleanUp?: boolean;
}

export interface SurveyResult extends OldLayoutSurvey {
  /** Originals without a copy that no live record names, for a survey before a cleanup. */
  withoutCopy?: number;
}

export const surveyOldLayoutOp: Operation<SurveyInput, SurveyResult> = async (ctx, input) => {
  const cloud = await openCloud(ctx);
  if (!input.forCleanUp) return withFiles(cloud, "survey", surveyOldLayout);
  const options = await cleanUpOptions(ctx, cloud);
  return withFiles(cloud, "survey", async (bucket) => ({
    ...(await surveyOldLayout(bucket)),
    withoutCopy: await countWithoutCopy(bucket, options),
  }));
};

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
  /** Files that arrived after the move or lost their copy, which the cleanup copied first. */
  copied: number;
  /** Deleted originals that had no copy and that no live record names. */
  withoutCopy: number;
}

/**
 * How the cleanup tells a file that a member deleted from one that needs its
 * copy, or a refusal while the move has not finished (CLOUD-SETUP-225) and
 * once the cleanup is recorded.
 */
async function cleanUpOptions(ctx: OperationContext, cloud: OpenCloud): Promise<CopyOptions> {
  const { ledger, flag } = await withInstallerSql(ctx, cloud, async (run) => ({
    ledger: await readCloudLedger(run),
    flag: await readMaintenance(run),
  }));
  const finished = (id: string) => ledger?.find((row) => row.id === id)?.finishedAt;
  if (finished(cleanupId(COMMON_DATA_MIGRATION_ID))) {
    throw new OperationError("REFUSED", NO_OLD_LAYOUT);
  }
  const finishedAt = finished(COMMON_DATA_MIGRATION_ID);
  // The flag stays until the copy after the migration and the cloud's check.
  if (!finishedAt || flag) throw new OperationError("REFUSED", NOTHING_TO_CLEAN_UP);
  return {
    arrivedSince: new Date(new Date(finishedAt).getTime() - CLOCK_MARGIN_MS),
    keysInUse: async (keys) =>
      new Set(await withAdminSql(ctx, cloud, (admin) => admin.commonDataKeysInUse(keys))),
  };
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
  const options = await cleanUpOptions(ctx, cloud);
  const result = await withFiles(cloud, "cleanup", (bucket) =>
    cleanUpOldLayout(bucket, { ...options, onProgress: copyProgress(emit) }),
  );
  await withAdminSql(ctx, cloud, (admin) => admin.recordCleanUp(COMMON_DATA_MIGRATION_ID));
  const without = result.withoutCopy > 0 ? ` ${files(result.withoutCopy)} had no copy.` : "";
  emit({ type: "progress", message: `Deleted ${files(result.deleted)} under shared/.${without}` });
  return result;
};
