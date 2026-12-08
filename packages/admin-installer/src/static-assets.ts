/**
 * A web app's served build output: the files CloudFront answers from the app
 * assets bucket rather than from the app's Lambda.
 *
 * Every request that reaches a Lambda counts against the account's small
 * concurrency pool and must fit in a 6 MB response. A browser app loads tens
 * of build files per page, and a Flutter or WebAssembly build ships files
 * larger than that limit. So the platform serves two reserved prefixes,
 * `/apps/<appId>/_immutable/*` and `/apps/<appId>/_static/*`, from S3. The
 * installer copies `<bundleAssetsDir>/_immutable/` and `<bundleAssetsDir>/_static/` out
 * of `dist.zip` into `apps/<appId>/` in the bucket. CloudFront's request path
 * is the object key, so no rewrite sits between them.
 *
 * A public site's files live in the same bucket under `sites/<appId>/`, which
 * CloudFront serves at that path. They sit outside `apps/` on purpose. A `*` in
 * a CloudFront path pattern matches slashes, so `/apps/*\/_static/*` reaches any
 * file under `apps/` in a folder of that name, and the behavior adds no sandbox
 * header.
 *
 * The objects carry the headers the local responder sends for the same file
 * (`createStaticResponder` in `@starkeep/app-client`), so a file behaves the
 * same on both surfaces.
 */

import {
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { unzipSync } from "fflate";
import {
  publicPathCovers,
  publicSitePath,
  SERVED_ASSET_PREFIXES,
  type AppManifest,
} from "@starkeep/admin-manifest";
import {
  contentTypeFor,
  IMMUTABLE_CACHE_CONTROL,
  REVALIDATE_CACHE_CONTROL,
} from "@starkeep/app-client/web";
import { SITE_SANDBOX_METADATA, SITE_SANDBOX_OFF } from "./builtin-programs/site-headers-function";
import type { AwsCredentials } from "./session";
import {
  isAccessDeniedError,
  retryingSession,
  retryOnAccessDenied,
  type RetryOpts,
} from "./retry-on-access-denied";

/**
 * The largest file the installer lets a Lambda serve. Lambda caps a response
 * at 6 MB and the web adapter base64-encodes a binary body, which leaves about
 * 4.5 MB. The check keeps a margin below that.
 */
export const MAX_LAMBDA_SERVED_FILE_BYTES = 4 * 1024 * 1024;

/** The deployment record's key under `apps/<appId>/`. CloudFront cannot read it. */
const DEPLOYMENTS_RECORD = ".deployments.json";

/** The app assets bucket the bootstrap stack creates. */
export function appAssetsBucketName(
  stackPrefix: string,
  accountId: string,
  region: string,
): string {
  return `${stackPrefix}-app-assets-${accountId}-${region}`;
}

/** Where an app's build files live in the bucket, and at the same path in CloudFront. */
function buildFilesPrefix(appId: string): string {
  return `apps/${appId}/`;
}

/** Where an app's public site lives in the bucket: the site's own address, without the slash. */
function sitePrefix(appId: string): string {
  return publicSitePath(appId).slice(1);
}

export interface StaticAsset {
  /** The object's key, for example `apps/dice/_immutable/app.3f2a.js`. */
  key: string;
  body: Uint8Array;
  contentType: string;
  cacheControl: string;
  /** A file of a public site whose manifest turns the sandbox off. */
  unsandboxed?: true;
}

/** A bundle the installer refuses before any install step runs. */
export class StaticAssetsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaticAssetsError";
  }
}

/**
 * Read the served files out of `dist.zip`, and refuse a bundle whose Lambda
 * would have to serve a file too large for a Lambda response.
 *
 * Only handlers that declare `bundleAssetsDir` contribute. The manifest schema
 * already refuses a handler whose `staticAssetPaths` reach a served prefix
 * without one. With compute off no handler contributes: its files would answer
 * on the members' origin, and the app has no Lambda whose pages could need
 * them.
 *
 * A public site contributes every file in its folder, and must hold an
 * `index.html`.
 */
