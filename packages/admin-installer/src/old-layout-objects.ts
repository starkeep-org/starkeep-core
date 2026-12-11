/**
 * The S3 work of the move to the common data layout (STA-295, plan C5): what
 * the old prefix holds, the copy to `common-data/`, and the deletion of the
 * originals. Every function can run again after a stop and finishes the rest.
 *
 * Copies run inside S3. `CopyObject` keeps an object's tags and SHA-256, but
 * writes `STANDARD` unless the call names a storage class (probed 2026-12-11,
 * `pipeline/sta-295/plan-release-2.md`, section "Probes").
 */
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectTaggingCommand,
  HeadObjectCommand,
  ListBucketIntelligentTieringConfigurationsCommand,
  ListMultipartUploadsCommand,
  ListObjectsV2Command,
  UploadPartCopyCommand,
  type _Object,
  type CompletedPart,
  type S3Client,
  type StorageClass,
} from "@aws-sdk/client-s3";
import { COMMON_DATA_KEY_PREFIX } from "@starkeep/protocol-primitives";
import { multipartPartCount, multipartPartSpan } from "@starkeep/storage-adapter";
import { OLD_COMMON_DATA_KEY_PREFIX } from "./temp-policies";

/** One S3 call, retried while IAM propagates the operation's temporary policy. */
export type S3Call = <T>(label: string, use: (s3: S3Client) => Promise<T>) => Promise<T>;

export interface FilesBucket {
  bucket: string;
  call: S3Call;
}

/** S3 copies an object above this size only in parts. */
const MAX_COPY_OBJECT_BYTES = 5 * 1024 ** 3;

/** Copies, or parts of one large copy, in flight at once. */
const PARALLEL = 16;

/** The storage classes whose objects S3 copies only after a restore. */
const ARCHIVE_CLASSES: readonly string[] = ["GLACIER", "DEEP_ARCHIVE"];

async function* objectsUnder(
  { bucket, call }: FilesBucket,
  prefix: string,
): AsyncGenerator<_Object[]> {
  let token: string | undefined;
  do {
    const page = await call(`s3:ListBucket ${bucket}/${prefix}`, (s3) =>
      s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: token,
          OptionalObjectAttributes: ["RestoreStatus"],
        }),
      ),
    );
    if (page.Contents?.length) yield page.Contents;
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
}

/** Run `work` over `items`, {@link PARALLEL} at a time. The first failure stops the rest. */
async function inParallel<T>(
  items: readonly T[],
  work: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        await work(items[index]!, index);
      } catch (err) {
        failed = true;
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
}

// ── The survey ───────────────────────────────────────────────────────────────

export interface OldLayoutSurvey {
  files: number;
  bytes: number;
  /** The files that need a restore before S3 can copy them. */
  archivedKeys: string[];
}

/** What `shared/` holds. Changes nothing. */
export async function surveyOldLayout(files: FilesBucket): Promise<OldLayoutSurvey> {
  const survey: OldLayoutSurvey = { files: 0, bytes: 0, archivedKeys: [] };
  const tiered: string[] = [];
  for await (const page of objectsUnder(files, OLD_COMMON_DATA_KEY_PREFIX)) {
    for (const object of page) {
      survey.files += 1;
      survey.bytes += object.Size ?? 0;
      const storageClass = object.StorageClass ?? "STANDARD";
      // A restored object keeps its class, beside a copy S3 can read.
      const restored =
        object.RestoreStatus?.IsRestoreInProgress !== true &&
        object.RestoreStatus?.RestoreExpiryDate !== undefined;
      if (ARCHIVE_CLASSES.includes(storageClass) && !restored) {
        survey.archivedKeys.push(object.Key!);
      }
      if (storageClass === "INTELLIGENT_TIERING") tiered.push(object.Key!);
    }
  }
  if (tiered.length > 0 && (await archivesTiers(files))) {
    // The listing names no Intelligent-Tiering tier; only a HeadObject does.
    await inParallel(tiered, async (key) => {
      const head = await files.call(`s3:HeadObject ${key}`, (s3) =>
        s3.send(new HeadObjectCommand({ Bucket: files.bucket, Key: key })),
      );
      if (head.ArchiveStatus) survey.archivedKeys.push(key);
    });
  }
  survey.archivedKeys.sort();
  return survey;
}

