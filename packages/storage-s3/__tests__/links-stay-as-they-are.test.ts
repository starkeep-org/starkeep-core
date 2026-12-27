/**
 * The links that S3 signs, letter by letter, as the code of 30d7e3d03 signed
 * them, before links could bind a length and the headers of the answer
 * (STA-463). Every present caller signs its links with these options, such as
 * the routes for a person's own files, so their links must not change. An update
 * of the AWS SDK may change them, and then the new links need a new record.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { S3ObjectStorageAdapter } from "../src/adapter.js";

const adapter = new S3ObjectStorageAdapter({
  bucketName: "test-bucket",
  region: "us-east-2",
  credentials: {
    accessKeyId: "AKIAFAKEFAKEFAKEFAKE",
    secretAccessKey: "fakefakefakefakefakefakefakefakefakefake",
  },
});
const KEY = "apps/planner/9f0c2f0e-1111-4222-8333-444455556666/syncable/notes/a b.md";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T12:00:00Z") });
});
afterEach(() => {
  vi.useRealTimers();
});

it("signs the link that opens a file as before", async () => {
  expect(await adapter.getSignedUrl(KEY, { expiresIn: 300 })).toMatchInlineSnapshot(
    `"https://test-bucket.s3.us-east-2.amazonaws.com/apps/planner/9f0c2f0e-1111-4222-8333-444455556666/syncable/notes/a%20b.md?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Credential=AKIAFAKEFAKEFAKEFAKE%2F20261227%2Fus-east-2%2Fs3%2Faws4_request&X-Amz-Date=20261227T120000Z&X-Amz-Expires=300&X-Amz-Signature=07f35f8d773789f0fdaed27a1cdcd72f29b4cbaef467bedf43b79f4c2412937e&X-Amz-SignedHeaders=host&x-amz-checksum-mode=ENABLED&x-id=GetObject"`,
  );
  expect(await adapter.getSignedUrl(KEY)).toMatchInlineSnapshot(
    `"https://test-bucket.s3.us-east-2.amazonaws.com/apps/planner/9f0c2f0e-1111-4222-8333-444455556666/syncable/notes/a%20b.md?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Credential=AKIAFAKEFAKEFAKEFAKE%2F20261227%2Fus-east-2%2Fs3%2Faws4_request&X-Amz-Date=20261227T120000Z&X-Amz-Expires=3600&X-Amz-Signature=6953d26bb82da5276e3082394817bc2cbfd3ddbdee2f59372b36358173524aeb&X-Amz-SignedHeaders=host&x-amz-checksum-mode=ENABLED&x-id=GetObject"`,
  );
});

it("signs the link that stores a file as before", async () => {
  expect(await adapter.getSignedPutUrl(KEY, {})).toMatchInlineSnapshot(
    `"https://test-bucket.s3.us-east-2.amazonaws.com/apps/planner/9f0c2f0e-1111-4222-8333-444455556666/syncable/notes/a%20b.md?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Credential=AKIAFAKEFAKEFAKEFAKE%2F20261227%2Fus-east-2%2Fs3%2Faws4_request&X-Amz-Date=20261227T120000Z&X-Amz-Expires=3600&X-Amz-Signature=054c2766e3dfceb56645613b4938165d90bfdced42339535da54209f37aea3c6&X-Amz-SignedHeaders=host&x-amz-checksum-crc32=AAAAAA%3D%3D&x-amz-sdk-checksum-algorithm=CRC32&x-id=PutObject"`,
  );
  expect(
    await adapter.getSignedPutUrl(KEY, { contentType: "text/markdown", expiresIn: 900 }),
  ).toMatchInlineSnapshot(
    `"https://test-bucket.s3.us-east-2.amazonaws.com/apps/planner/9f0c2f0e-1111-4222-8333-444455556666/syncable/notes/a%20b.md?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Credential=AKIAFAKEFAKEFAKEFAKE%2F20261227%2Fus-east-2%2Fs3%2Faws4_request&X-Amz-Date=20261227T120000Z&X-Amz-Expires=900&X-Amz-Signature=e4e63e3f0424d61ba9b4f309285639994e10fddd18ec13b8b9a2da646d178cfc&X-Amz-SignedHeaders=host&x-amz-checksum-crc32=AAAAAA%3D%3D&x-amz-sdk-checksum-algorithm=CRC32&x-id=PutObject"`,
  );
  expect(
    await adapter.getSignedPutUrl(KEY, {
      expiresIn: 900,
      checksumSha256: "3q2+7w==",
      storageClass: "INTELLIGENT_TIERING",
      tagging: { "starkeep:intent": "keep" },
    }),
  ).toMatchInlineSnapshot(
    `"https://test-bucket.s3.us-east-2.amazonaws.com/apps/planner/9f0c2f0e-1111-4222-8333-444455556666/syncable/notes/a%20b.md?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Content-Sha256=UNSIGNED-PAYLOAD&X-Amz-Credential=AKIAFAKEFAKEFAKEFAKE%2F20261227%2Fus-east-2%2Fs3%2Faws4_request&X-Amz-Date=20261227T120000Z&X-Amz-Expires=900&X-Amz-Signature=17a98a23ae36c9fc2ce50be46ebfaf4681cdf9d34d079e88b79bf4812eae2fe2&X-Amz-SignedHeaders=host%3Bx-amz-checksum-sha256%3Bx-amz-storage-class%3Bx-amz-tagging&x-id=PutObject"`,
  );
});