export function collectStaticAssets(manifest: AppManifest, zip: Uint8Array): StaticAsset[] {
  const { compute } = manifest.infraRequirements;
  const handlers = (compute.enabled ? compute.handlers : []).filter(
    (h): h is typeof h & { bundleAssetsDir: string } => h.bundleAssetsDir !== undefined,
  );
  const site = manifest.infraRequirements.publicSite;
  if (handlers.length === 0 && !site) return [];
  const siteDir = site ? `${site.bundleDir}/` : null;
  const siteFiles: string[] = [];
  const siteMark = site?.sandbox === false ? ({ unsandboxed: true } as const) : {};

  const oversize: string[] = [];
  const seenDirs = new Set<string>();
  const files = unzipSync(zip, {
    // Decide from the central directory, before decompressing: a file S3
    // serves is read, a file the Lambda serves is only measured, and anything
    // else is skipped.
    //
    // Only a path `staticAssetPaths` declares is served. CloudFront answers
    // the two prefixes for anyone, signed in or not, so an undeclared file
    // copied into the bucket would be an anonymous path the manifest never
    // named. A declared path is already one, because `publicPaths` must cover
    // every `staticAssetPaths` entry.
    filter: (file) => {
      if (file.name.endsWith("/")) return false;
      // Every file in a public site's folder is public by declaration: the
      // manifest names the folder, and the consent dialog names the site.
      if (siteDir && file.name.startsWith(siteDir)) {
        siteFiles.push(file.name.slice(siteDir.length));
        return true;
      }
      for (const handler of handlers) {
        const dir = `${handler.bundleAssetsDir}/`;
        if (!file.name.startsWith(dir)) continue;
        seenDirs.add(handler.bundleAssetsDir);
        const rel = file.name.slice(dir.length);
        const declared = handler.staticAssetPaths.some((p) => publicPathCovers(p, `/${rel}`));
        if (!declared) continue;
        const top = rel.split("/")[0] as (typeof SERVED_ASSET_PREFIXES)[number];
        if (SERVED_ASSET_PREFIXES.includes(top)) return true;
        if (file.originalSize > MAX_LAMBDA_SERVED_FILE_BYTES) {
          oversize.push(`${file.name} (${(file.originalSize / 1024 / 1024).toFixed(1)} MB)`);
        }
      }
      return false;
    },
  });

  for (const handler of handlers) {
    if (!seenDirs.has(handler.bundleAssetsDir)) {
      throw new StaticAssetsError(
        `Handler "${handler.name}" declares bundleAssetsDir "${handler.bundleAssetsDir}", but dist.zip ` +
          `has no files under ${handler.bundleAssetsDir}/. Check the bundle script's zip command.`,
      );
    }
  }
  if (site) {
    if (siteFiles.length === 0) {
      throw new StaticAssetsError(
        `The manifest declares a public site in "${site.bundleDir}", but dist.zip has no files ` +
          `under ${site.bundleDir}/. Check the bundle script's zip command.`,
      );
    }
    if (!siteFiles.includes("index.html")) {
      throw new StaticAssetsError(
        `The public site in "${site.bundleDir}" has no index.html, so its address would answer ` +
          `404. Put the site's home page at ${site.bundleDir}/index.html.`,
      );
    }
  }
  if (oversize.length > 0) {
    throw new StaticAssetsError(
      `The app's Lambda would serve files larger than a Lambda response can carry: ` +
        `${oversize.join(", ")}. Move each one under _static/, or under _immutable/ with a ` +
        `content hash in its name. CloudFront serves those prefixes from S3, with no size ` +
        `limit and no Lambda invocation.`,
    );
  }

  const assets = new Map<string, StaticAsset>();
  for (const [name, body] of Object.entries(files)) {
    const inSite = siteDir !== null && name.startsWith(siteDir);
    const path = inSite
      ? name.slice(siteDir.length)
      : name.slice(
          handlers.find((h) => name.startsWith(`${h.bundleAssetsDir}/`))!.bundleAssetsDir.length +
            1,
        );
    // A zip entry name is author-controlled. CloudFront normalizes `..` and
    // empty segments out of a request path, so such a key could never be
    // served, and refusing it keeps every key a plain path under the prefix.
    if (path.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw new StaticAssetsError(`dist.zip entry "${name}" is not a plain relative path.`);
    }
    const key = (inSite ? sitePrefix : buildFilesPrefix)(manifest.id) + path;
    if (assets.has(key)) {
      throw new StaticAssetsError(
        `Two handlers' bundleAssetsDir both hold ${path}. Each served file must come from one handler.`,
      );
    }
    assets.set(key, {
      key,
      body,
      contentType: inSite ? siteContentType(path, body) : contentTypeFor(path),
      cacheControl:
        !inSite && path.startsWith("_immutable/")
          ? IMMUTABLE_CACHE_CONTROL
          : REVALIDATE_CACHE_CONTROL,
      ...(inSite ? siteMark : {}),
    });
  }
  // A folder named without its trailing slash. The `/sites/*` function cannot
  // see which names are folders, so the installer, which can, puts a small
  // page at the folder's bare name that moves the browser to the slashed
  // spelling. A zip's entry names are free text, so it can hold a file and a
  // folder of one name; the file wins, because the author put it there.
  if (site) {
    for (const file of siteFiles) {
      if (!file.endsWith("/index.html")) continue;
      const folder = file.slice(0, -"/index.html".length);
      const key = sitePrefix(manifest.id) + folder;
      if (assets.has(key)) continue;
      assets.set(key, {
        key,
        body: new TextEncoder().encode(folderRedirectPage(folder.split("/").pop()!)),
        contentType: "text/html; charset=utf-8",
        cacheControl: REVALIDATE_CACHE_CONTROL,
        ...siteMark,
      });
    }
  }
  return [...assets.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * The page a public site serves at a folder's bare name, such as `about`. It
 * moves the browser to `about/`, keeping the query and the fragment, so the
 * folder's relative links resolve inside it. The meta refresh covers a
 * browser with script turned off.
 */
export function folderRedirectPage(folderName: string): string {
  const target = encodeURIComponent(folderName) + "/";
  return (
    `<!doctype html><html><head><meta charset="utf-8">` +
    `<link rel="canonical" href="${target}">` +
    `<script>location.replace(${JSON.stringify(target)} + location.search + location.hash)</script>` +
    `<noscript><meta http-equiv="refresh" content="0; url=${target}"></noscript>` +
    `<title>Moved</title></head><body><a href="${target}">${target}</a></body></html>`
  );
}

/**
 * The content type of a public site's file. A name with no extension, such as
 * `LICENSE` or Flutter's `assets/NOTICES`, says nothing about its type, and a
 * browser downloads bytes rather than showing them. So such a file's contents
 * decide: UTF-8 text without control bytes serves as text, and anything else
 * stays bytes. A `text/plain` file runs no script.
 */
function siteContentType(path: string, body: Uint8Array): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name.lastIndexOf(".") > 0 || !isText(body)) return contentTypeFor(name);
  return "text/plain; charset=utf-8";
}