/** Whether the bucket moves Intelligent-Tiering objects into an archive tier. */
async function archivesTiers({ bucket, call }: FilesBucket): Promise<boolean> {
  const res = await call(`s3:GetIntelligentTieringConfiguration ${bucket}`, (s3) =>
    s3.send(new ListBucketIntelligentTieringConfigurationsCommand({ Bucket: bucket })),
  );
  return (res.IntelligentTieringConfigurationList ?? []).length > 0;
}

// ── The copy ─────────────────────────────────────────────────────────────────

export interface CopyOutcome {
  /** Files that lacked their copy and got it. */
  copied: number;
  bytes: number;
  /** Every key under `shared/` that the run saw. */
  originals: string[];
  /** The originals that have no copy and got none ({@link CopyOptions.arrivedSince}). */
  withoutCopy: string[];
}

export interface CopyOptions {
  /**
   * The cleanup passes the move's end. An original from before it whose copy
   * is gone belongs to a file that a member deleted since, and a new copy
   * would bring the file back, so the run leaves it out of the copy unless
   * {@link keysInUse} knows its file. A copy of another size is no deletion,
   * so that original is copied again at any age.
   */
  arrivedSince?: Date;
  /** Those of these keys under `common-data/` that a live record names. */
  keysInUse?: (keys: readonly string[]) => Promise<ReadonlySet<string>>;
  onProgress?: (done: number, total: number) => void;
}

export function newKeyFor(oldKey: string): string {
  return COMMON_DATA_KEY_PREFIX + oldKey.slice(OLD_COMMON_DATA_KEY_PREFIX.length);
}

interface Comparison {
  originals: string[];
  missing: _Object[];
  withoutCopy: string[];
}

/** Compare `shared/` with its copies: what to copy, and what stays without one. */
async function compareWithCopies(files: FilesBucket, options: CopyOptions): Promise<Comparison> {
  const sizes = new Map<string, number>();
  for await (const page of objectsUnder(files, COMMON_DATA_KEY_PREFIX)) {
    for (const object of page) sizes.set(object.Key!, object.Size ?? 0);
  }
  const originals: string[] = [];
  const missing: _Object[] = [];
  const copyGone: _Object[] = [];
  const since = options.arrivedSince;
  for await (const page of objectsUnder(files, OLD_COMMON_DATA_KEY_PREFIX)) {
    for (const object of page) {
      originals.push(object.Key!);
      const copied = sizes.get(newKeyFor(object.Key!));
      if (copied === (object.Size ?? 0)) continue;
      const older = since && object.LastModified && object.LastModified < since;
      (copied === undefined && older ? copyGone : missing).push(object);
    }
  }
  const inUse =
    copyGone.length > 0
      ? await options.keysInUse?.(copyGone.map((object) => newKeyFor(object.Key!)))
      : undefined;
  const withoutCopy: string[] = [];
  for (const object of copyGone) {
    if (inUse?.has(newKeyFor(object.Key!))) missing.push(object);
    else withoutCopy.push(object.Key!);
  }
  return { originals, missing, withoutCopy };
}

/** How many originals {@link cleanUpOldLayout} would delete without a copy. Changes nothing. */
export async function countWithoutCopy(files: FilesBucket, options: CopyOptions): Promise<number> {
  return (await compareWithCopies(files, options)).withoutCopy.length;
}

