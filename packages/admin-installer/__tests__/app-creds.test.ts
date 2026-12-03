/**
 * An app's HMAC secret in SSM: created once at cloud install, never rotated by
 * a reinstall. And the CloudFront signing config, which the broker reads to
 * keep a visit's sign-in and signed URLs on the host the visit used. And the
 * uninstall's sweep of an app's credential vault.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { mockClient } from "aws-sdk-client-mock";
import {
  SSMClient,
  DeleteParameterCommand,
  DescribeParametersCommand,
  GetParameterCommand,
  ParameterAlreadyExists,
  ParameterNotFound,
  PutParameterCommand,
} from "@aws-sdk/client-ssm";
import {
  deleteAppVault,
  deleteSigningParameters,
  ensureAppCredsParameter,
  getCloudFrontOriginParameter,
  putCloudFrontOriginParameter,
  putCloudFrontSigningParameter,
} from "../src/app-creds.js";

const ssm = mockClient(SSMClient);
const awsCreds = {
  accessKeyId: "A",
  secretAccessKey: "S",
  sessionToken: "T",
  expiration: new Date(),
};
const base = { stackPrefix: "sk", appId: "photos", region: "us-east-2", awsCreds };

beforeEach(() => ssm.reset());

function putInputs() {
  return ssm.commandCalls(PutParameterCommand).map((c) => c.args[0].input);
}

describe("ensureAppCredsParameter", () => {
  it("creates a tagged SecureString holding a fresh secret, and says it created one", async () => {
    ssm.on(PutParameterCommand).resolves({});
    expect(await ensureAppCredsParameter(base)).toBe(true);

    const [input] = putInputs();
    expect(input).toMatchObject({
      Name: "/sk/app-creds/photos",
      Type: "SecureString",
      Tags: [
        { Key: "starkeep:appId", Value: "photos" },
        { Key: "starkeep:managed", Value: "true" },
      ],
    });
    // Create-only: an Overwrite would rotate a live secret.
    expect(input!.Overwrite).toBeUndefined();
    const value = JSON.parse(input!.Value!) as { appId: string; hmacSecret: string };
    expect(value.appId).toBe("photos");
    expect(value.hmacSecret).toMatch(/^[0-9a-f]{64}$/);
  });

  it("keeps an existing secret: no second put, and says it created nothing", async () => {
    ssm
      .on(PutParameterCommand)
      .rejects(new ParameterAlreadyExists({ message: "exists", $metadata: {} }));
    expect(await ensureAppCredsParameter(base)).toBe(false);
    expect(putInputs()).toHaveLength(1);
  });

  it("propagates any other failure", async () => {
    ssm.on(PutParameterCommand).rejects(new Error("AccessDenied"));
    await expect(ensureAppCredsParameter(base)).rejects.toThrow("AccessDenied");
  });

  it("mints a different secret on each create", async () => {
    ssm.on(PutParameterCommand).resolves({});
    await ensureAppCredsParameter(base);
    await ensureAppCredsParameter({ ...base, appId: "memo" });
    const [a, b] = putInputs().map(
      (i) => (JSON.parse(i.Value!) as { hmacSecret: string }).hmacSecret,
    );
    expect(a).not.toBe(b);
  });
});

describe("putCloudFrontSigningParameter", () => {
  const signing = {
    stackPrefix: "sk",
    keyPairId: "K1",
    domain: "photos.example.com",
    hosts: ["photos.example.com", "d1.cloudfront.net"],
    privateKey: "-----BEGIN PRIVATE KEY-----",
    region: "us-east-2",
    awsCreds,
  };

  it("stores every host the distribution answers on, beside the canonical domain", async () => {
    ssm.on(PutParameterCommand).resolves({});
    await putCloudFrontSigningParameter(signing);
    const [input] = putInputs();
    expect(input!.Name).toBe("/sk/app-creds/_cloudfront-signing");
    expect(JSON.parse(input!.Value!)).toEqual({
      keyPairId: "K1",
      domain: "photos.example.com",
      hosts: ["photos.example.com", "d1.cloudfront.net"],
      privateKey: "-----BEGIN PRIVATE KEY-----",
    });
  });

  it("carries the hosts into the overwrite of an existing parameter", async () => {
    ssm
      .on(PutParameterCommand)
      .rejectsOnce(new ParameterAlreadyExists({ message: "exists", $metadata: {} }))
      .resolves({});
    await putCloudFrontSigningParameter(signing);
    const overwrite = putInputs()[1]!;
    expect(overwrite.Overwrite).toBe(true);
    expect(JSON.parse(overwrite.Value!).hosts).toEqual(["photos.example.com", "d1.cloudfront.net"]);
  });
});

describe("deleteSigningParameters", () => {
  const opts = { stackPrefix: "sk", region: "us-east-2", awsCreds };

  it("deletes the CloudFront and the delegation signing keys", async () => {
    ssm.on(DeleteParameterCommand).resolves({});
    await deleteSigningParameters(opts);
    expect(ssm.commandCalls(DeleteParameterCommand).map((c) => c.args[0].input.Name)).toEqual([
      "/sk/app-creds/_cloudfront-signing",
      "/sk/app-creds/_delegation-signing",
      "/sk/app-creds/_cloudfront-origin",
    ]);
  });

  it("treats a key that is already gone as deleted, and still deletes the other", async () => {
    ssm
      .on(DeleteParameterCommand)
      .rejectsOnce(new ParameterNotFound({ message: "gone", $metadata: {} }))
      .resolves({});
    await deleteSigningParameters(opts);
    expect(ssm.commandCalls(DeleteParameterCommand)).toHaveLength(3);
  });
});

describe("the CloudFront origin secret (STA-95 PR 6)", () => {
  const opts = { stackPrefix: "sk", region: "us-east-2", awsCreds };

  it("writes a tagged SecureString beside the signing keys, and overwrites an existing one", async () => {
    ssm
      .on(PutParameterCommand)
      .rejectsOnce(new ParameterAlreadyExists({ message: "exists", $metadata: {} }))
      .resolves({});
    expect(await putCloudFrontOriginParameter({ ...opts, originSecret: "s3cret" })).toBe(
      "/sk/app-creds/_cloudfront-origin",
    );
    const [create, overwrite] = putInputs();
    expect(create).toMatchObject({
      Name: "/sk/app-creds/_cloudfront-origin",
      Type: "SecureString",
      Tags: [
        { Key: "starkeep:appId", Value: "cloud-data-server" },
        { Key: "starkeep:managed", Value: "true" },
      ],
    });
    expect(JSON.parse(create!.Value!)).toEqual({ originSecret: "s3cret" });
    expect(overwrite).toMatchObject({ Name: "/sk/app-creds/_cloudfront-origin", Overwrite: true });
  });

  it("reads the secret back, and answers null before a cloud data server install wrote it", async () => {
    ssm
      .on(GetParameterCommand)
      .resolvesOnce({ Parameter: { Value: JSON.stringify({ originSecret: "s3cret" }) } })
      .rejects(new ParameterNotFound({ message: "gone", $metadata: {} }));
    expect(await getCloudFrontOriginParameter(opts)).toBe("s3cret");
    expect(ssm.commandCalls(GetParameterCommand)[0]!.args[0].input).toEqual({
      Name: "/sk/app-creds/_cloudfront-origin",
      WithDecryption: true,
    });
    expect(await getCloudFrontOriginParameter(opts)).toBeNull();
  });
});

describe("deleteAppVault", () => {
  const opts = { stackPrefix: "sk", appId: "exercise", region: "us-east-2", awsCreds };

  it("lists the app's vault by path, names only, and deletes each secret across pages", async () => {
    ssm
      .on(DescribeParametersCommand)
      .resolvesOnce({
        Parameters: [
          { Name: "/sk/app-creds/_vault/exercise/u1/peloton" },
          { Name: "/sk/app-creds/_vault/exercise/u2/garmin" },
        ],
        NextToken: "n",
      })
      .resolvesOnce({
        Parameters: [
          { Name: "/sk/app-creds/_vault/exercise/u3/peloton" },
          // Never another app's, whatever the filter answers.
          { Name: "/sk/app-creds/_vault/exercise-two/u1/peloton" },
        ],
      });
    ssm.on(DeleteParameterCommand).resolves({});
    expect(await deleteAppVault(opts)).toBe(3);
    const describe = ssm.commandCalls(DescribeParametersCommand);
    expect(describe[0]!.args[0].input.ParameterFilters).toEqual([
      { Key: "Path", Option: "Recursive", Values: ["/sk/app-creds/_vault/exercise"] },
    ]);
    expect(describe[1]!.args[0].input.NextToken).toBe("n");
    expect(ssm.commandCalls(DeleteParameterCommand).map((c) => c.args[0].input.Name)).toEqual([
      "/sk/app-creds/_vault/exercise/u1/peloton",
      "/sk/app-creds/_vault/exercise/u2/garmin",
      "/sk/app-creds/_vault/exercise/u3/peloton",
    ]);
    // Manager never reads a value.
    expect(ssm.commandCalls(GetParameterCommand)).toHaveLength(0);
  });

  it("finishes a sweep that an earlier run started", async () => {
    ssm.on(DescribeParametersCommand).resolves({
      Parameters: [{ Name: "/sk/app-creds/_vault/exercise/u1/peloton" }],
    });
    ssm
      .on(DeleteParameterCommand)
      .rejects(new ParameterNotFound({ message: "gone", $metadata: {} }));
    expect(await deleteAppVault(opts)).toBe(0);
  });
});