function isText(body: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return false;
  }
  // Tab, line feed, form feed and carriage return are the text ones.
  return !/[\u0000-\u0008\u000b\u000e-\u001f]/.test(text);
}

/** Build files alone, named under `apps/<appId>/`. A site keeps no earlier version. */
interface DeploymentsRecord {
  current: string[];
  previous: string[];
  /**
   * `assetSetHash` of the `current` deployment. Absent from a record written
   * before the field existed, which then never reads as a rerun.
   */
  currentHash?: string;
}

function makeS3Client(creds: AwsCredentials, region: string): S3Client {
  return new S3Client({
    region,
    credentials: {
      accessKeyId: creds.accessKeyId,
      secretAccessKey: creds.secretAccessKey,
      sessionToken: creds.sessionToken,
    },
  });
}

/** The bucket the bootstrap stack should have created is not there. */
export class MissingAppAssetsBucketError extends Error {
  constructor(bucket: string) {
    super(
      `The app assets bucket ${bucket} does not exist. Download the bootstrap template ` +
        `from admin-web and update the bootstrap stack in the CloudFormation console, then ` +
        `install again.`,
    );
    this.name = "MissingAppAssetsBucketError";
  }
}

/** The bootstrap stack's boundary predates public sites and denies the upload. */
export class PublicSitesNotAllowedError extends Error {
  constructor(appId: string, options?: ErrorOptions) {
    super(
      `The bootstrap stack does not let the installer publish ${appId}'s public site. Download ` +
        `the bootstrap template from admin-web and update the bootstrap stack in the ` +
        `CloudFormation console, then reinstall the cloud data server, then install this app again.`,
      options,
    );
    this.name = "PublicSitesNotAllowedError";
  }
}