/** Copy every file under `shared/` that lacks a copy of its size under `common-data/`. */
export async function copyToCommonData(
  files: FilesBucket,
  options: CopyOptions = {},
): Promise<CopyOutcome> {
  const { originals, missing, withoutCopy } = await compareWithCopies(files, options);
  const outcome: CopyOutcome = { copied: 0, bytes: 0, originals, withoutCopy };
  await inParallel(missing, async (object) => {
    await copyOne(files, object);
    outcome.copied += 1;
    outcome.bytes += object.Size ?? 0;
    options.onProgress?.(outcome.copied, missing.length);
  });
  return outcome;
}

async function copyOne(files: FilesBucket, object: _Object): Promise<void> {
  const { bucket, call } = files;
  const from = object.Key!;
  const to = newKeyFor(from);
  const size = object.Size ?? 0;
  const listed = object.StorageClass ?? "STANDARD";
  // A restored archive file keeps its class, and a copy in that class would
  // need a restore of its own. The cleanup deletes the readable original, so
  // the copy takes the class the cloud data server writes.
  const storageClass: StorageClass = ARCHIVE_CLASSES.includes(listed)
    ? "INTELLIGENT_TIERING"
    : (listed as StorageClass);
  const source = `${bucket}/${from.split("/").map(encodeURIComponent).join("/")}`;
  if (size <= MAX_COPY_OBJECT_BYTES) {
    await call(`s3:CopyObject ${from}`, (s3) =>
      s3.send(
        new CopyObjectCommand({
          Bucket: bucket,
          Key: to,
          CopySource: source,
          StorageClass: storageClass,
          ChecksumAlgorithm: "SHA256",
        }),
      ),
    );
    return;
  }
  await copyInParts(files, { from, to, size, storageClass, source });
}

/**
 * Copy an object that is too large for `CopyObject`. The parts take the
 * system's one part size, so the copy's composite checksum is the one a device
 * computes from its own file (`multipart.ts` in storage-adapter).
 *
 * A copy that stops leaves an unfinished upload under `common-data/`, which
 * the files bucket's lifecycle rule removes after seven days.
 */
async function copyInParts(
  { bucket, call }: FilesBucket,
  copy: { from: string; to: string; size: number; storageClass: StorageClass; source: string },
): Promise<void> {
  // A part copy carries no headers and no tags, so the new upload names them.
  const head = await call(`s3:HeadObject ${copy.from}`, (s3) =>
    s3.send(new HeadObjectCommand({ Bucket: bucket, Key: copy.from })),
  );
  const { TagSet = [] } = await call(`s3:GetObjectTagging ${copy.from}`, (s3) =>
    s3.send(new GetObjectTaggingCommand({ Bucket: bucket, Key: copy.from })),
  );
  const tagging = new URLSearchParams(TagSet.map((t) => [t.Key!, t.Value!])).toString();
  const { UploadId } = await call(`s3:CreateMultipartUpload ${copy.to}`, (s3) =>
    s3.send(
      new CreateMultipartUploadCommand({
        Bucket: bucket,
        Key: copy.to,
        StorageClass: copy.storageClass,
        ChecksumAlgorithm: "SHA256",
        ...(head.ContentType ? { ContentType: head.ContentType } : {}),
        ...(head.CacheControl ? { CacheControl: head.CacheControl } : {}),
        ...(head.ContentDisposition ? { ContentDisposition: head.ContentDisposition } : {}),
        ...(head.Metadata ? { Metadata: head.Metadata } : {}),
        ...(tagging ? { Tagging: tagging } : {}),
      }),
    ),
  );
  const numbers = Array.from({ length: multipartPartCount(copy.size) }, (_, i) => i + 1);
  const parts: CompletedPart[] = [];
  await inParallel(numbers, async (PartNumber, index) => {
    const { offset, length } = multipartPartSpan(copy.size, PartNumber);
    const res = await call(`s3:UploadPartCopy ${copy.to} part ${PartNumber}`, (s3) =>
      s3.send(
        new UploadPartCopyCommand({
          Bucket: bucket,
          Key: copy.to,
          UploadId,
          PartNumber,
          CopySource: copy.source,
          CopySourceRange: `bytes=${offset}-${offset + length - 1}`,
        }),
      ),
    );
    parts[index] = {
      PartNumber,
      ETag: res.CopyPartResult?.ETag,
      ChecksumSHA256: res.CopyPartResult?.ChecksumSHA256,
    };
  });
  await call(`s3:CompleteMultipartUpload ${copy.to}`, (s3) =>
    s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: copy.to,
        UploadId,
        MultipartUpload: { Parts: parts },
      }),
    ),
  );
}

