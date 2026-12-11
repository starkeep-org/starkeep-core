/**
 * The operations that move the stored files to the common data layout
 * (STA-295, plan C5, C6), over an in-memory files bucket. IAM and STS are
 * stood in for, so each test sees which role took which policy and when.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  DeleteRolePolicyCommand,
  IAMClient,
  NoSuchEntityException,
  PutRolePolicyCommand,
} from "@aws-sdk/client-iam";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { S3Client } from "@aws-sdk/client-s3";
import {
  cleanUpOldLayoutOp,
  moveObjectsOp,
  surveyOldLayoutOp,
} from "../../src/operations/old-layout";
import { refreshAppRolesOp } from "../../src/operations/refresh-app-roles";
import { withOldLayoutAccess } from "../../src/old-layout-access";
import type { SqlRunner } from "../../src/dsql-migrations/state";
import { FakeFilesBucket } from "../fake-files-bucket";
import { INSTALLED_CONFIG, starkeepDirWith, testContext, withCode } from "./helpers";

const iam = mockClient(IAMClient);
const sts = mockClient(STSClient);
const CDS_ROLE = "sktest-app-cloud-data-server-role";
const MOVE_POLICY = "temp-move-objects-cloud-data-server";

let bucket: FakeFilesBucket;
/** The cloud data server role's inline policies, by name. */
let policies: Map<string, string>;
/** Runs when S3 gets a command, for a check of the moment it runs in. */
let onS3: () => void;

beforeEach(() => {
  bucket = new FakeFilesBucket(INSTALLED_CONFIG.s3Bucket);
  policies = new Map();
  onS3 = () => {};
  iam.reset();
  sts.reset();
  sts.on(AssumeRoleCommand).callsFake((input: { RoleArn: string }) => ({
    Credentials: {
      AccessKeyId: input.RoleArn.split("/").at(-1),
      SecretAccessKey: "SK",
      SessionToken: "ST",
      Expiration: new Date(Date.now() + 3_600_000),
    },
  }));
  iam.on(PutRolePolicyCommand).callsFake((input) => {
    if (input.RoleName === CDS_ROLE) policies.set(input.PolicyName, input.PolicyDocument);
    return {};
  });
  iam.on(DeleteRolePolicyCommand).callsFake((input) => {
    if (!policies.delete(input.PolicyName)) {
      throw new NoSuchEntityException({ message: input.PolicyName, $metadata: {} });
    }
    return {};
  });
  vi.spyOn(S3Client.prototype, "send").mockImplementation(async function (
    this: S3Client,
    command: unknown,
  ) {
    const { accessKeyId } = await this.config.credentials();
    expect(accessKeyId).toBe(CDS_ROLE);
    expect(policies.has(MOVE_POLICY)).toBe(true);
    onS3();
    return bucket.client.send(command as never);
  } as never);
});
afterEach(() => vi.restoreAllMocks());

/** The cloud database as the installer reads it, after the move finished. */
function database(
  over: {
    finishedAt?: string | null;
    upgrading?: boolean;
    cleanedUp?: boolean;
    inUse?: string[];
  } = {},
) {
  const recorded: string[] = [];
  const installerSql: SqlRunner = async (text, values) => {
    if (text.includes("information_schema")) return { rows: [{ n: 1 }] };
    if (text.includes("platform.schema_migrations")) {
      const finishedAt =
        over.finishedAt === undefined ? "2026-12-11T12:00:00.000Z" : over.finishedAt;
      return {
        rows: [
          { id: "0002_common_data", kind: "breaking", started_at: "x", finished_at: finishedAt },
          ...(over.cleanedUp
            ? [{ id: "cleanup/0002_common_data", started_at: "x", finished_at: "x" }]
            : []),
        ],
      };
    }
    if (text.includes("platform.maintenance")) {
      return { rows: over.upgrading ? [{ upgrading_since: "x" }] : [] };
    }
    throw new Error(`unexpected statement: ${text} ${String(values)}`);
  };
  return {
    recorded,
    overrides: {
      installerSql,
      adminSql: {
        recordCleanUp: async (id: string) => void recorded.push(id),
        commonDataKeysInUse: async (keys: readonly string[]) =>
          keys.filter((key) => over.inUse?.includes(key)),
      },
    },
  };
}

const context = (overrides = {}) => testContext(starkeepDirWith(INSTALLED_CONFIG), overrides);

describe("survey-old-layout", () => {
  it("answers what shared/ holds, as the cloud data server's role, and leaves no grant", async () => {
    bucket.put("shared/u1/image/a", { size: 5 });
    bucket.put("shared/u1/video/b", { size: 7, storageClass: "DEEP_ARCHIVE" });
    const t = context();
    expect(await surveyOldLayoutOp(t.ctx, {}, t.emit)).toEqual({
      files: 2,
      bytes: 12,
      archivedKeys: ["shared/u1/video/b"],
    });
    const session = sts
      .commandCalls(AssumeRoleCommand)
      .map((c) => c.args[0].input)
      .find((i) => i.RoleArn?.endsWith(CDS_ROLE));
    expect(session?.RoleSessionName).toMatch(/^starkeep-move-objects-\d+$/);
    expect(policies.size).toBe(0);
  });
});

