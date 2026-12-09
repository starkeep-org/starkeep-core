/**
 * The served build output: what the installer reads out of dist.zip, what it
 * refuses before any step runs, and how it keeps and prunes files in the app
 * assets bucket across deployments. S3 is an in-memory map.
 */
import { describe, it, expect, beforeEach, vi } from "vitest";
import { zipSync, strToU8 } from "fflate";
import { validateManifest, type AppManifest } from "@starkeep/admin-manifest";

interface StoredObject {
  body: string;
  contentType?: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
  /** How the object arrived. S3 ends a multipart object's ETag in `-<parts>`. */
  put?: "single" | "multipart";
  /** The algorithm a multipart upload declared. */
  checksumAlgorithm?: string;
}
const objects = new Map<string, StoredObject>();
const uploads = new Map<string, StoredObject>();
const calls: string[] = [];
let missingBucket = false;
let refuseDeletes = false;
let denySites = false;
/** S3 refuses every call signed with one of these access keys, as for a stale session. */
const refusedKeys = new Set<string>();
/**
 * S3 reports each key of a batch delete as refused under these access keys, as
 * for a session that may list before its `s3:DeleteObject` grant propagates.
 */
const deleteRefusedKeys = new Set<string>();
/** S3 reports each key of this many next batch deletes as refused, whatever the session. */
let deleteRefusals = 0;

function s3Error(name: string): Error {
  const err = new Error(name);
  err.name = name;
  return err;
}

vi.mock("@aws-sdk/client-s3", () => {
  class Command {
    constructor(public input: Record<string, unknown>) {}
  }
  class GetObjectCommand extends Command {}
  class PutObjectCommand extends Command {}
  class ListObjectsV2Command extends Command {}
  class DeleteObjectsCommand extends Command {}
  class CreateMultipartUploadCommand extends Command {}
  class UploadPartCommand extends Command {}
  class CompleteMultipartUploadCommand extends Command {}
  return {
    CreateMultipartUploadCommand,
    UploadPartCommand,
    CompleteMultipartUploadCommand,
    GetObjectCommand,
    PutObjectCommand,
    ListObjectsV2Command,
    DeleteObjectsCommand,
    S3Client: class {
      constructor(private readonly config?: { credentials?: { accessKeyId?: string } }) {}
      async send(cmd: Command) {
        const input = cmd.input as Record<string, any>;
        calls.push(cmd.constructor.name);
        if (missingBucket) throw s3Error("NoSuchBucket");
        if (refusedKeys.has(this.config?.credentials?.accessKeyId ?? "")) {
          throw s3Error("AccessDenied");
        }
        if (denySites && String(input.Key).startsWith("sites/")) throw s3Error("AccessDenied");
        if (cmd instanceof GetObjectCommand) {
          const obj = objects.get(input.Key);
          // What S3 may answer under install-infra's prefix-conditioned
          // ListBucket grant: 403, not NoSuchKey. The code must never rely on
          // a 404 for a missing key, so the fake does not offer one.
          if (!obj) throw s3Error("AccessDenied");
          return { Body: { transformToString: async () => obj.body } };
        }
        if (cmd instanceof PutObjectCommand) {
          const body = input.Body;
          objects.set(input.Key, {
            body: typeof body === "string" ? body : new TextDecoder().decode(body),
            contentType: input.ContentType,
            cacheControl: input.CacheControl,
            metadata: input.Metadata,
            put: "single",
          });
          return {};
        }
        if (cmd instanceof CreateMultipartUploadCommand) {
          const UploadId = `upload-${input.Key}`;
          uploads.set(UploadId, {
            body: "",
            contentType: input.ContentType,
            cacheControl: input.CacheControl,
            metadata: input.Metadata,
            checksumAlgorithm: input.ChecksumAlgorithm,
          });
          return { UploadId };
        }
        if (cmd instanceof UploadPartCommand) {
          const upload = uploads.get(input.UploadId)!;
          // S3 wants a part's algorithm to match the one the upload declared.
          // The SDK adds a CRC32 to a part that names no algorithm.
          expect(input.ChecksumAlgorithm ?? "CRC32").toBe(upload.checksumAlgorithm);
          upload.body += new TextDecoder().decode(input.Body);
          return { ETag: `part-${input.PartNumber}`, ChecksumCRC32: `crc-${input.PartNumber}` };
        }
        if (cmd instanceof CompleteMultipartUploadCommand) {
          // An upload that declared an algorithm completes only with each
          // part's checksum.
          expect(input.MultipartUpload.Parts).toEqual([
            { PartNumber: 1, ETag: "part-1", ChecksumCRC32: "crc-1" },
          ]);
          objects.set(input.Key, { ...uploads.get(input.UploadId)!, put: "multipart" });
          uploads.delete(input.UploadId);
          return {};
        }
        if (cmd instanceof ListObjectsV2Command) {
          return {
            Contents: [...objects.keys()]
              .filter((k) => k.startsWith(input.Prefix))
              .map((Key) => ({ Key })),
            IsTruncated: false,
          };
        }
        if (cmd instanceof DeleteObjectsCommand) {
          const keys = (input.Delete.Objects as { Key: string }[]).map((o) => o.Key);
          if (deleteRefusals > 0) {
            deleteRefusals -= 1;
            return { Errors: keys.map((Key) => ({ Key, Code: "AccessDenied", Message: "no" })) };
          }
          if (refuseDeletes || deleteRefusedKeys.has(this.config?.credentials?.accessKeyId ?? "")) {
            return { Errors: keys.map((Key) => ({ Key, Code: "AccessDenied", Message: "no" })) };
          }
          for (const key of keys) objects.delete(key);
          return {};
        }
        throw new Error(`unexpected command ${cmd.constructor.name}`);
      }
    },
  };
});