// ── Uploads in progress, and the originals ───────────────────────────────────

/**
 * Abort every upload in progress under `shared/`, and answer how many there
 * were. A part that was arriving during an abort can survive it, so the
 * listing runs again until S3 reports none.
 */
export async function abortUploadsInProgress({ bucket, call }: FilesBucket): Promise<number> {
  const aborted = new Set<string>();
  const maxPasses = 5;
  for (let pass = 1; pass <= maxPasses; pass++) {
    let found = 0;
    let key: string | undefined;
    let upload: string | undefined;
    do {
      const page = await call(`s3:ListBucketMultipartUploads ${bucket}`, (s3) =>
        s3.send(
          new ListMultipartUploadsCommand({
            Bucket: bucket,
            Prefix: OLD_COMMON_DATA_KEY_PREFIX,
            KeyMarker: key,
            UploadIdMarker: upload,
          }),
        ),
      );
      const uploads = page.Uploads ?? [];
      found += uploads.length;
      await inParallel(uploads, async ({ Key, UploadId }) => {
        try {
          await call(`s3:AbortMultipartUpload ${Key}`, (s3) =>
            s3.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key, UploadId })),
          );
          aborted.add(UploadId!);
        } catch (err) {
          // The upload ended between the listing and the abort.
          if ((err as { name?: string }).name !== "NoSuchUpload") throw err;
        }
      });
      key = page.IsTruncated ? page.NextKeyMarker : undefined;
      upload = page.IsTruncated ? page.NextUploadIdMarker : undefined;
    } while (key);
    if (found === 0) return aborted.size;
  }
  throw new Error(`Uploads under ${OLD_COMMON_DATA_KEY_PREFIX} go on after ${maxPasses} aborts.`);
}

async function deleteKeys({ bucket, call }: FilesBucket, keys: readonly string[]): Promise<void> {
  const perCall = 1000;
  for (let i = 0; i < keys.length; i += perCall) {
    const Objects = keys.slice(i, i + perCall).map((Key) => ({ Key }));
    const res = await call(`s3:DeleteObject ${bucket}/${OLD_COMMON_DATA_KEY_PREFIX}`, (s3) =>
      s3.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects, Quiet: true } })),
    );
    // S3 reports a refused deletion in the answer's body, not as an error.
    const refused = res.Errors?.[0];
    if (refused) throw new Error(`S3 did not delete ${refused.Key}: ${refused.Code}`);
  }
}

export interface CleanUpOutcome {
  deleted: number;
  /** Files that arrived after the move or lost their copy, which got one first. */
  copied: number;
  /** Deleted originals that had no copy and that no live record names. */
  withoutCopy: number;
}

/**
 * Delete everything under `shared/`, after a copy of what arrived since the
 * move and of what a live record names. Each pass deletes only the files its own listing saw, so a file that
 * arrives meanwhile gets its copy in the next pass.
 */
export async function cleanUpOldLayout(
  files: FilesBucket,
  options: CopyOptions = {},
): Promise<CleanUpOutcome> {
  const outcome: CleanUpOutcome = { deleted: 0, copied: 0, withoutCopy: 0 };
  for (;;) {
    const { copied, originals, withoutCopy } = await copyToCommonData(files, options);
    if (originals.length === 0) return outcome;
    await deleteKeys(files, originals);
    outcome.copied += copied;
    outcome.deleted += originals.length;
    outcome.withoutCopy += withoutCopy.length;
  }
}
