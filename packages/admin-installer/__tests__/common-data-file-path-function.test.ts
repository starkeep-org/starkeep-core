/**
 * The viewer-request function on the `common-data/*` behavior (STA-118).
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
import { commonDataFilePathFunctionCode } from "../src/builtin-programs/edge-functions";

interface CfRequest {
  uri: string;
  headers: Record<string, { value: string }>;
  querystring?: Record<string, { value: string }>;
}

function load(ownAddressDomain: string) {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function(
    `${commonDataFilePathFunctionCode({ ownAddressDomain })}; return handler;`,
  )() as (event: { request: CfRequest }) => CfRequest | { statusCode: number };
}

const handler = load("") as (event: { request: CfRequest }) => CfRequest;

const rewrite = (uri: string) => handler({ request: { uri, headers: {} } }).uri;

const USER = "6c1e0a7e-1111-4222-8333-944455556666";
const HASH = `ad${"0".repeat(62)}`;

describe("common-data-file-path function", () => {
  it("inserts the shard into a shard-less URL", () => {
    expect(rewrite(`/common-data/${USER}/image/${HASH}`)).toBe(
      `/common-data/${USER}/image/ad/${HASH}`,
    );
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
    const out = handler({
      request: { uri: `/common-data/${USER}/document/${HASH}`, headers: {}, querystring },
    });
    expect(out.querystring).toBe(querystring);
  });

  it("passes the five-segment form through, so URLs signed before the change keep working", () => {
    const key = `/common-data/${USER}/image/ad/${HASH}`;
    expect(rewrite(key)).toBe(key);
  });

  it.each([
    ["a short hash", `/common-data/${USER}/image/abc123`],
    ["uppercase hex", `/common-data/${USER}/image/${HASH.toUpperCase()}`],
    ["a trailing slash", `/common-data/${USER}/image/${HASH}/`],
    ["an extra segment", `/common-data/${USER}/image/x/y/${HASH}`],
    ["a traversal user segment", `/common-data/../image/${HASH}`],
    ["a traversal category", `/common-data/${USER}/../${HASH}`],
    ["an encoded slash", `/common-data/${USER}/image%2F..%2F/${HASH}`],
    ["an empty category", `/common-data/${USER}//${HASH}`],
    ["another prefix", `/apps/photos/${USER}/syncable/${HASH}`],
    ["a user segment over 64 characters", `/common-data/${"u".repeat(65)}/image/${HASH}`],
  ])("passes %s through untouched", (_label, uri) => {
    expect(rewrite(uri)).toBe(uri);
  });
});

describe("common-data-file-path function with own addresses", () => {
  const withDomain = load("cloud.example.com");
  const at = (host: string) =>
    withDomain({
      request: { uri: `/common-data/${USER}/image/${HASH}`, headers: { host: { value: host } } },
    });

  it("answers 404 on every host under the domain, so a file never renders in an app's origin", () => {
    for (const host of [
      "dice.cloud.example.com",
      "a.b.cloud.example.com",
      "DICE.cloud.example.com",
    ]) {
      expect(at(host), host).toMatchObject({ statusCode: 404 });
    }
  });

  it("serves the main address and the cloudfront.net name", () => {
    for (const host of ["cloud.example.com", "d1.cloudfront.net"]) {
      expect((at(host) as CfRequest).uri, host).toBe(`/common-data/${USER}/image/ad/${HASH}`);
    }
  });
});