import {
  collectStaticAssets,
  deleteBuildFiles,
  deletePublicSiteFiles,
  deleteStaticAssets,
  folderRedirectPage,
  MAX_LAMBDA_SERVED_FILE_BYTES,
  MissingAppAssetsBucketError,
  PublicSitesNotAllowedError,
  StaticAssetsError,
  uploadStaticAssets,
} from "../src/static-assets";

const creds = {
  accessKeyId: "AK",
  secretAccessKey: "SK",
  sessionToken: "ST",
  expiration: new Date(0),
};
/** Opens install-infra sessions for the deletions, which assume the role per attempt. */
const openCreds = async () => creds;
const BUCKET = "starkeep-app-assets-111122223333-us-east-1";

function manifest(handler: Record<string, unknown> = {}): AppManifest {
  const result = validateManifest({
    id: "dice",
    name: "Dice",
    version: "0.1.0",
    description: "A test app.",
    tier: "community",
    targets: ["cloud"],
    infraRequirements: {
      compute: {
        enabled: true,
        handlers: [
          {
            name: "static",
            handler: "index.handler",
            routes: ["GET /", "ANY /{proxy+}"],
            auth: "session",
            publicPaths: ["/", "/_immutable/*", "/_static/*", "/big.bin", "/sign-in"],
            staticAssetPaths: ["/_immutable/*", "/_static/*", "/big.bin"],
            bundleAssetsDir: "assets",
            ...handler,
          },
        ],
      },
    },
  });
  if (!result.manifest) throw new Error(result.errors.join("\n"));
  return result.manifest;
}

function zip(files: Record<string, string | Uint8Array>): Uint8Array {
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, body]) => [
        name,
        typeof body === "string" ? strToU8(body) : body,
      ]),
    ),
  );
}

beforeEach(() => {
  objects.clear();
  calls.length = 0;
  missingBucket = false;
  refuseDeletes = false;
  denySites = false;
  refusedKeys.clear();
  deleteRefusedKeys.clear();
  deleteRefusals = 0;
  vi.stubGlobal("setTimeout", (fn: () => void) => {
    fn();
    return 0 as unknown as NodeJS.Timeout;
  });
});

