/**
 * The move to the common data layout (STA-295) reads every member's files as
 * the cloud data server's role, so its grants are held to one operation, its
 * own verbs and prefixes, and the sessions Manager opens for it. The deployed
 * cloud data server runs as the same role, and gains nothing.
 */
import { describe, expect, test } from "vitest";
import { buildContext } from "../src/contexts";
import { simulateOne } from "../src/simulate";

const INPUT = { stackPrefix: "starkeep", accountId: "000000000000", region: "us-east-2" };
const BUCKET = "arn:aws:s3:::starkeep-files-000000000000-us-east-2";
const OLD = `${BUCKET}/shared/user-a/image/ab/abc`;
const NEW = `${BUCKET}/common-data/user-a/image/ab/abc`;
const WORKS = ["survey", "move", "cleanup"] as const;
type Work = (typeof WORKS)[number];

async function allowed(
  work: Work,
  action: string,
  resource: string,
  vars: Record<string, string> = {},
): Promise<boolean> {
  const ctx = buildContext(`move-objects-${work}`, INPUT);
  const result = await simulateOne(
    { ...ctx, contextVariables: { ...ctx.contextVariables, ...vars } },
    INPUT.accountId,
    action,
    resource,
  );
  expect(result.verdict, `${action} on ${resource}`).not.toBe("Error");
  return result.verdict === "Allowed";
}

describe("the object move's temporary policy", () => {
  test("lets the survey read the old prefix and write nothing", async () => {
    expect(await allowed("survey", "s3:GetObject", OLD)).toBe(true);
    for (const [action, resource] of [
      ["s3:PutObject", NEW],
      ["s3:PutObject", OLD],
      ["s3:DeleteObject", OLD],
      ["s3:AbortMultipartUpload", OLD],
    ] as const) {
      expect(await allowed("survey", action, resource), action).toBe(false);
    }
  });

  test("lets the move copy from the old prefix to the new one, and delete nothing", async () => {
    expect(await allowed("move", "s3:PutObject", NEW)).toBe(true);
    expect(await allowed("move", "s3:PutObject", OLD)).toBe(false);
    expect(await allowed("move", "s3:DeleteObject", OLD)).toBe(false);
    expect(await allowed("move", "s3:DeleteObject", NEW)).toBe(false);
  });

  test("lets the cleanup delete under the old prefix alone", async () => {
    expect(await allowed("cleanup", "s3:DeleteObject", OLD)).toBe(true);
    expect(await allowed("cleanup", "s3:DeleteObject", NEW)).toBe(false);
  });

  test.each(WORKS)("%s reaches no app's own files and lists no other prefix", async (work) => {
    const own = `${BUCKET}/apps/photos/user-a/syncable/cover`;
    expect(await allowed(work, "s3:GetObject", own)).toBe(false);
    for (const prefix of ["shared/", "common-data/"]) {
      expect(await allowed(work, "s3:ListBucket", BUCKET, { "s3:prefix": prefix })).toBe(true);
    }
    expect(await allowed(work, "s3:ListBucket", BUCKET, { "s3:prefix": "apps/" })).toBe(false);
    expect(await allowed(work, "s3:ListBucket", BUCKET)).toBe(false);
  });

  test.each(WORKS)("%s grants the running cloud data server nothing", async (work) => {
    // Lambda names the function's session after the function.
    const lambda = { "aws:userid": "AROAEXAMPLE:starkeep-app-cloud-data-server-api" };
    expect(await allowed(work, "s3:GetObject", OLD, lambda)).toBe(false);
    expect(
      await allowed(work, "s3:ListBucket", BUCKET, { ...lambda, "s3:prefix": "shared/" }),
    ).toBe(false);
    expect(await allowed(work, "s3:PutObject", NEW, lambda)).toBe(false);
    expect(await allowed(work, "s3:DeleteObject", OLD, lambda)).toBe(false);
  });
});