describe("move-objects", () => {
  it("cancels the uploads in progress, copies the files, and says both (CLOUD-SETUP-223)", async () => {
    bucket.put("shared/u1/image/a");
    for (const id of ["1", "2"])
      bucket.uploads.set(id, { key: `shared/u1/video/${id}`, input: {} });
    const t = context();
    expect(await moveObjectsOp(t.ctx, {}, t.emit)).toEqual({
      cancelledUploads: 2,
      copied: 1,
      bytes: 10,
    });
    expect(t.progress()).toBe(
      "Cancelled 2 uploads in progress. Devices send them again after the upgrade.\n" +
        "Copied 1 file to common-data/.",
    );
    expect(bucket.uploads.size).toBe(0);
    expect(bucket.keys()).toEqual(["common-data/u1/image/a", "shared/u1/image/a"]);
    expect(policies.size).toBe(0);
  });

  it("as the catch-up copy, speaks only when it copied something", async () => {
    bucket.put("shared/u1/image/a");
    const first = context();
    await moveObjectsOp(first.ctx, { catchUp: true }, first.emit);
    expect(first.progress()).toBe("Copied 1 file to common-data/.");
    const second = context();
    await moveObjectsOp(second.ctx, { catchUp: true }, second.emit);
    expect(second.progress()).toBe("");
  });

  it("makes room for its policy when a failed install left its own", async () => {
    policies.set("temp-install-cloud-data-server", "{}");
    onS3 = () => expect([...policies.keys()]).toEqual([MOVE_POLICY]);
    const t = context();
    await moveObjectsOp(t.ctx, {}, t.emit);
    expect(bucket.sent.length).toBeGreaterThan(0);
  });

  it("detaches its policy when a copy fails, and passes the failure on", async () => {
    bucket.put("shared/u1/video/a", { storageClass: "GLACIER" });
    const t = context();
    await expect(moveObjectsOp(t.ctx, {}, t.emit)).rejects.toMatchObject({
      name: "InvalidObjectState",
    });
    expect(policies.size).toBe(0);
  });
});

describe("clean-up-old-layout", () => {
  it("copies what arrived late, deletes the originals, then records the cleanup", async () => {
    const day = (iso: string) => ({ lastModified: new Date(iso) });
    bucket.put("shared/u1/image/moved", day("2026-12-01T00:00:00Z"));
    bucket.put("common-data/u1/image/moved");
    bucket.put("shared/u1/image/deleted-since", day("2026-12-01T00:00:00Z"));
    bucket.put("shared/u1/image/late", day("2026-12-11T14:00:00Z"));
    const db = database();
    onS3 = () => expect(db.recorded).toEqual([]);
    const t = context(db.overrides);
    expect(await cleanUpOldLayoutOp(t.ctx, { confirmed: true }, t.emit)).toEqual({
      deleted: 3,
      copied: 1,
      withoutCopy: 1,
    });
    expect(bucket.keys()).toEqual(["common-data/u1/image/late", "common-data/u1/image/moved"]);
    expect(db.recorded).toEqual(["0002_common_data"]);
    expect(t.progress()).toBe("Deleted 3 files under shared/. 1 file had no copy.");
  });

  it("copies an older original whose copy is gone while a record names it", async () => {
    bucket.put("shared/u1/image/lost");
    const t = context(database({ inUse: ["common-data/u1/image/lost"] }).overrides);
    expect(await cleanUpOldLayoutOp(t.ctx, { confirmed: true }, t.emit)).toEqual({
      deleted: 1,
      copied: 1,
      withoutCopy: 0,
    });
    expect(bucket.keys()).toEqual(["common-data/u1/image/lost"]);
    expect(t.progress()).toBe("Deleted 1 file under shared/.");
  });

  it("refuses once the ledger holds the cleanup, so a new database beside kept files deletes none", async () => {
    bucket.put("shared/u1/image/only-copy");
    const db = database({ cleanedUp: true });
    const t = context(db.overrides);
    for (const run of [
      () => cleanUpOldLayoutOp(t.ctx, { confirmed: true }, t.emit),
      () => surveyOldLayoutOp(t.ctx, { forCleanUp: true }, t.emit),
    ]) {
      await expect(run()).rejects.toMatchObject({
        code: "REFUSED",
        message:
          "Nothing to clean up: the cloud never held the old layout, or the cleanup already ran.",
      });
    }
    expect(bucket.keys()).toEqual(["shared/u1/image/only-copy"]);
    expect(db.recorded).toEqual([]);
  });

  it("tells the survey before it how many originals have no copy, and deletes nothing", async () => {
    bucket.put("shared/u1/image/moved");
    bucket.put("common-data/u1/image/moved");
    for (const name of ["gone", "lost"]) bucket.put(`shared/u1/image/${name}`);
    const t = context(database({ inUse: ["common-data/u1/image/lost"] }).overrides);
    expect(await surveyOldLayoutOp(t.ctx, { forCleanUp: true }, t.emit)).toEqual({
      files: 3,
      bytes: 30,
      archivedKeys: [],
      withoutCopy: 1,
    });
    expect(bucket.keys()).toHaveLength(4);
  });

  it.each([
    ["the upgrade has not run", { finishedAt: null }],
    ["the update has not finished", { upgrading: true }],
  ])("refuses while %s, and deletes nothing (CLOUD-SETUP-225)", async (_, over) => {
    bucket.put("shared/u1/image/a");
    const db = database(over);
    const t = context(db.overrides);
    await expect(cleanUpOldLayoutOp(t.ctx, { confirmed: true }, t.emit)).rejects.toMatchObject({
      code: "REFUSED",
      message:
        "Nothing to clean up yet: the cloud has not finished the move to the common data layout.",
    });
    expect(bucket.keys()).toEqual(["shared/u1/image/a"]);
    expect(db.recorded).toEqual([]);
  });

  it("refuses without a confirmation", async () => {
    const t = context(database().overrides);
    await expect(cleanUpOldLayoutOp(t.ctx, {}, t.emit)).rejects.toEqual(withCode("NOT_CONFIRMED"));
  });
});

