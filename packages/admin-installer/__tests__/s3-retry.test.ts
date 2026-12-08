/**
 * Regression: the app's first S3 write (putAppKeepFile) runs on the assumed
 * session of a *just-created* IAM role, so it can transiently fail
 * `InvalidAccessKeyId` until the new principal converges globally. It must
 * retry that (it previously had no retry wrapper at all, so a cold role failed
 * the whole install on the keep-file PutObject), while still surfacing genuine
 * non-retryable errors immediately.
 *
 * A session minted right after the role was deleted and created again under
 * the same name can stay refused for good (STA-307), so a refused session is
 * replaced, not retried. The S3 stand-in answers by the client's access key.
 *
 * setTimeout is stubbed to fire immediately so the backoff loop doesn't add
 * real wall-clock delay to the test.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const send = vi.fn();

vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class {
    constructor(private readonly config: { credentials: { accessKeyId: string } }) {}
    send = (command: unknown) => send(command, this.config.credentials.accessKeyId);
  },
  PutObjectCommand: class {
    constructor(public input: unknown) {}
  },
  ListObjectsV2Command: class {
    constructor(public input: unknown) {}
  },
  DeleteObjectsCommand: class {
    constructor(public input: unknown) {}
  },
}));

import { deleteAppArtifactsObjects, deleteAppFilesObjects, putAppKeepFile } from "../src/s3";

function session(accessKeyId: string) {
  return {
    accessKeyId,
    secretAccessKey: `SK-${accessKeyId}`,
    sessionToken: `ST-${accessKeyId}`,
    expiration: new Date(Date.now() + 3600 * 1000),
  };
}

const appCreds = async () => session("AK");

/** An opener that hands out a new session per call, and the keys it handed out. */
function sessions() {
  const opened: string[] = [];
  const open = async () => {
    const key = `AK${opened.length + 1}`;
    opened.push(key);
    return session(key);
  };
  return { opened, open };
}

/** S3 refuses every call signed with one of `refusedKeys`, as for a session of the deleted role. */
function refuseSessions(...refusedKeys: string[]) {
  send.mockImplementation(async (_command: unknown, accessKeyId: string) => {
    if (refusedKeys.includes(accessKeyId)) throw invalidAccessKeyId();
    return { Contents: [], IsTruncated: false };
  });
}

function invalidAccessKeyId(): Error {
  // Shape the AWS SDK throws for a not-yet-recognized principal.
  const err = new Error("The AWS Access Key Id you provided does not exist in our records.");
  err.name = "InvalidAccessKeyId";
  return err;
}