describe("collectStaticAssets", () => {
  it("reads only the two served prefixes, with the local responder's headers", () => {
    const assets = collectStaticAssets(
      manifest(),
      zip({
        "index.mjs": "export const handler = 1",
        "assets/index.html": "<html>",
        "assets/_immutable/app.3f2a.js": "js",
        "assets/_static/canvaskit.wasm": "wasm",
        "assets/_static/fonts/a.woff2": "font",
      }),
    );
    expect(assets.map((a) => [a.key, a.contentType, a.cacheControl])).toEqual([
      [
        "apps/dice/_immutable/app.3f2a.js",
        "application/javascript; charset=utf-8",
        "public, max-age=31536000, immutable",
      ],
      [
        "apps/dice/_static/canvaskit.wasm",
        "application/wasm",
        "public, max-age=0, must-revalidate",
      ],
      ["apps/dice/_static/fonts/a.woff2", "font/woff2", "public, max-age=0, must-revalidate"],
    ]);
  });

  it("copies no file that staticAssetPaths does not declare", () => {
    // CloudFront serves the bucket to anyone, so an undeclared file would be
    // an anonymous path the manifest never named.
    const m = manifest({
      publicPaths: ["/", "/_immutable/*", "/_static/fonts/*", "/sign-in"],
      staticAssetPaths: ["/_immutable/*", "/_static/fonts/*"],
    });
    const assets = collectStaticAssets(
      m,
      zip({
        "assets/_immutable/app.js": "js",
        "assets/_static/fonts/a.woff2": "font",
        "assets/_static/private.json": "{}",
      }),
    );
    expect(assets.map((a) => a.key)).toEqual([
      "apps/dice/_immutable/app.js",
      "apps/dice/_static/fonts/a.woff2",
    ]);
  });

  it("returns nothing for an app with no bundleAssetsDir", () => {
    const m = manifest({
      publicPaths: ["/", "/_immutable/*", "/_static/*", "/sign-in"],
      staticAssetPaths: [],
      bundleAssetsDir: undefined,
    });
    expect(collectStaticAssets(m, zip({ "index.mjs": "x" }))).toEqual([]);
  });

  it("refuses a bundleAssetsDir the zip does not contain", () => {
    expect(() => collectStaticAssets(manifest(), zip({ "index.mjs": "x" }))).toThrow(
      /has no files under assets\//,
    );
  });

  it("refuses a file the Lambda would have to serve past the response limit", () => {
    const big = new Uint8Array(MAX_LAMBDA_SERVED_FILE_BYTES + 1);
    expect(() =>
      collectStaticAssets(manifest(), zip({ "assets/big.bin": big, "assets/_static/a.js": "a" })),
    ).toThrow(StaticAssetsError);
    expect(() =>
      collectStaticAssets(manifest(), zip({ "assets/big.bin": big, "assets/_static/a.js": "a" })),
    ).toThrow(/assets\/big\.bin \(4\.0 MB\).*under _static\//);
  });

  it("refuses a zip entry that is not a plain relative path", () => {
    // Each would be a key CloudFront could never serve, under a public prefix.
    for (const name of [
      "assets/_static/../x.js",
      "assets/_static//a.js",
      "assets/_static/./a.js",
    ]) {
      expect(() => collectStaticAssets(manifest(), zip({ [name]: "x" })), name).toThrow(
        /is not a plain relative path/,
      );
    }
  });

  it("refuses two handlers whose bundleAssetsDir hold the same served file", () => {
    const result = validateManifest({
      id: "dice",
      name: "Dice",
      version: "0.1.0",
      description: "A test app.",
      tier: "community",
      targets: ["cloud"],
      infraRequirements: {
        compute: {
          enabled: true,
          handlers: [
            {
              name: "static",
              handler: "index.handler",
              routes: ["GET /", "ANY /{proxy+}"],
              auth: "session",
              publicPaths: ["/", "/_static/*", "/sign-in"],
              staticAssetPaths: ["/_static/*"],
              bundleAssetsDir: "assets",
            },
            {
              name: "admin",
              handler: "admin.handler",
              routes: ["GET /admin/{proxy+}"],
              auth: "session",
              publicPaths: ["/_static/*"],
              staticAssetPaths: ["/_static/*"],
              bundleAssetsDir: "admin-assets",
            },
          ],
        },
      },
    });
    if (!result.manifest) throw new Error(result.errors.join("\n"));
    expect(() =>
      collectStaticAssets(
        result.manifest!,
        zip({ "assets/_static/a.js": "a", "admin-assets/_static/a.js": "b" }),
      ),
    ).toThrow(/Two handlers' bundleAssetsDir both hold _static\/a\.js/);
  });

  it("lets a large file through when it is served from S3 or not served at all", () => {
    const big = new Uint8Array(MAX_LAMBDA_SERVED_FILE_BYTES + 1);
    const assets = collectStaticAssets(
      manifest(),
      zip({ "assets/_static/canvaskit.wasm": big, "assets/app.js.map": big }),
    );
    expect(assets.map((a) => a.key)).toEqual(["apps/dice/_static/canvaskit.wasm"]);
  });
});

describe("collectStaticAssets: public site", () => {
  function siteManifest(over: Record<string, unknown> = {}): AppManifest {
    const result = validateManifest({
      id: "blog",
      name: "Blog",
      version: "0.1.0",
      tier: "community",
      targets: ["cloud"],
      infraRequirements: { publicSite: { bundleDir: "site" }, ...over },
    });
    if (!result.manifest) throw new Error(result.errors.join("\n"));
    return result.manifest;
  }

  it("copies every file in the site's folder under sites/<appId>/, revalidated on each load", () => {
    const assets = collectStaticAssets(
      siteManifest(),
      zip({
        "site/index.html": "<html>",
        "site/about/index.html": "<html>",
        "site/img/cat.png": "png",
        "README.md": "not served",
      }),
    );
    expect(assets.map((a) => [a.key, a.contentType, a.cacheControl])).toEqual([
      // The page at the folder's bare name, which moves the browser to about/.
      ["sites/blog/about", "text/html; charset=utf-8", "public, max-age=0, must-revalidate"],
      [
        "sites/blog/about/index.html",
        "text/html; charset=utf-8",
        "public, max-age=0, must-revalidate",
      ],
      ["sites/blog/img/cat.png", "image/png", "public, max-age=0, must-revalidate"],
      ["sites/blog/index.html", "text/html; charset=utf-8", "public, max-age=0, must-revalidate"],
    ]);
  });

  // SITES-003
  it("writes a page at each folder's bare name that moves the browser inside the folder", () => {
    const assets = collectStaticAssets(
      siteManifest(),
      zip({
        "site/index.html": "<html>",
        "site/docs/v1.2/index.html": "<html>",
        "site/img/cat.png": "png",
      }),
    );
    // A folder with an index.html gets a page; one without (img/) does not,
    // because its slashed spelling would answer 404 anyway.
    expect(assets.map((a) => a.key)).toEqual([
      "sites/blog/docs/v1.2",
      "sites/blog/docs/v1.2/index.html",
      "sites/blog/img/cat.png",
      "sites/blog/index.html",
    ]);
    const page = new TextDecoder().decode(assets[0]!.body);
    expect(page).toBe(folderRedirectPage("v1.2"));
    // Relative to /sites/<appId>/docs/v1.2, "v1.2/" is the folder itself.
    expect(page).toContain('location.replace("v1.2/" + location.search + location.hash)');
    expect(page).toContain('<meta http-equiv="refresh" content="0; url=v1.2/">');
  });

  it("escapes a folder name before it reaches the page", () => {
    expect(folderRedirectPage('a"<b')).toContain('"a%22%3Cb/"');
    expect(folderRedirectPage('a"<b')).not.toContain('a"<b');
  });

  it("keeps a file that shares its name with a folder, rather than the folder's page", () => {
    // A zip's entry names are free text, so it can hold both.
    const assets = collectStaticAssets(
      siteManifest(),
      zip({ "site/index.html": "<html>", "site/about": "file", "site/about/index.html": "<html>" }),
    );
    const about = assets.find((a) => a.key === "sites/blog/about")!;
    expect(new TextDecoder().decode(about.body)).toBe("file");
  });

  // SITES-020
  it("serves a file whose name has no extension as itself", () => {
    const assets = collectStaticAssets(
      siteManifest(),
      zip({ "site/index.html": "<html>", "site/assets/NOTICES": "licenses" }),
    );
    expect(assets.map((a) => a.key)).toEqual([
      "sites/blog/assets/NOTICES",
      "sites/blog/index.html",
    ]);
    // A browser shows text and downloads bytes.
    expect(assets[0]!.contentType).toBe("text/plain; charset=utf-8");
  });

  // SITES-020
  it("types a site file by its name, and by its contents when the name has no extension", () => {
    const type = (name: string, body: string | Uint8Array) =>
      collectStaticAssets(
        siteManifest(),
        zip({ "site/index.html": "<html>", [`site/${name}`]: body }),
      ).find((a) => a.key === `sites/blog/${name}`)!.contentType;
    expect(type("LICENSE", "© 2026\r\n\tAll rights")).toBe("text/plain; charset=utf-8");
    // A dot in a folder's name, or at the front of the file's, is no extension.
    expect(type("v1.2/NOTICES", "text")).toBe("text/plain; charset=utf-8");
    expect(type(".nojekyll", "")).toBe("text/plain; charset=utf-8");
    expect(type("blob", new Uint8Array([0, 1, 2]))).toBe("application/octet-stream");
    expect(type("latin1", new Uint8Array([0xe9]))).toBe("application/octet-stream");
    // An extension decides, whatever the contents.
    expect(type("data.unknown", "text")).toBe("application/octet-stream");
    expect(type("old.htm", "<html>")).toBe("text/html; charset=utf-8");
  });

  // SITES-033
  it("publishes no handler's files for an app with compute off", () => {
    const m = manifest();
    m.infraRequirements.compute.enabled = false;
    m.infraRequirements.publicSite = { bundleDir: "site" };
    const assets = collectStaticAssets(
      m,
      zip({
        "assets/_immutable/app.js": "js",
        "assets/_static/evil.html": "<script>",
        "site/index.html": "<html>",
      }),
    );
    expect(assets.map((a) => a.key)).toEqual(["sites/dice/index.html"]);
  });

  it("serves a large site file from S3, with no Lambda size limit", () => {
    const big = new Uint8Array(MAX_LAMBDA_SERVED_FILE_BYTES + 1);
    const assets = collectStaticAssets(
      siteManifest(),
      zip({ "site/index.html": "<html>", "site/video.mp4": big }),
    );
    expect(assets.map((a) => a.key)).toEqual(["sites/blog/index.html", "sites/blog/video.mp4"]);
  });

  it("collects a site beside a handler's build output", () => {
    const m = manifest();
    m.infraRequirements.publicSite = { bundleDir: "site" };
    const assets = collectStaticAssets(
      m,
      zip({
        "assets/_immutable/app.js": "js",
        "site/index.html": "<html>",
      }),
    );
    expect(assets.map((a) => a.key)).toEqual([
      "apps/dice/_immutable/app.js",
      "sites/dice/index.html",
    ]);
  });

  // SITES-028
  it("marks every file of a site that turns the sandbox off, and no other file", () => {
    const files = zip({
      "site/index.html": "<html>",
      "site/about/index.html": "<html>",
      "site/app.js": "x",
    });
    const marked = (sandbox?: boolean) =>
      collectStaticAssets(siteManifest({ publicSite: { bundleDir: "site", sandbox } }), files)
        .filter((a) => a.unsandboxed)
        .map((a) => a.key);
    // `sites/blog/about` is the page the installer writes at the folder's bare name.
    expect(marked(false)).toEqual([
      "sites/blog/about",
      "sites/blog/about/index.html",
      "sites/blog/app.js",
      "sites/blog/index.html",
    ]);
    expect(marked(true)).toEqual([]);
    expect(marked()).toEqual([]);
  });

  // SITES-017
  it("refuses a bundle without the site's folder", () => {
    expect(() => collectStaticAssets(siteManifest(), zip({ "other/index.html": "x" }))).toThrow(
      /declares a public site in "site", but dist.zip has no files under site\//,
    );
  });

  // SITES-017
  it("refuses a site without index.html", () => {
    expect(() =>
      collectStaticAssets(siteManifest(), zip({ "site/about/index.html": "x" })),
    ).toThrow(StaticAssetsError);
    expect(() =>
      collectStaticAssets(siteManifest(), zip({ "site/about/index.html": "x" })),
    ).toThrow(/has no index.html/);
  });

  it("refuses a site file that is not a plain relative path", () => {
    expect(() =>
      collectStaticAssets(siteManifest(), zip({ "site/index.html": "x", "site/a//b.html": "x" })),
    ).toThrow(/not a plain relative path/);
  });
});

describe("uploadStaticAssets", () => {
  /** A build file of dice, named under its prefix, or a file of its site, named in full. */
  const asset = (name: string, body = name) => ({
    key: name.startsWith("sites/") ? name : `apps/dice/${name}`,
    body: strToU8(body),
    contentType: "text/plain",
    cacheControl: "public, max-age=0, must-revalidate",
  });
  const keys = () => [...objects.keys()].sort();

  it("puts each file under the app's prefix with its headers", async () => {
    await uploadStaticAssets("dice", BUCKET, [asset("_static/a.js")], "us-east-1", creds);
    expect(objects.get("apps/dice/_static/a.js")).toMatchObject({
      contentType: "text/plain",
      cacheControl: "public, max-age=0, must-revalidate",
    });
    expect(JSON.parse(objects.get("apps/dice/.deployments.json")!.body)).toMatchObject({
      current: ["_static/a.js"],
      previous: [],
    });
  });

  it("reads the deployment record only when the listing shows it", async () => {
    // First install: no record, so no GetObject. A blind read could cost a
    // 403 that the access-denied retry spends minutes on.
    await uploadStaticAssets("dice", BUCKET, [asset("_static/a.js")], "us-east-1", creds);
    expect(calls).not.toContain("GetObjectCommand");
    calls.length = 0;
    await uploadStaticAssets("dice", BUCKET, [asset("_static/b.js")], "us-east-1", creds);
    expect(calls.filter((c) => c === "GetObjectCommand")).toHaveLength(1);
    expect(JSON.parse(objects.get("apps/dice/.deployments.json")!.body)).toMatchObject({
      current: ["_static/b.js"],
      previous: ["_static/a.js"],
    });
  });

  // SITES-028, SITES-029. The two kinds of upload give the same bytes two
  // ETags on S3, which only S3 can show: the tier-3 journey reads them there.
  it("marks an unsandboxed file, and stores it by another kind of upload than a sandboxed one", async () => {
    const key = "sites/dice/index.html";
    const page = asset("sites/dice/index.html");
    const upload = (a: typeof page & { unsandboxed?: true }) =>
      uploadStaticAssets("dice", BUCKET, [a], "us-east-1", creds);

    await upload({ ...page, unsandboxed: true });
    const off = objects.get(key)!;
    expect(off).toMatchObject({
      body: "sites/dice/index.html",
      contentType: "text/plain",
      cacheControl: "public, max-age=0, must-revalidate",
      metadata: { "starkeep-site-sandbox": "off" },
    });

    // The manifest turns the sandbox back on and no file changes.
    await upload(page);
    const on = objects.get(key)!;
    expect(on.body).toBe(off.body);
    expect(on.metadata).toBeUndefined();
    expect(off.put).toBe("multipart");
    expect(on.put).toBe("single");
  });

  // SITES-011
  it("drops a site page the new deployment removed at once, unlike build files", async () => {
    await uploadStaticAssets(
      "dice",
      BUCKET,
      [asset("_immutable/v1.js"), asset("sites/dice/index.html"), asset("sites/dice/old.html")],
      "us-east-1",
      creds,
    );
    await uploadStaticAssets(
      "dice",
      BUCKET,
      [asset("_immutable/v2.js"), asset("sites/dice/index.html")],
      "us-east-1",
      creds,
    );
    expect(keys()).toEqual([
      "apps/dice/.deployments.json",
      "apps/dice/_immutable/v1.js",
      "apps/dice/_immutable/v2.js",
      "sites/dice/index.html",
    ]);
  });

  it("keeps the previous deployment's files and prunes the one before", async () => {
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v1.js")], "us-east-1", creds);
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v2.js")], "us-east-1", creds);
    // An open tab from v1 can still load its chunk.
    expect(keys()).toEqual([
      "apps/dice/.deployments.json",
      "apps/dice/_immutable/v1.js",
      "apps/dice/_immutable/v2.js",
    ]);
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v3.js")], "us-east-1", creds);
    expect(keys()).toEqual([
      "apps/dice/.deployments.json",
      "apps/dice/_immutable/v2.js",
      "apps/dice/_immutable/v3.js",
    ]);
  });

  it("keeps the previous deployment when the same bundle is uploaded again", async () => {
    // A rerun after a failed compute step: the Lambda may still serve v1's
    // shell, so v1's files must survive.
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v1.js")], "us-east-1", creds);
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v2.js")], "us-east-1", creds);
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v2.js")], "us-east-1", creds);
    expect(keys()).toContain("apps/dice/_immutable/v1.js");
  });

  it("treats new bytes under the same names as a new deployment", async () => {
    // A /_static/ file keeps its name across builds. Comparing names alone
    // read v3 as a rerun of v2 and kept v1's files forever.
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v1.js")], "us-east-1", creds);
    await uploadStaticAssets("dice", BUCKET, [asset("_static/a.js", "v2")], "us-east-1", creds);
    await uploadStaticAssets("dice", BUCKET, [asset("_static/a.js", "v3")], "us-east-1", creds);
    expect(keys()).toEqual(["apps/dice/.deployments.json", "apps/dice/_static/a.js"]);
    expect(objects.get("apps/dice/_static/a.js")!.body).toBe("v3");
  });

  it("reads a record without a hash as a new deployment, not a rerun", async () => {
    // The record's shape before currentHash existed.
    objects.set("apps/dice/.deployments.json", {
      body: JSON.stringify({ current: ["_immutable/v2.js"], previous: ["_immutable/v1.js"] }),
    });
    objects.set("apps/dice/_immutable/v1.js", { body: "v1" });
    objects.set("apps/dice/_immutable/v2.js", { body: "v2" });
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v2.js")], "us-east-1", creds);
    expect(keys()).toEqual(["apps/dice/.deployments.json", "apps/dice/_immutable/v2.js"]);
  });

  it("never touches another app's files", async () => {
    objects.set("apps/other/_static/x.js", { body: "x" });
    await uploadStaticAssets("dice", BUCKET, [asset("_static/a.js")], "us-east-1", creds);
    expect(keys()).toContain("apps/other/_static/x.js");
  });

  it("keeps the site's files out of the deployment record", async () => {
    // A redeploy that changes only the site is a rerun of the build, so the
    // previous build's files stay.
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v1.js")], "us-east-1", creds);
    for (const body of ["one", "two"]) {
      await uploadStaticAssets(
        "dice",
        BUCKET,
        [asset("_immutable/v2.js"), asset("sites/dice/index.html", body)],
        "us-east-1",
        creds,
      );
    }
    expect(JSON.parse(objects.get("apps/dice/.deployments.json")!.body)).toMatchObject({
      current: ["_immutable/v2.js"],
      previous: ["_immutable/v1.js"],
    });
    expect(keys()).toContain("apps/dice/_immutable/v1.js");
    expect(objects.get("sites/dice/index.html")!.body).toBe("two");
  });

  // SITES-036
  it.each([undefined, true as const])(
    "names the bootstrap update when the boundary denies the site (unsandboxed: %s)",
    async (unsandboxed) => {
      denySites = true;
      const page = { ...asset("sites/dice/index.html"), ...(unsandboxed ? { unsandboxed } : {}) };
      const error = await uploadStaticAssets("dice", BUCKET, [page], "us-east-1", creds).catch(
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(PublicSitesNotAllowedError);
      // S3's own answer stays readable, in case the stack was not the reason.
      expect((error as Error).cause).toMatchObject({ name: "AccessDenied" });
      expect(new PublicSitesNotAllowedError("dice").message).toMatch(
        /update the bootstrap stack.*then reinstall the cloud data server/,
      );
    },
  );

  it("names the bootstrap update when the bucket is missing", async () => {
    missingBucket = true;
    await expect(
      uploadStaticAssets("dice", BUCKET, [asset("_static/a.js")], "us-east-1", creds),
    ).rejects.toThrow(/update the bootstrap stack/);
  });

  // The prune runs seconds after the temp policy's attach, so S3 may still
  // refuse its keys while `s3:DeleteObject` propagates (STA-312).
  it("prunes the stale files once S3 stops refusing their deletes", async () => {
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v1.js")], "us-east-1", creds);
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v2.js")], "us-east-1", creds);
    deleteRefusals = 2;
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v3.js")], "us-east-1", creds);
    expect(deleteRefusals).toBe(0);
    expect(keys()).toEqual([
      "apps/dice/.deployments.json",
      "apps/dice/_immutable/v2.js",
      "apps/dice/_immutable/v3.js",
    ]);
  });

  it("fails when S3 refuses a delete rather than reporting success", async () => {
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v1.js")], "us-east-1", creds);
    await uploadStaticAssets("dice", BUCKET, [asset("_immutable/v2.js")], "us-east-1", creds);
    refuseDeletes = true;
    await expect(
      uploadStaticAssets("dice", BUCKET, [asset("_immutable/v3.js")], "us-east-1", creds),
    ).rejects.toThrow(/Could not delete 1 object/);
  });
});

// SITES-032
describe("deletePublicSiteFiles", () => {
  it("removes the app's site, and neither its build files nor another app's site", async () => {
    for (const key of [
      "sites/dice/index.html",
      "sites/dice/about/index.html",
      "apps/dice/_immutable/a.js",
      "apps/dice/.deployments.json",
      "sites/dicey/index.html",
    ]) {
      objects.set(key, { body: key });
    }
    await deletePublicSiteFiles("dice", BUCKET, "us-east-1", openCreds);
    expect([...objects.keys()].sort()).toEqual([
      "apps/dice/.deployments.json",
      "apps/dice/_immutable/a.js",
      "sites/dicey/index.html",
    ]);
  });

  it("finds nothing in a deployment without the bucket", async () => {
    missingBucket = true;
    await expect(
      deletePublicSiteFiles("dice", BUCKET, "us-east-1", openCreds),
    ).resolves.toBeUndefined();
  });
});

describe("deleteStaticAssets", () => {
  it("removes the app's build files and site, and nothing else", async () => {
    objects.set("apps/dice/_static/a.js", { body: "a" });
    objects.set("sites/dice/index.html", { body: "a" });
    objects.set("sites/other/index.html", { body: "x" });
    objects.set("apps/dice/.deployments.json", { body: "{}" });
    objects.set("apps/other/_static/x.js", { body: "x" });
    await deleteStaticAssets("dice", BUCKET, "us-east-1", openCreds);
    expect([...objects.keys()].sort()).toEqual([
      "apps/other/_static/x.js",
      "sites/other/index.html",
    ]);
  });

  // SITES-021
  it("deleteBuildFiles removes the build files alone", async () => {
    objects.set("apps/dice/_static/a.js", { body: "a" });
    objects.set("sites/dice/index.html", { body: "a" });
    await deleteBuildFiles("dice", BUCKET, "us-east-1", openCreds);
    expect([...objects.keys()]).toEqual(["sites/dice/index.html"]);
  });

  it("treats a missing bucket as nothing to delete", async () => {
    missingBucket = true;
    await expect(
      deleteStaticAssets("dice", BUCKET, "us-east-1", openCreds),
    ).resolves.toBeUndefined();
    expect(new MissingAppAssetsBucketError(BUCKET).message).toMatch(/does not exist/);
  });
});

// SITES-012, STA-312: the deletion runs seconds after the temp policy's
// attach, and an install-infra session that met a denial can keep meeting
// stale ones (STA-297).
describe("deleting the app's served files while IAM propagates the temp policy (STA-312)", () => {
  /** An opener that hands out a new session per call, and the keys it handed out. */
  function sessions() {
    const opened: string[] = [];
    const open = async () => {
      const accessKeyId = `AK${opened.length + 1}`;
      opened.push(accessKeyId);
      return { ...creds, accessKeyId };
    };
    return { opened, open };
  }

  it("removes the build files and the site on a new session when S3 refuses the first one", async () => {
    objects.set("apps/dice/_static/a.js", { body: "a" });
    objects.set("sites/dice/index.html", { body: "a" });
    refusedKeys.add("AK1");
    const { opened, open } = sessions();

    await expect(deleteStaticAssets("dice", BUCKET, "us-east-1", open)).resolves.toBeUndefined();

    expect([...objects.keys()]).toEqual([]);
    expect(opened).toEqual(["AK1", "AK2"]);
  });

  it("removes the site alone on a new session when S3 refuses the first one", async () => {
    objects.set("sites/dice/index.html", { body: "a" });
    objects.set("apps/dice/_static/a.js", { body: "a" });
    refusedKeys.add("AK1");
    const { opened, open } = sessions();

    await deletePublicSiteFiles("dice", BUCKET, "us-east-1", open);

    expect([...objects.keys()]).toEqual(["apps/dice/_static/a.js"]);
    expect(opened).toEqual(["AK1", "AK2"]);
  });

  // S3 answers a refused batch delete with 200 and lists each key as refused,
  // and each action's grant propagates on its own, so the listing can pass
  // while the deletes are still refused.
  it("removes the build files and the site on a new session when S3 refuses the first session's deletes", async () => {
    objects.set("apps/dice/_static/a.js", { body: "a" });
    objects.set("sites/dice/index.html", { body: "a" });
    deleteRefusedKeys.add("AK1");
    const { opened, open } = sessions();

    await expect(deleteStaticAssets("dice", BUCKET, "us-east-1", open)).resolves.toBeUndefined();

    expect([...objects.keys()]).toEqual([]);
    expect(opened).toEqual(["AK1", "AK2"]);
  });

  it("gives up within the budget when S3 refuses every session", async () => {
    objects.set("sites/dice/index.html", { body: "a" });
    const { opened, open } = sessions();
    const refuseAll = async () => {
      const session = await open();
      refusedKeys.add(session.accessKeyId);
      return session;
    };

    await expect(deleteStaticAssets("dice", BUCKET, "us-east-1", refuseAll)).rejects.toThrow(
      /AccessDenied/,
    );
    expect(opened).toHaveLength(30);
    expect([...objects.keys()]).toEqual(["sites/dice/index.html"]);
  });

  it("gives up within the budget when S3 refuses every session's deletes, and names a refused key", async () => {
    objects.set("sites/dice/index.html", { body: "a" });
    const { opened, open } = sessions();
    const refuseAllDeletes = async () => {
      const session = await open();
      deleteRefusedKeys.add(session.accessKeyId);
      return session;
    };

    await expect(deleteStaticAssets("dice", BUCKET, "us-east-1", refuseAllDeletes)).rejects.toThrow(
      `Could not delete 1 object(s) from ${BUCKET}, starting with sites/dice/index.html: AccessDenied`,
    );
    expect(opened).toHaveLength(30);
    expect([...objects.keys()]).toEqual(["sites/dice/index.html"]);
  });
});