/**
 * Name the bootstrap update when the bucket does not exist. The bucket comes
 * from the bootstrap stack, and a deployment created before it existed has to
 * update that stack by hand.
 */
function explainMissingBucket(bucket: string, err: unknown): never {
  if ((err as { name?: string })?.name === "NoSuchBucket") {
    throw new MissingAppAssetsBucketError(bucket);
  }
  throw err;
}

const S3_RETRY: RetryOpts = { maxAttempts: 30, maxDelayMs: 10_000 };

/** Each S3 action on a fresh temp policy propagates on its own; see retryOnAccessDenied. */
function s3Call<T>(label: string, bucket: string, fn: () => Promise<T>): Promise<T> {
  return retryOnAccessDenied(label, fn, S3_RETRY).catch((err) => explainMissingBucket(bucket, err));
}

/** Runs one S3 call under a retry, on whichever client the retry hands it. */
type S3Send = <T>(label: string, call: (s3: S3Client) => Promise<T>) => Promise<T>;

/** Every call on one client, retried on that client. */
function oneSession(s3: S3Client, bucket: string): S3Send {
  return (label, call) => s3Call(label, bucket, () => call(s3));
}

/**
 * Every call on a client of the current install-infra session, and a new
 * session after each refusal (`retryingSession`). The deletions run seconds
 * after the caller attached the temp policy, and an install-infra session that
 * met a denial then can keep meeting stale ones (STA-297, STA-312).
 */
function newSessionPerRefusal(
  openInfraCreds: () => Promise<AwsCredentials>,
  region: string,
  bucket: string,
): S3Send {
  const run = retryingSession(async () => makeS3Client(await openInfraCreds(), region));
  return (label, call) =>
    run(label, call, S3_RETRY).catch((err) => explainMissingBucket(bucket, err));
}

/**
 * Read the deployment record, which the caller has already seen in a listing.
 *
 * Never called for a key the listing did not show. S3 answers a missing key
 * with 404 only to a caller that may list the bucket, and install-infra may
 * list only under the app's own prefixes. A `GetObject` carries no `s3:prefix`, so
 * that grant may not count, and S3 would then answer 403. The retry would
 * read that 403 as IAM propagation and spend its whole budget on it.
 */
async function readRecord(s3: S3Client, bucket: string, key: string): Promise<DeploymentsRecord> {
  const res = await s3Call(`s3:GetObject ${bucket}/${key}`, bucket, () =>
    s3.send(new GetObjectCommand({ Bucket: bucket, Key: key })),
  );
  const parsed = JSON.parse((await res.Body?.transformToString()) ?? "{}") as
    | Partial<DeploymentsRecord>
    | undefined;
  return {
    current: Array.isArray(parsed?.current) ? parsed.current : [],
    previous: Array.isArray(parsed?.previous) ? parsed.previous : [],
    ...(typeof parsed?.currentHash === "string" ? { currentHash: parsed.currentHash } : {}),
  };
}

async function listKeys(send: S3Send, bucket: string, prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let continuationToken: string | undefined;
  do {
    const page = await send(`s3:ListBucket ${bucket}/${prefix}`, (s3) =>
      s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      ),
    );
    for (const obj of page.Contents ?? []) if (obj.Key) keys.push(obj.Key);
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
  return keys;
}

/**
 * Delete keys in batches of S3's 1,000-key cap. `DeleteObjects` reports a
 * refused key in its result rather than throwing, so the result is checked.
 * The check runs inside the retry: the error names S3's code, so a key refused
 * while `s3:DeleteObject` propagates counts as AccessDenied, and the retry
 * replays the batch (STA-312).
 */
