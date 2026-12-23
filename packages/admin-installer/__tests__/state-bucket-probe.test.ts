/**
 * Pulumi reads its state from S3 with no retry, so the installer waits until
 * IAM lets the install's session read an object there (STA-481). The S3
 * stand-in refuses `GetObject` a number of times while it already allows the
 * list and the bucket setting, as a tier-3 run met it.
 *
 * Fake timers run the retry's backoff without real delay.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  GetBucketAccelerateConfigurationCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const pulumi = vi.hoisted(() => {
  const stack = {
    setConfig: async () => {},
    refresh: async () => {},
    up: async () => ({ outputs: {} }),
    destroy: async () => {},
    workspace: { removeStack: async () => {} },
  };
  return { start: vi.fn(async () => stack) };
});

vi.mock("@pulumi/pulumi/automation/index.js", () => ({
  PulumiCommand: { get: async () => ({}) },
  LocalWorkspace: { createOrSelectStack: pulumi.start, selectStack: pulumi.start },
}));

import { pulumiDestroyInline, pulumiUpInline } from "../src/compute-stack";

const s3 = mockClient(S3Client);
const ssm = mockClient(SSMClient);

const BUCKET = "starkeep-pulumi-state-111122223333-us-east-1";
const EXISTING = ".pulumi/backups/starkeep-builtins/state.json";

const run = {
  stackName: "starkeep-app-dice",
  projectName: "starkeep-apps",
  pulumiStateBucket: BUCKET,
  region: "us-east-1",
  stackPrefix: "starkeep",
  awsCreds: {
    accessKeyId: "AK",
    secretAccessKey: "SK",
    sessionToken: "ST",
    expiration: new Date(Date.now() + 3600 * 1000),
  },
};
const up = () => pulumiUpInline({ ...run, program: async () => {} });
const destroy = () => pulumiDestroyInline(run);

const s3Error = (name: string) => Object.assign(new Error(name), { name });

/** Answer the reads in order; the last answer repeats. */
function answerReads(...answers: Array<"denied" | "missing" | "ok">): void {
  let call = 0;
  s3.on(GetObjectCommand).callsFake(() => {
    // Pulumi must not start while a read has yet to be allowed.
    expect(pulumi.start).not.toHaveBeenCalled();
    const answer = answers[Math.min(call++, answers.length - 1)];
    if (answer === "denied") throw s3Error("AccessDenied");
    if (answer === "missing") throw s3Error("NoSuchKey");
    return {};
  });
}

async function settle(operation: () => Promise<unknown>): Promise<unknown> {
  const outcome = operation().then(
    () => "done",
    (err: unknown) => err,
  );
  await vi.runAllTimersAsync();
  return outcome;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "log").mockImplementation(() => {});
  pulumi.start.mockClear();
  s3.reset();
  ssm.reset();
  ssm.on(GetParameterCommand).resolves({ Parameter: { Value: "passphrase" } });
  s3.on(ListObjectsV2Command).resolves({ Contents: [{ Key: EXISTING }] });
  s3.on(GetBucketAccelerateConfigurationCommand).resolves({});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// APP-LIFE-501
describe("the wait for the right to read Pulumi's state (STA-481)", () => {
  it("starts an install's Pulumi run only once S3 allows the read of an object that exists", async () => {
    answerReads("denied", "denied", "ok");
    expect(await settle(up)).toBe("done");
    const reads = s3.commandCalls(GetObjectCommand).map((c) => c.args[0].input);
    expect(reads).toEqual(Array(3).fill({ Bucket: BUCKET, Key: EXISTING }));
    expect(pulumi.start).toHaveBeenCalledTimes(1);
  });

  it("starts an uninstall's Pulumi run only once S3 allows the read", async () => {
    answerReads("denied", "ok");
    expect(await settle(destroy)).toBe("done");
    expect(s3.commandCalls(GetObjectCommand)).toHaveLength(2);
    expect(pulumi.start).toHaveBeenCalledTimes(1);
  });

  it("goes on at once when the bucket holds no state yet", async () => {
    s3.on(ListObjectsV2Command).resolves({});
    answerReads("missing");
    expect(await settle(up)).toBe("done");
    expect(s3.commandCalls(GetObjectCommand)).toHaveLength(1);
    expect(pulumi.start).toHaveBeenCalledTimes(1);
  });

  it("tells a refusal from a missing object in a bucket that holds no state yet", async () => {
    s3.on(ListObjectsV2Command).resolves({});
    answerReads("denied", "missing");
    expect(await settle(up)).toBe("done");
    expect(s3.commandCalls(GetObjectCommand)).toHaveLength(2);
  });

  it("gives up with S3's refusal, and never starts Pulumi, when the right does not arrive", async () => {
    answerReads("denied");
    expect(await settle(up)).toMatchObject({ name: "AccessDenied" });
    expect(pulumi.start).not.toHaveBeenCalled();
  });
});