beforeEach(() => {
  send.mockReset();
  // Collapse the retry backoff so the test runs instantly.
  vi.stubGlobal("setTimeout", (fn: () => void) => {
    fn();
    return 0 as unknown as NodeJS.Timeout;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("putAppKeepFile", () => {
  it("retries the keep-file PutObject through the fresh-role InvalidAccessKeyId window", async () => {
    // Fresh-role window: two rejections, then S3 recognizes the principal.
    send
      .mockRejectedValueOnce(invalidAccessKeyId())
      .mockRejectedValueOnce(invalidAccessKeyId())
      .mockResolvedValueOnce({});

    await expect(
      putAppKeepFile("starkeep", "photos", "starkeep-files-x", "us-east-1", appCreds),
    ).resolves.toBeUndefined();

    expect(send).toHaveBeenCalledTimes(3);
    const cmd = send.mock.calls[0][0] as { input: { Bucket: string; Key: string } };
    expect(cmd.input).toMatchObject({
      Bucket: "starkeep-files-x",
      Key: "apps/photos/.keep",
    });
  });

  it("keeps waiting through a socket error that lands inside the propagation window", async () => {
    // Observed on a Tier-3 uninstall: AccessDenied while the temp policy
    // propagated, then a local `read EADDRNOTAVAIL`, which ended the wait.
    const socketErr = Object.assign(new Error("read EADDRNOTAVAIL"), {
      code: "EADDRNOTAVAIL",
    });
    const denied = Object.assign(new Error("Access Denied"), { name: "AccessDenied" });
    send
      .mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(socketErr)
      .mockRejectedValueOnce(denied)
      .mockResolvedValueOnce({});

    await expect(
      putAppKeepFile("starkeep", "photos", "starkeep-files-x", "us-east-1", appCreds),
    ).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(4);
  });

  it("does not retry a genuine non-transient error", async () => {
    const err = new Error("The specified bucket does not exist");
    err.name = "NoSuchBucket";
    send.mockRejectedValue(err);

    await expect(
      putAppKeepFile("starkeep", "photos", "starkeep-files-x", "us-east-1", appCreds),
    ).rejects.toThrow(/does not exist/);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("a session S3 keeps refusing after the app's role was recreated (STA-307)", () => {
  it("deletes the kept files on a new session when S3 keeps refusing the first one (APP-LIFE-318)", async () => {
    refuseSessions("AK1");
    const { opened, open } = sessions();

    await expect(
      deleteAppFilesObjects("notes", "starkeep-files-x", "us-east-1", open),
    ).resolves.toBeUndefined();

    expect(opened).toEqual(["AK1", "AK2"]);
    const listed = send.mock.calls.filter(([, key]) => key === "AK2");
    expect(listed[0][0]).toMatchObject({
      input: { Bucket: "starkeep-files-x", Prefix: "apps/notes/" },
    });
  });

  it("writes the keep file on a new session when S3 keeps refusing the first one (APP-LIFE-318)", async () => {
    refuseSessions("AK1");
    const { opened, open } = sessions();

    await expect(
      putAppKeepFile("starkeep", "notes", "starkeep-files-x", "us-east-1", open),
    ).resolves.toBeUndefined();
    expect(opened).toEqual(["AK1", "AK2"]);
  });

  it("assumes the role again inside the same budget when STS denies the first assume", async () => {
    refuseSessions();
    const { opened, open } = sessions();
    let denials = 1;
    const deniedOnce = async () => {
      if (denials-- > 0) {
        throw Object.assign(new Error("User: x is not authorized to perform: sts:AssumeRole"), {
          name: "AccessDenied",
        });
      }
      return open();
    };

    await expect(
      deleteAppFilesObjects("notes", "starkeep-files-x", "us-east-1", deniedOnce),
    ).resolves.toBeUndefined();
    expect(opened).toEqual(["AK1"]);
  });

  // Tier 3 decides whether a session refused at once can still pass later.
  // The run's log must show, per attempt, the error S3 gave and that the next
  // attempt took a new session.
  it("logs each refused attempt's error code and the new session it takes next", async () => {
    refuseSessions("AK1", "AK2");
    const { open } = sessions();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await deleteAppFilesObjects("notes", "starkeep-files-x", "us-east-1", open);
      const lines = log.mock.calls.map((args) => String(args[0]));
      const label = "delete starkeep-files-x/apps/notes/";
      for (const attempt of [1, 2]) {
        expect(lines).toContainEqual(
          expect.stringContaining(`${label}: attempt ${attempt} AccessDenied (InvalidAccessKeyId)`),
        );
      }
      expect(
        lines.filter((line) => line.includes(`${label}: dropped the refused session`)),
      ).toHaveLength(2);
      expect(lines).toContainEqual(expect.stringContaining(`${label}: succeeded on attempt 3`));
    } finally {
      log.mockRestore();
    }
  });

  it("gives up within the budget when every session is refused", async () => {
    send.mockRejectedValue(invalidAccessKeyId());
    const { opened, open } = sessions();

    await expect(
      deleteAppFilesObjects("notes", "starkeep-files-x", "us-east-1", open),
    ).rejects.toThrow(/does not exist in our records/);
    expect(opened).toHaveLength(30);
  });
});

describe("deleteAppArtifactsObjects while IAM propagates the temp uninstall policy (STA-312)", () => {
  function accessDenied(): Error {
    return Object.assign(new Error("Access Denied"), { name: "AccessDenied" });
  }

  it("deletes the bundle when S3 refuses the first calls", async () => {
    send
      .mockRejectedValueOnce(accessDenied())
      .mockRejectedValueOnce(accessDenied())
      .mockResolvedValueOnce({
        Contents: [{ Key: "apps/probe-site/latest/dist.zip" }],
        IsTruncated: false,
      })
      .mockResolvedValueOnce({});
    const { open } = sessions();

    await expect(
      deleteAppArtifactsObjects("probe-site", "starkeep-artifacts-x", "us-east-1", open),
    ).resolves.toBeUndefined();

    expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
      input: {
        Bucket: "starkeep-artifacts-x",
        Delete: { Objects: [{ Key: "apps/probe-site/latest/dist.zip" }] },
      },
    });
  });

  it("takes a new install-infra session after each refusal", async () => {
    send.mockImplementation(async (_command: unknown, accessKeyId: string) => {
      if (accessKeyId === "AK1") throw accessDenied();
      return { Contents: [], IsTruncated: false };
    });
    const { opened, open } = sessions();

    await expect(
      deleteAppArtifactsObjects("probe-site", "starkeep-artifacts-x", "us-east-1", open),
    ).resolves.toBeUndefined();

    expect(opened).toEqual(["AK1", "AK2"]);
    const listed = send.mock.calls.filter(([, key]) => key === "AK2");
    expect(listed[0][0]).toMatchObject({
      input: { Bucket: "starkeep-artifacts-x", Prefix: "apps/probe-site/" },
    });
  });

  // A grant that never arrives is a policy defect, not propagation: the
  // uninstall must stop with S3's refusal once the budget is spent.
  it("fails with S3's refusal after 30 sessions when S3 refuses every one", async () => {
    send.mockRejectedValue(accessDenied());
    const { opened, open } = sessions();

    await expect(
      deleteAppArtifactsObjects("probe-site", "starkeep-artifacts-x", "us-east-1", open),
    ).rejects.toThrow("Access Denied");
    expect(opened).toHaveLength(30);
  });
});
