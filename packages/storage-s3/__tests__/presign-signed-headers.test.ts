/**
 * The presigned PUT must bind checksum, storage class and tagging into the
 * signature *as signed headers*.
 *
 * Presigning makes no network calls, so this runs offline — which matters,
 * because the failure it guards is otherwise invisible until a real S3 PUT.
 * The S3 presigner's default is to hoist every `x-amz-*` header into the query
 * string, leaving `SignedHeaders=host`. An uploader that then sends the values
 * as headers — which is exactly what these options ask of it — gets:
 *
 *   403 AccessDenied: There were headers present in the request which were not
 *   signed — x-amz-checksum-sha256, x-amz-storage-class
 *
 * That message names permissions, so it reads as an IAM gap and sends whoever
 * hits it into the policies. It is not: it is `signableHeaders` without
 * `unhoistableHeaders`. Every common-data blob upload in cloud sync goes through
 * this URL, so getting it wrong breaks sync completely while every install and
 * every policy check still passes.
 */

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { S3ObjectStorageAdapter } from "../src/adapter.js";

const adapter = new S3ObjectStorageAdapter({
  bucketName: "test-bucket",
  region: "us-east-2",
  credentials: {
    accessKeyId: "AKIAFAKEFAKEFAKEFAKE",
    secretAccessKey: "fakefakefakefakefakefakefakefakefakefake",
  },
});

const PINNED = ["x-amz-checksum-sha256", "x-amz-storage-class", "x-amz-tagging"];

async function presign(): Promise<URL> {
  const url = await adapter.getSignedPutUrl!("common-data/image/aa/deadbeef", {
    expiresIn: 3600,
    checksumSha256: "3q2+7w==",
    storageClass: "INTELLIGENT_TIERING",
    tagging: { "starkeep:intent": "keep" },
  });
  return new URL(url);
}

const signedHeaders = (url: string) =>
  (new URL(url).searchParams.get("X-Amz-SignedHeaders") ?? "").split(";").sort();
const signature = (url: string) => new URL(url).searchParams.get("X-Amz-Signature");

describe("the options of shared files (STA-463)", () => {
  const KEY = "apps/league/set-everyone/syncable/5b7a4d1e-0000-4000-8000-000000000001";
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T12:00:00Z") });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("binds the length and the hash of the only bytes that a link stores", async () => {
    const store = (contentLength: number, checksumSha256 = "3q2+7w==") =>
      adapter.getSignedPutUrl(KEY, { expiresIn: 300, checksumSha256, contentLength });
    const link = await store(1000);
    expect(signedHeaders(link)).toEqual(["content-length", "host", "x-amz-checksum-sha256"]);
    expect(new URL(link).searchParams.get("X-Amz-Expires")).toBe("300");
    // Every other length and hash needs another signature, also the length 0.
    const links = [link, await store(1001), await store(0), await store(1000, "AAAAAA==")];
    expect(new Set(links.map(signature)).size).toBe(4);
    expect(signedHeaders(links[2]!)).toContain("content-length");
  });

  it("binds the type and the file name of the answer", async () => {
    const open = (responseContentType: string, responseContentDisposition: string) =>
      adapter.getSignedUrl(KEY, {
        expiresIn: 300,
        responseContentType,
        responseContentDisposition,
      });
    const link = await open("text/plain; charset=utf-8", 'attachment; filename="plan.md"');
    const { searchParams } = new URL(link);
    expect(searchParams.get("response-content-type")).toBe("text/plain; charset=utf-8");
    expect(searchParams.get("response-content-disposition")).toBe('attachment; filename="plan.md"');
    const links = [
      link,
      await open("text/html", 'attachment; filename="plan.md"'),
      await open("text/plain; charset=utf-8", "inline"),
    ];
    expect(new Set(links.map(signature)).size).toBe(3);
  });
});

describe("getSignedPutUrl pins its options into the signature", () => {
  it("signs checksum, storage class and tagging as headers", async () => {
    const signed = ((await presign()).searchParams.get("X-Amz-SignedHeaders") ?? "").split(";");
    for (const header of PINNED) {
      expect(signed, `${header} must be a signed header`).toContain(header);
    }
  });

  it("does not hoist them into the query string instead", async () => {
    // The distinction is the whole bug: hoisted means present-but-unsigned
    // from S3's point of view once the uploader also sends the header.
    const params = [...(await presign()).searchParams.keys()].map((k) => k.toLowerCase());
    for (const header of PINNED) {
      expect(params, `${header} must not be hoisted to a query param`).not.toContain(header);
    }
  });

  it("signs only host when no options are pinned", async () => {
    // The complement: nothing extra is demanded of an uploader that was given
    // nothing to send, so a plain presigned PUT keeps working.
    const url = new URL(await adapter.getSignedPutUrl!("common-data/image/aa/deadbeef", {}));
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toBe("host");
  });
});