async function deleteKeys(send: S3Send, bucket: string, keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 1000) {
    const batch = keys.slice(i, i + 1000);
    await send(`s3:DeleteObject ${bucket}`, async (s3) => {
      const res = await s3.send(
        new DeleteObjectsCommand({
          Bucket: bucket,
          Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: true },
        }),
      );
      const failed = res.Errors ?? [];
      if (failed.length > 0) {
        const first = failed[0]!;
        throw new Error(
          `Could not delete ${failed.length} object(s) from ${bucket}, starting with ` +
            `${first.Key}: ${first.Code} ${first.Message ?? ""}`.trim(),
        );
      }
    });
  }
}

/**
 * A hash of every served file's key and bytes. Two uploads match only when
 * they ship the same files with the same contents, which is what makes the
 * second one a rerun. File names alone cannot say this: a `/_static/` file
 * keeps its name when its bytes change.
 */
export function assetSetHash(assets: StaticAsset[]): string {
  const hash = createHash("sha256");
  for (const asset of [...assets].sort((a, b) => a.key.localeCompare(b.key))) {
    hash.update(asset.key).update("\0");
    hash.update(createHash("sha256").update(asset.body).digest()).update("\0");
  }
  return hash.digest("base64url");
}

/**
 * Store a file of a site that turns the sandbox off, marked for the
 * `/sites/*` response function (`site-headers-function.ts`).
 *
 * The upload is multipart, with one part, for the ETag alone. S3 gives a
 * multipart object an ETag ending in `-1`, so the same bytes hold a different
 * ETag with the sandbox off than with it on. An edge or browser that holds a
 * copy from before the manifest changed then fetches the file again, headers
 * included, where one ETag would answer 304 and keep the old headers.
 *
 * The upload declares its checksum algorithm, because the SDK sends a CRC32
 * with each part and S3 wants the two to match. Completing it then names each
 * part's checksum. The bucket's lifecycle rule removes the part of an upload
 * that fails in between.
 */
async function putUnsandboxed(s3: S3Client, bucket: string, asset: StaticAsset): Promise<void> {
  const { key } = asset;
  const label = `s3:PutObject ${bucket}/${key}`;
  const { UploadId } = await s3Call(label, bucket, () =>
    s3.send(
      new CreateMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        ContentType: asset.contentType,
        CacheControl: asset.cacheControl,
        Metadata: { [SITE_SANDBOX_METADATA]: SITE_SANDBOX_OFF },
        ChecksumAlgorithm: "CRC32",
      }),
    ),
  );
  const { ETag, ChecksumCRC32 } = await s3Call(label, bucket, () =>
    s3.send(
      new UploadPartCommand({
        Bucket: bucket,
        Key: key,
        UploadId,
        PartNumber: 1,
        Body: asset.body,
        ChecksumAlgorithm: "CRC32",
      }),
    ),
  );
  await s3Call(label, bucket, () =>
    s3.send(
      new CompleteMultipartUploadCommand({
        Bucket: bucket,
        Key: key,
        UploadId,
        MultipartUpload: { Parts: [{ PartNumber: 1, ETag, ChecksumCRC32 }] },
      }),
    ),
  );
}

/**
 * Put the app's served files in the bucket, then delete the build files that
 * neither this deployment nor the one before it named, and the site files that
 * this one does not name.
 *
 * Runs before the compute stack changes, so a new shell never names a file
 * that is not there yet. The previous deployment's files stay one more round,
 * so a tab opened before the update can still load the code it asks for.
 *
 * Idempotent. A rerun of the same files after a failure keeps the record's
 * previous deployment, because the Lambda may still serve that deployment's
 * shell. A rerun means the same keys with the same bytes (`assetSetHash`).
 */
