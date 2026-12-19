/**
 * The push sync resources of the cloud data server's program (STA-353),
 * under Pulumi's runtime mocks.
 *
 * With the bootstrap's `push` capability the program builds the notice
 * authorizer's function and log group, the IoT custom authorizer named
 * `<prefix>-push` with token signing off, IoT's permission to invoke the
 * function, and the broker's notice environment. Without it the program
 * builds none of them, and the broker offers no notices (R28, SYNC-408).
 */
import { createHmac } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pulumi from "@pulumi/pulumi";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildCloudDataServerProgram } from "../src/builtin-programs/cloud-data-server-program";
import type { CloudDataServerProgramContext } from "../src/builtin-programs/cloud-data-server-program";
import { buildTempInstallInfraPolicy } from "../src/temp-policies";
import { unwrapSecrets } from "./pulumi-secrets";

interface CreatedResource {
  type: string;
  name: string;
  inputs: Record<string, unknown>;
}

const created: CreatedResource[] = [];
const calls: string[] = [];
const ENDPOINT = "a1b2c3-ats.iot.us-east-2.amazonaws.com";

pulumi.runtime.setMocks(
  {
    newResource(args: pulumi.runtime.MockResourceArgs) {
      created.push({ type: args.type, name: args.name, inputs: unwrapSecrets(args.inputs) });
      const extra: Record<string, unknown> = {};
      if (args.type.endsWith("apigatewayv2/api:Api")) {
        extra.apiEndpoint = "https://mockapi.execute-api.us-east-2.amazonaws.com";
      }
      if (args.type === "tls:index/privateKey:PrivateKey") {
        extra.privateKeyPem = `mock-private-key-${args.name}`;
        extra.publicKeyPem = `mock-public-key-${args.name}`;
      }
      if (args.type.endsWith("cloudfront/distribution:Distribution")) {
        extra.domainName = `${args.name}.cloudfront.net`;
      }
      return {
        id: `${args.name}-id`,
        state: { ...args.inputs, arn: `arn:fake:${args.name}`, ...extra },
      };
    },
    call(args: pulumi.runtime.MockCallArgs) {
      calls.push(args.token);
      if (args.token === "aws:iot/getEndpoint:getEndpoint") {
        return { ...args.inputs, endpointAddress: ENDPOINT };
      }
      return args.inputs;
    },
  },
  "starkeep-test-project",
  "starkeep-test-stack",
  false,
);

const distZipPath = mkdtempSync(join(tmpdir(), "cds-push-"));

function makeCtx(push: boolean): CloudDataServerProgramContext {
  return {
    stackPrefix: "starkeep",
    region: "us-east-2",
    accountId: "111122223333",
    appRoleArn: "arn:aws:iam::111122223333:role/starkeep-app-cloud-data-server-role",
    distZipPath,
    bundleHash: "abc123hash",
    userPoolId: "us-east-2_pool",
    cloudAppsUserPoolClientId: "client123",
    mobileAppsUserPoolClientId: "mobileclient789",
    connectorsUserPoolClientId: "connclient000",
    cognitoDomain: "teststack-123.auth.us-east-1.amazoncognito.com",
    deviceUserPoolClientId: "deviceclient456",
    ephemeral: true,
    costReport: false,
    push,
  };
}

