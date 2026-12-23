/**
 * An app's signed calls against stand-in AWS services, for the suites that
 * drive the real database connection code (STA-492).
 */
import { mockClient } from "aws-sdk-client-mock";
import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { HeadBucketCommand, HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { signRequest } from "@starkeep/app-client";
import type { APIGatewayEvent, LambdaContext } from "../src/handler-utils.js";

const HMAC_SECRET = "test-app-secret";

export const context: LambdaContext = {
  invokedFunctionArn: "arn:aws:lambda:us-east-1:123456789012:function:teststack-cds",
};

/** Set the function's environment. `AURORA_ENDPOINT` names no host, so each suite redirects `pg`. */
export function setCloudEnv(): void {
  process.env.STACK_PREFIX = "teststack";
  process.env.AURORA_ENDPOINT = "aurora.invalid";
  process.env.S3_BUCKET = "fake-bucket";
  process.env.AWS_REGION = "us-east-1";
}

/** Every app has a role session and a secret, and the bucket answers. */
export function standInAws() {
  const s3 = mockClient(S3Client);
  s3.on(HeadBucketCommand).resolves({});
  s3.on(HeadObjectCommand).resolves({});
  mockClient(STSClient)
    .on(AssumeRoleCommand)
    .callsFake(async () => ({
      Credentials: {
        AccessKeyId: "AKIAFAKE",
        SecretAccessKey: "fake-secret",
        SessionToken: "fake-session",
        Expiration: new Date(Date.now() + 900_000),
      },
    }));
  mockClient(SSMClient)
    .on(GetParameterCommand)
    .resolves({ Parameter: { Value: JSON.stringify({ hmacSecret: HMAC_SECRET }) } });
  return { s3 };
}

export function appCall(
  appId: string,
  method: string,
  path: string,
  userToken: string,
  body?: object,
): APIGatewayEvent {
  const text = body === undefined ? undefined : JSON.stringify(body);
  return {
    rawPath: `/apps/${appId}${path}`,
    requestContext: { http: { method } },
    headers: {
      "X-Starkeep-User-Token": userToken,
      ...signRequest({
        appId,
        hmacSecret: HMAC_SECRET,
        method,
        path,
        ...(text === undefined ? {} : { body: text }),
      }),
    },
    ...(text === undefined ? {} : { body: text }),
  };
}
