/**
 * Pulumi reads its state from S3 with no retry, so the installer waits until
 * IAM lets the install's session read an object there (STA-481). The S3
 * stand-in refuses `GetObject` a number of times while it already allows the
 * list and the bucket setting.
 *
 * Fake timers run the retry's backoff without real delay.
 */
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  GetBucketAccelerateConfigurationCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

const pulumi = vi.hoisted(() => {
  const destroy = vi.fn(async () => {});
  const removeStack = vi.fn(async () => {});
  const exportStack = vi.fn(async () => ({ deployment: {} }));
  const up = vi.fn(async () => ({ outputs: {} }));
  const cancel = vi.fn(async () => {});
  const stack = {
    setConfig: async () => {},
    refresh: async () => {},
    exportStack,
    up,
    destroy,
    cancel,
    workspace: { removeStack },
  };
  return { start: vi.fn(async () => stack), destroy, cancel, removeStack, exportStack, up };
});

vi.mock("@pulumi/pulumi/automation/index.js", () => ({
  PulumiCommand: { get: async () => ({}) },
  LocalWorkspace: { createOrSelectStack: pulumi.start, selectStack: pulumi.start },
  StackNotFoundError: class extends Error {},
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

/** S3 allows the installer's own reads, whatever it then answers Pulumi. */
function answerReadsAlways(): void {
  s3.on(GetObjectCommand).resolves({});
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
  for (const call of Object.values(pulumi)) call.mockClear();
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

/**
 * What Pulumi's command reports when AWS refuses it. S3's refusal of the state
 * names no "AccessDenied", and a resource's refusal does.
 */
const STATE_REFUSED = new Error(
  "code: -2\n stderr: Command failed with exit code 1: pulumi stack select\n" +
    'error: failed to load checkpoint: blob (key ".pulumi/stacks/starkeep-apps/starkeep-app-dice.json") ' +
    "(code=Unknown): Forbidden: Forbidden\n\tstatus code: 403, request id: 92DH",
);
const ROUTE_REFUSED = new Error(
  "code: -2\n stderr: deleting API Gateway v2 Route (q3zyjw7): operation error ApiGatewayV2: DeleteRoute, " +
    "https response error StatusCode: 403, AccessDeniedException: User is not authorized to perform: apigateway:DELETE",
);

// APP-LIFE-512. The rights of the install that ended a moment before still
// answer the installer's own reads, and lapse before the uninstall's arrive.
describe("Pulumi's work while AWS changes the installer's rights (STA-481)", () => {
  beforeEach(() => answerReadsAlways());

  it("opens the stack again after S3 refused its state, and then removes it", async () => {
    pulumi.start.mockRejectedValueOnce(STATE_REFUSED).mockRejectedValueOnce(STATE_REFUSED);
    expect(await settle(destroy)).toBe("done");
    expect(pulumi.start).toHaveBeenCalledTimes(3);
    expect(pulumi.destroy).toHaveBeenCalledTimes(1);
    expect(pulumi.removeStack).toHaveBeenCalledTimes(1);
    // Before its own first run, a lock on the state belongs to somebody else.
    expect(pulumi.cancel).not.toHaveBeenCalled();
  });

  it("goes on with a teardown that AWS refused midway", async () => {
    pulumi.destroy.mockRejectedValueOnce(ROUTE_REFUSED);
    pulumi.removeStack.mockRejectedValueOnce(STATE_REFUSED);
    expect(await settle(destroy)).toBe("done");
    expect(pulumi.destroy).toHaveBeenCalledTimes(3);
    expect(pulumi.removeStack).toHaveBeenCalledTimes(2);
  });

  it("opens an install's stack again after S3 refused its state", async () => {
    pulumi.start.mockRejectedValueOnce(STATE_REFUSED);
    pulumi.exportStack.mockRejectedValueOnce(STATE_REFUSED);
    const preflight = vi.fn(async () => {});
    expect(await settle(() => pulumiUpInline({ ...run, program: async () => {}, preflight }))).toBe(
      "done",
    );
    expect(pulumi.start).toHaveBeenCalledTimes(3);
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(pulumi.up).toHaveBeenCalledTimes(1);
  });

  it("fails with AWS's refusal within seven minutes when the right never arrives", async () => {
    const opens = pulumi.start.getMockImplementation()!;
    pulumi.start.mockRejectedValue(STATE_REFUSED);
    onTestFinished(() => void pulumi.start.mockImplementation(opens));
    const start = Date.now();
    const outcome = (await settle(destroy)) as Error;
    expect(outcome.message).toMatch(/^Pulumi could not open the stack starkeep-app-dice\b/);
    expect(outcome.message).toContain("status code: 403");
    expect(Date.now() - start).toBeLessThanOrEqual(7 * 60_000);
  });

  it("says that a part may be left when AWS goes on refusing a teardown that began", async () => {
    const opens = pulumi.start.getMockImplementation()!;
    onTestFinished(() => void pulumi.start.mockImplementation(opens));
    pulumi.destroy.mockImplementationOnce(async () => {
      pulumi.start.mockRejectedValue(STATE_REFUSED);
      throw ROUTE_REFUSED;
    });
    const { message } = (await settle(destroy)) as Error;
    expect(message).toMatch(
      /^Pulumi could not finish removing the stack starkeep-app-dice\. Run the uninstall again to finish it\./,
    );
    expect(message).toContain("status code: 403");
  });

  it("stops at once on any other failure", async () => {
    pulumi.destroy.mockRejectedValueOnce(new Error("the stack is currently locked by 1 lock(s)"));
    expect(await settle(destroy)).toMatchObject({ message: expect.stringContaining("locked") });
    expect(pulumi.destroy).toHaveBeenCalledTimes(1);
  });
});
