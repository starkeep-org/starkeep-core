/**
 * The bootstrap stack's version, as an admin's sign-in reads it through
 * Manager, and the refusal of a stack older than this checkout needs (STA-295).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, ParameterNotFound, SSMClient } from "@aws-sdk/client-ssm";
import {
  bootstrapVersionRefusal,
  readBootstrapVersion,
  REQUIRED_BOOTSTRAP_VERSION,
} from "../src/bootstrap-version";

const ssm = mockClient(SSMClient);
const opts = {
  stackPrefix: "sk",
  region: "us-east-2",
  awsCreds: {
    accessKeyId: "A",
    secretAccessKey: "S",
    sessionToken: "T",
    expiration: new Date(),
  },
};

beforeEach(() => ssm.reset());

describe("the stack's version", () => {
  it("comes from the parameter the stack owns", async () => {
    ssm.on(GetParameterCommand).resolves({ Parameter: { Value: "2" } });
    expect(await readBootstrapVersion(opts)).toBe(2);
    expect(ssm.commandCalls(GetParameterCommand)[0]!.args[0].input).toEqual({
      Name: "/sk/platform/bootstrap-version",
    });
  });

  it("counts a stack from before version numbers as 0", async () => {
    ssm
      .on(GetParameterCommand)
      .rejects(new ParameterNotFound({ message: "missing", $metadata: {} }));
    expect(await readBootstrapVersion(opts)).toBe(0);
  });

  it("reports a read that fails instead of guessing a version", async () => {
    ssm.on(GetParameterCommand).rejects(new Error("AccessDenied"));
    await expect(readBootstrapVersion(opts)).rejects.toThrow("AccessDenied");
    ssm.on(GetParameterCommand).resolves({ Parameter: { Value: "two" } });
    await expect(readBootstrapVersion(opts)).rejects.toThrow("/sk/platform/bootstrap-version");
  });
});

describe("the version this checkout needs", () => {
  it("is the first one whose boundaries allow common-data/", () => {
    expect(REQUIRED_BOOTSTRAP_VERSION).toBe(1);
    expect(bootstrapVersionRefusal(1)).toBeNull();
    expect(bootstrapVersionRefusal(2)).toBeNull();
    expect(bootstrapVersionRefusal(0)).toBe(
      "The bootstrap stack is at version 0, and this checkout needs version 1. Run `starkeep update --platform --bootstrap`.",
    );
  });

  it("names both versions in the refusal (CLOUD-SETUP-217)", () => {
    expect(bootstrapVersionRefusal(1, 2)).toBe(
      "The bootstrap stack is at version 1, and this checkout needs version 2. Run `starkeep update --platform --bootstrap`.",
    );
  });
});