describe("withOldLayoutAccess", () => {
  it("names the policy it left behind when Manager's session ended too, beside the first failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const manager = vi
      .fn()
      .mockResolvedValueOnce({ accessKeyId: "A", secretAccessKey: "S", sessionToken: "T" })
      .mockRejectedValue(new Error("Sign in again."));
    await expect(
      withOldLayoutAccess(
        {
          stackPrefix: "sktest",
          region: "us-east-2",
          accountId: "111111111111",
          filesBucket: INSTALLED_CONFIG.s3Bucket,
          work: "move",
          manager,
        },
        async () => {
          throw new Error("The copy failed.");
        },
      ),
    ).rejects.toThrow("The copy failed.");
    expect(policies.has(MOVE_POLICY)).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      `Could not detach ${MOVE_POLICY} on ${CDS_ROLE}: Sign in again. ` +
        "The next move, cleanup or install of the cloud data server removes it.",
    );
  });
});

describe("refresh-app-roles", () => {
  /** The registry's rows in the schema a cloud holds before or after the migration. */
  const registry =
    (schema: "shared" | "platform", rows: Record<string, unknown>[]): SqlRunner =>
    async (text) => {
      if (text.includes("information_schema")) return { rows: [{ table_schema: schema }] };
      if (text.includes(`FROM ${schema}.app_registry`)) return { rows };
      throw new Error(`unexpected statement: ${text}`);
    };
  const manifest = (over: Record<string, unknown>) =>
    JSON.stringify({ infraRequirements: { fileAccess: [], fileAccessAll: false, ...over } });
  const photos = manifest({
    fileAccess: [
      { types: ["image/jpeg"], access: "readwrite", metadataWrite: true, rationale: "t" },
    ],
  });

  it.each(["shared", "platform"] as const)(
    "puts each app's policy again from the registry in %s, Drive's included (SHARED-218)",
    async (schema) => {
      const t = context({
        installerSql: registry(schema, [
          { app_id: "photos", manifest: photos },
          { app_id: "starkeep-drive", manifest: manifest({ fileAccessAll: true }) },
          { app_id: "cloud-data-server", manifest: manifest({}) },
        ]),
      });
      expect(await refreshAppRolesOp(t.ctx, {}, t.emit)).toEqual({
        refreshed: ["photos", "starkeep-drive"],
        needReinstall: [],
      });
      const puts = iam.commandCalls(PutRolePolicyCommand).map((c) => c.args[0].input);
      expect(puts.map((p) => [p.RoleName, p.PolicyName])).toEqual([
        ["sktest-app-photos-role", "runtime"],
        ["sktest-app-starkeep-drive-role", "runtime"],
      ]);
      expect(puts[0]!.PolicyDocument).toContain(
        "/common-data/${aws:PrincipalTag/starkeep:userId}/image/",
      );
      expect(puts[0]!.PolicyDocument).not.toContain("/shared/");
    },
  );

  it("names an app it cannot refresh, and goes on with the others", async () => {
    iam
      .on(PutRolePolicyCommand, { RoleName: "sktest-app-gone-role" })
      .rejects(new NoSuchEntityException({ message: "gone", $metadata: {} }));
    const t = context({
      installerSql: registry("shared", [
        { app_id: "gone", manifest: photos },
        { app_id: "old", manifest: null },
        { app_id: "photos", manifest: photos },
      ]),
    });
    expect(await refreshAppRolesOp(t.ctx, {}, t.emit)).toEqual({
      refreshed: ["photos"],
      needReinstall: ["gone", "old"],
    });
    expect(t.progress()).toBe(
      "gone cannot open files until you install it again.\n" +
        "old cannot open files until you install it again.",
    );
  });
});