export async function uploadStaticAssets(
  appId: string,
  bucket: string,
  assets: StaticAsset[],
  region: string,
  infraCreds: AwsCredentials,
): Promise<void> {
  const s3 = makeS3Client(infraCreds, region);
  const send = oneSession(s3, bucket);
  const prefix = buildFilesPrefix(appId);
  const recordKey = `${prefix}${DEPLOYMENTS_RECORD}`;
  // List first: the prune needs the listing anyway, and it says whether the
  // record exists, so the record is never read blind (see readRecord).
  const existing = [
    ...(await listKeys(send, bucket, prefix)),
    ...(await listKeys(send, bucket, sitePrefix(appId))),
  ];
  const record = existing.includes(recordKey)
    ? await readRecord(s3, bucket, recordKey)
    : { current: [], previous: [] };

  const queue = [...assets];
  const worker = async (): Promise<void> => {
    for (let asset = queue.shift(); asset; asset = queue.shift()) {
      const { key, body, contentType, cacheControl } = asset;
      try {
        if (asset.unsandboxed) {
          await putUnsandboxed(s3, bucket, asset);
          continue;
        }
        await s3Call(`s3:PutObject ${bucket}/${key}`, bucket, () =>
          s3.send(
            new PutObjectCommand({
              Bucket: bucket,
              Key: key,
              Body: body,
              ContentType: contentType,
              CacheControl: cacheControl,
            }),
          ),
        );
      } catch (err) {
        if (key.startsWith(sitePrefix(appId)) && isAccessDeniedError(err)) {
          throw new PublicSitesNotAllowedError(appId, { cause: err });
        }
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));

  const buildFiles = assets.filter((a) => a.key.startsWith(prefix));
  const current = buildFiles.map((a) => a.key.slice(prefix.length));
  const currentHash = assetSetHash(buildFiles);
  const next: DeploymentsRecord =
    record.currentHash === currentHash
      ? { current, previous: record.previous, currentHash }
      : { current, previous: record.current, currentHash };
  await s3Call(`s3:PutObject ${bucket}/${recordKey}`, bucket, () =>
    s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: recordKey,
        Body: JSON.stringify(next),
        ContentType: "application/json",
      }),
    ),
  );

  // A tab opened before the update may still ask for the last deployment's
  // build files, so those stay one more round. A site's pages do not: a page
  // the author removed must stop loading as soon as the new version is up.
  const keep = new Set([
    ...assets.map((a) => a.key),
    ...next.previous.map((k) => `${prefix}${k}`),
    recordKey,
  ]);
  // The listing predates this upload, which is safe: every key just put is in
  // `keep`, so only an older key can be stale.
  const stale = existing.filter((k) => !keep.has(k));
  await deleteKeys(send, bucket, stale);
}

/**
 * Delete the app's build files and its public site. A missing bucket holds
 * nothing. `openInfraCreds` assumes install-infra, and each refusal takes a
 * new session (see `newSessionPerRefusal`).
 */
export async function deleteStaticAssets(
  appId: string,
  bucket: string,
  region: string,
  openInfraCreds: () => Promise<AwsCredentials>,
): Promise<void> {
  const send = newSessionPerRefusal(openInfraCreds, region, bucket);
  await deletePrefix(send, buildFilesPrefix(appId), bucket);
  await deletePrefix(send, sitePrefix(appId), bucket);
}

/** Delete the app's build files, and leave its public site. A missing bucket holds nothing. */
export function deleteBuildFiles(
  appId: string,
  bucket: string,
  region: string,
  openInfraCreds: () => Promise<AwsCredentials>,
): Promise<void> {
  const send = newSessionPerRefusal(openInfraCreds, region, bucket);
  return deletePrefix(send, buildFilesPrefix(appId), bucket);
}

/** Delete the app's public site, and leave its build files. A missing bucket holds nothing. */
export function deletePublicSiteFiles(
  appId: string,
  bucket: string,
  region: string,
  openInfraCreds: () => Promise<AwsCredentials>,
): Promise<void> {
  const send = newSessionPerRefusal(openInfraCreds, region, bucket);
  return deletePrefix(send, sitePrefix(appId), bucket);
}

async function deletePrefix(send: S3Send, prefix: string, bucket: string): Promise<void> {
  let keys: string[];
  try {
    keys = await listKeys(send, bucket, prefix);
  } catch (err) {
    if (err instanceof MissingAppAssetsBucketError) return;
    throw err;
  }
  await deleteKeys(send, bucket, keys);
}
