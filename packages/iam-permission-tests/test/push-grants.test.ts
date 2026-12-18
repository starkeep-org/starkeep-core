/**
 * The grants push sync adds (STA-353), and the reach they must not add.
 *
 * - The data server's role publishes to its own deployment's notice topics,
 *   and to no other prefix's topics.
 * - The install creates, updates, describes, tags and deletes the
 *   deployment's notice authorizer, and no other authorizer, and reads the
 *   account's IoT endpoint.
 * - The foundational boundary denies the account's default authorizer and
 *   retained messages to any policy, so one deployment cannot change IoT for
 *   another deployment in the same account.
 * - No app role holds any IoT action.
 */
import { describe, expect, test } from "vitest";
import { foundationalPermissionsBoundaryStatements } from "../../aws-bootstrap/src/bootstrap/foundational-permissions-boundary";
import { buildContext, type IamContext } from "../src/contexts";
import { simulateOne } from "../src/simulate";

const PREFIX = "starkeep";
const ACCOUNT = "000000000000";
const REGION = "us-east-2";
const INPUT = { stackPrefix: PREFIX, accountId: ACCOUNT, region: REGION, appId: "photos" };
const topic = (path: string) => `arn:aws:iot:${REGION}:${ACCOUNT}:topic/${path}`;
const authorizer = (name: string) => `arn:aws:iot:${REGION}:${ACCOUNT}:authorizer/${name}`;
const SUB = "6b1c2d3e-4f50-4a61-8b72-93a4b5c6d7e8";

const runtime = buildContext("runtime-cloud-data-server", INPUT);
const install = buildContext("install-cloud-data-server", INPUT);

/** The boundary alone: an identity policy that allows everything. */
const boundaryOnly: IamContext = {
  principalArn: `arn:aws:sts::${ACCOUNT}:assumed-role/${PREFIX}-app-cloud-data-server-role/test`,
  principalRoleName: `${PREFIX}-app-cloud-data-server-role`,
  identityPolicies: [
    {
      name: "everything",
      policy: {
        Version: "2012-10-17",
        Statement: [{ Effect: "Allow", Action: "*", Resource: "*" }],
      },
    },
  ],
  permissionBoundaryPolicies: [
    {
      name: "foundational-boundary",
      policy: {
        Version: "2012-10-17",
        Statement: foundationalPermissionsBoundaryStatements(PREFIX),
      },
    },
  ],
  contextVariables: {},
};

async function verdict(ctx: IamContext, action: string, resource: string) {
  return (await simulateOne(ctx, ACCOUNT, action, resource)).verdict;
}

describe("publishing notices", () => {
  test("the data server's role publishes to its own library topics", async () => {
    expect(
      await verdict(
        runtime,
        "iot:Publish",
        topic(`starkeep/${PREFIX}/lib/${SUB}/ch/starkeep-drive`),
      ),
    ).toBe("Allowed");
  });

  test.each([
    `starkeep/other/lib/${SUB}/ch/starkeep-drive`,
    `starkeep/${PREFIX}x/lib/${SUB}/ch/notes`,
    `elsewhere/${PREFIX}/lib/${SUB}/ch/notes`,
  ])("the data server's role may not publish to %s", async (path) => {
    expect(await verdict(runtime, "iot:Publish", topic(path))).toBe("ImplicitlyDenied");
    expect(await verdict(boundaryOnly, "iot:Publish", topic(path))).toBe("ImplicitlyDenied");
  });

  test("no policy may retain a message, even on the deployment's own topics", async () => {
    expect(
      await verdict(boundaryOnly, "iot:RetainPublish", topic(`starkeep/${PREFIX}/lib/${SUB}/ch/x`)),
    ).toBe("ExplicitlyDenied");
  });
});

describe("the notice authorizer", () => {
  test.each([
    "iot:CreateAuthorizer",
    "iot:UpdateAuthorizer",
    "iot:DescribeAuthorizer",
    "iot:DeleteAuthorizer",
    "iot:TagResource",
    "iot:UntagResource",
    "iot:ListTagsForResource",
  ])("the install may call %s on the deployment's own authorizer", async (action) => {
    expect(await verdict(install, action, authorizer(`${PREFIX}-push`))).toBe("Allowed");
  });

  test.each(["other-push", `${PREFIX}-push2`, `${PREFIX}`])(
    "the install may not create the authorizer %s",
    async (name) => {
      expect(await verdict(install, "iot:CreateAuthorizer", authorizer(name))).toBe(
        "ImplicitlyDenied",
      );
      expect(await verdict(boundaryOnly, "iot:CreateAuthorizer", authorizer(name))).toBe(
        "ImplicitlyDenied",
      );
    },
  );

  test("the install reads the account's endpoint", async () => {
    expect(await verdict(install, "iot:DescribeEndpoint", "*")).toBe("Allowed");
  });

  test("no policy may set the account's default authorizer", async () => {
    expect(
      await verdict(boundaryOnly, "iot:SetDefaultAuthorizer", authorizer(`${PREFIX}-push`)),
    ).toBe("ExplicitlyDenied");
  });

  test("the running data server creates no authorizer", async () => {
    expect(await verdict(runtime, "iot:CreateAuthorizer", authorizer(`${PREFIX}-push`))).toBe(
      "ImplicitlyDenied",
    );
  });
});

describe("app roles", () => {
  test("an app's runtime role holds no IoT action", async () => {
    const app = buildContext("runtime-app", INPUT);
    for (const [action, resource] of [
      ["iot:Publish", topic(`starkeep/${PREFIX}/lib/${SUB}/ch/photos`)],
      ["iot:Subscribe", `arn:aws:iot:${REGION}:${ACCOUNT}:topicfilter/starkeep/${PREFIX}/lib/x`],
      ["iot:Connect", `arn:aws:iot:${REGION}:${ACCOUNT}:client/${PREFIX}-x`],
    ] as const) {
      expect(await verdict(app, action, resource), action).toBe("ImplicitlyDenied");
    }
  });
});