async function build(push: boolean): Promise<void> {
  const outputs = await buildCloudDataServerProgram(makeCtx(push))();
  for (const value of Object.values(outputs)) {
    if (pulumi.Output.isInstance(value)) {
      await new Promise((resolve) => (value as pulumi.Output<unknown>).apply(resolve));
    }
  }
  for (let seen = -1; seen !== created.length; ) {
    seen = created.length;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const ofType = (suffix: string) => created.filter((r) => r.type.endsWith(suffix));
const fnNamed = (name: string) =>
  ofType("lambda/function:Function").find((r) => r.inputs.name === name);
const envOf = (fn: CreatedResource | undefined) =>
  (fn?.inputs.environment as { variables: Record<string, string> } | undefined)?.variables ?? {};
/** The gateway's route keys. */
const routeKeys = () => ofType("apigatewayv2/route:Route").map((r) => r.inputs.routeKey as string);
/** The bucket notification's entries that deliver object creation, in order. */
function createdObjectNotifications(): Array<{ prefix: unknown; suffix: unknown }> {
  const notifications = ofType("s3/bucketNotification:BucketNotification");
  expect(notifications).toHaveLength(1);
  const entries = notifications[0]!.inputs.lambdaFunctions as Array<{
    events: string[];
    filterPrefix?: string;
    filterSuffix?: string;
  }>;
  return entries
    .filter((e) => e.events.includes("s3:ObjectCreated:*"))
    .map((e) => ({ prefix: e.filterPrefix, suffix: e.filterSuffix }));
}
const TICKET_KEY = createHmac("sha256", "mock-private-key-starkeep-delegation-signing-key")
  .update("starkeep-push-ticket")
  .digest("base64url");

const saved = process.env.STARKEEP_PUSH_TICKET_SECONDS;
beforeEach(() => {
  created.length = 0;
  calls.length = 0;
  delete process.env.STARKEEP_PUSH_TICKET_SECONDS;
});
afterEach(() => {
  if (saved === undefined) delete process.env.STARKEEP_PUSH_TICKET_SECONDS;
  else process.env.STARKEEP_PUSH_TICKET_SECONDS = saved;
});

describe("the cloud data server program with the push capability", () => {
  it("builds the authorizer's function on the broker's role and bundle, with its log group", async () => {
    await build(true);
    const fn = fnNamed("starkeep-app-cloud-data-server-pushauth");
    expect(fn?.inputs).toMatchObject({
      role: "arn:aws:iam::111122223333:role/starkeep-app-cloud-data-server-role",
      handler: "push-authorizer.handler",
      runtime: "nodejs24.x",
      memorySize: 128,
      timeout: 5,
      sourceCodeHash: "abc123hash",
    });
    expect(envOf(fn)).toEqual({
      STARKEEP_STACK_PREFIX: "starkeep",
      STARKEEP_AWS_ACCOUNT_ID: "111122223333",
      STARKEEP_PUSH_TICKET_KEY: TICKET_KEY,
    });
    expect(ofType("cloudwatch/logGroup:LogGroup").map((r) => r.inputs.name)).toContain(
      "/aws/lambda/starkeep-app-cloud-data-server-pushauth",
    );
  });

  it("names the authorizer's function outside every third-party app's function pattern", async () => {
    // A third-party app's install policy reaches `<prefix>-app-<appId>-*`, so
    // a hyphen after `cloud-data-server-` would put the function, ticket key
    // included, inside app id `cloud-data-server-<word>`'s reach (review 1,
    // finding 5; STA-428 guards the app ids).
    await build(true);
    const fn = ofType("lambda/function:Function").find(
      (r) => r.inputs.handler === "push-authorizer.handler",
    );
    const name = fn?.inputs.name as string;
    const suffix = name.slice("starkeep-app-cloud-data-server-".length);
    expect(name.startsWith("starkeep-app-cloud-data-server-")).toBe(true);
    const parts = suffix.split("-");
    for (let n = 1; n <= parts.length; n += 1) {
      const appId = `cloud-data-server-${parts.slice(0, n).join("-")}`;
      const policy = JSON.parse(
        buildTempInstallInfraPolicy("starkeep", appId, "111122223333", "us-east-2"),
      ) as { Statement: Array<{ Resource: string | string[] }> };
      const patterns = policy.Statement.flatMap((st) =>
        Array.isArray(st.Resource) ? st.Resource : [st.Resource],
      ).filter((r) => r.includes(":function:"));
      expect(patterns.length, appId).toBeGreaterThan(0);
      const arn = `arn:aws:lambda:us-east-2:111122223333:function:${name}`;
      for (const pattern of patterns) {
        const re = new RegExp(
          `^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`,
        );
        expect(re.test(arn), `${appId} reaches ${name} through ${pattern}`).toBe(false);
      }
    }
  });

  it("builds the custom authorizer by its prefix, with token signing off and nothing account-wide", async () => {
    await build(true);
    const authorizers = ofType("iot/authorizer:Authorizer");
    expect(authorizers).toHaveLength(1);
    expect(authorizers[0]!.inputs).toMatchObject({
      name: "starkeep-push",
      signingDisabled: true,
      status: "ACTIVE",
      authorizerFunctionArn: "arn:fake:push-auth",
    });
    expect(authorizers[0]!.inputs.tokenSigningPublicKeys).toBeUndefined();
    // No default authorizer, logging options, retained messages, topic rules
    // or things: one deployment never changes IoT for another.
    const iotTypes = created.filter((r) => r.type.startsWith("aws:iot/")).map((r) => r.type);
    expect(iotTypes).toEqual(["aws:iot/authorizer:Authorizer"]);
  });

  it("lets IoT Core invoke the function for this authorizer only", async () => {
    await build(true);
    const permission = ofType("lambda/permission:Permission").find(
      (r) => r.inputs.principal === "iot.amazonaws.com",
    );
    expect(permission?.inputs).toMatchObject({
      action: "lambda:InvokeFunction",
      function: "starkeep-app-cloud-data-server-pushauth",
      sourceArn: "arn:fake:starkeep-push",
    });
  });

  it("gives the broker, and no other function, the endpoint, the authorizer and the ticket key", async () => {
    await build(true);
    expect(calls).toContain("aws:iot/getEndpoint:getEndpoint");
    const broker = envOf(fnNamed("starkeep-app-cloud-data-server-api"));
    expect(broker).toMatchObject({
      STARKEEP_PUSH_ENDPOINT: ENDPOINT,
      STARKEEP_PUSH_AUTHORIZER: "starkeep-push",
      STARKEEP_PUSH_TICKET_KEY: TICKET_KEY,
    });
    expect(broker.STARKEEP_PUSH_TICKET_SECONDS).toBeUndefined();
    for (const fn of ofType("lambda/function:Function")) {
      const name = fn.inputs.name as string;
      if (name.endsWith("-api") || name.endsWith("-pushauth")) continue;
      expect(
        Object.keys(envOf(fn)).filter((k) => k.startsWith("STARKEEP_PUSH_")),
        name,
      ).toEqual([]);
    }
  });

  it("sends the broker each object that lands in the common or app-private namespace (SYNC-404)", async () => {
    await build(true);
    const created = createdObjectNotifications();
    expect(created).toEqual([
      { prefix: "_starkeep/inventory/", suffix: "manifest.checksum" },
      { prefix: "common-data/", suffix: undefined },
      { prefix: "apps/", suffix: undefined },
    ]);
  });

  it("drops a landed object's event that throttling holds, with no retry and after a minute at most", async () => {
    // A lost bytes notice costs a delay, which the next catch-up heals (R12,
    // owner question A171); a retried one competes with members' requests.
    await build(true);
    const aliases = ofType("lambda/alias:Alias");
    expect(aliases).toHaveLength(1);
    const alias = aliases[0]!;
    expect(alias.inputs).toMatchObject({
      name: "notices",
      functionName: "starkeep-app-cloud-data-server-api",
      functionVersion: "$LATEST",
    });
    const configs = ofType("lambda/functionEventInvokeConfig:FunctionEventInvokeConfig").filter(
      (r) => r.inputs.functionName === "starkeep-app-cloud-data-server-api",
    );
    expect(configs.map((r) => r.inputs)).toEqual([
      {
        functionName: "starkeep-app-cloud-data-server-api",
        qualifier: "notices",
        maximumRetryAttempts: 0,
        maximumEventAgeInSeconds: 60,
      },
    ]);
    const s3Permissions = ofType("lambda/permission:Permission").filter(
      (r) => r.inputs.principal === "s3.amazonaws.com",
    );
    expect(s3Permissions.map((r) => r.inputs.qualifier ?? null).sort()).toEqual(["notices", null]);
    // Only the landed objects go through the alias. The availability events
    // and the inventory report keep the function's default retries.
    const notification = ofType("s3/bucketNotification:BucketNotification")[0]!;
    const entries = notification.inputs.lambdaFunctions as Array<{
      lambdaFunctionArn: string;
      filterPrefix?: string;
      events: string[];
    }>;
    for (const entry of entries) {
      const landed =
        entry.events.includes("s3:ObjectCreated:*") &&
        (entry.filterPrefix === "common-data/" || entry.filterPrefix === "apps/");
      expect(entry.lambdaFunctionArn, entry.filterPrefix).toBe(
        landed ? "arn:fake:notices-alias" : "arn:fake:api",
      );
    }
  });

  it("routes a device's ticket request through the gateway to the broker (ACCESS-411)", async () => {
    // Without the route, the gateway answers 404 itself and no device ever
    // connects (tier 3 on sktest95, 2026-12-19).
    await build(true);
    expect(routeKeys()).toContain("POST /apps/{appId}/push/ticket");
  });

  it("forwards a shorter ticket life only when the installer process sets one", async () => {
    process.env.STARKEEP_PUSH_TICKET_SECONDS = "360";
    await build(true);
    expect(envOf(fnNamed("starkeep-app-cloud-data-server-api"))).toMatchObject({
      STARKEEP_PUSH_TICKET_SECONDS: "360",
    });
  });
});

describe("the cloud data server program without the push capability (SYNC-408)", () => {
  it("builds no push resource and gives the broker no notice environment", async () => {
    await build(false);
    expect(created.filter((r) => r.type.startsWith("aws:iot/"))).toEqual([]);
    expect(fnNamed("starkeep-app-cloud-data-server-pushauth")).toBeUndefined();
    expect(
      ofType("lambda/permission:Permission").filter(
        (r) => r.inputs.principal === "iot.amazonaws.com",
      ),
    ).toEqual([]);
    expect(calls).not.toContain("aws:iot/getEndpoint:getEndpoint");
    expect(ofType("lambda/alias:Alias")).toEqual([]);
    expect(routeKeys()).not.toContain("POST /apps/{appId}/push/ticket");
    const broker = envOf(fnNamed("starkeep-app-cloud-data-server-api"));
    expect(Object.keys(broker).filter((k) => k.startsWith("STARKEEP_PUSH_"))).toEqual([]);
    // Object creation reaches the broker only for the inventory report.
    expect(createdObjectNotifications()).toEqual([
      { prefix: "_starkeep/inventory/", suffix: "manifest.checksum" },
    ]);
  });
});
