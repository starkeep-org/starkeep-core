/**
 * The viewer-request function on the `shared/*` behavior (STA-118).
 *
 * The function evaluated here is the exported string the program deploys, so a
 * hand-copied duplicate cannot pass while the deployed one is broken.
 *
 * The rewrite matters for security only through what it accepts. CloudFront
 * checks the signature against the viewer's URI first, so the function can
 * only ever add the shard the signed hash implies. These tests pin that: one
 * exact shape is rewritten, everything else passes through untouched.
 */
import { describe, expect, it } from "vitest";
import {
  CATEGORY_IDS,
  dataRecordObjectKey,
  shardlessUrlPathFromDataRecordObjectKey,
} from "@starkeep/protocol-primitives";
import { SHARED_FILE_PATH_FUNCTION_CODE } from "../src/builtin-programs/shared-file-path-function";

interface CfRequest {
  uri: string;
  querystring?: Record<string, { value: string }>;
}

// eslint-disable-next-line @typescript-eslint/no-implied-eval
const handler = new Function(`${SHARED_FILE_PATH_FUNCTION_CODE}; return handler;`)() as (event: {
  request: CfRequest;
}) => CfRequest;

const rewrite = (uri: string) => handler({ request: { uri } }).uri;

const USER = "6c1e0a7e-1111-4222-8333-944455556666";
const HASH = `ad${"0".repeat(62)}`;

describe("shared-file-path function", () => {
  it("inserts the shard into a shard-less URL", () => {
    expect(rewrite(`/shared/${USER}/image/${HASH}`)).toBe(`/shared/${USER}/image/ad/${HASH}`);
  });

  it("maps every path the signer can sign back to its key, for every category", () => {
    // The signer and the function are kept in step only by this test: a path
    // the function does not accept would sign fine and then 403 at S3.
    for (const category of CATEGORY_IDS) {
      for (const user of [USER, "local"]) {
        const key = dataRecordObjectKey(user, `${category}/x`, HASH);
        const path = shardlessUrlPathFromDataRecordObjectKey(key)!;
        expect(rewrite(`/${path}`)).toBe(`/${key}`);
      }
    }
  });

  it("leaves the query string alone, so a direct link's response parameters reach S3", () => {
    const querystring = { "response-content-type": { value: "application/pdf" } };
    const out = handler({ request: { uri: `/shared/${USER}/document/${HASH}`, querystring } });
    expect(out.querystring).toBe(querystring);
  });

  it("passes the five-segment form through, so URLs signed before the change keep working", () => {
    const key = `/shared/${USER}/image/ad/${HASH}`;
    expect(rewrite(key)).toBe(key);
  });

  it.each([
    ["a short hash", `/shared/${USER}/image/abc123`],
    ["uppercase hex", `/shared/${USER}/image/${HASH.toUpperCase()}`],
    ["a trailing slash", `/shared/${USER}/image/${HASH}/`],
    ["an extra segment", `/shared/${USER}/image/x/y/${HASH}`],
    ["a traversal user segment", `/shared/../image/${HASH}`],
    ["a traversal category", `/shared/${USER}/../${HASH}`],
    ["an encoded slash", `/shared/${USER}/image%2F..%2F/${HASH}`],
    ["an empty category", `/shared/${USER}//${HASH}`],
    ["another prefix", `/apps/photos/${USER}/syncable/${HASH}`],
    ["a user segment over 64 characters", `/shared/${"u".repeat(65)}/image/${HASH}`],
  ])("passes %s through untouched", (_label, uri) => {
    expect(rewrite(uri)).toBe(uri);
  });
});
