/**
 * Admin-app reads the account's costs from Cost Explorer and lists the
 * account's cost report definitions, to learn whether the deployment's report
 * is on. Both reads are account-wide billing data, the same class as the
 * billing bucket the role reads already. The role creates and deletes no
 * report itself: the cloud-data-server role's install-time grants keep those
 * writes, and no other role gains a Cost Explorer action.
 */
import { describe, expect, test } from "vitest";
import { foundationalPermissionsBoundaryStatements } from "../../aws-bootstrap/src/bootstrap/foundational-permissions-boundary";
import { buildContext, type IamContext } from "../src/contexts";
import { simulateOne } from "../src/simulate";

const INPUT = { stackPrefix: "starkeep", accountId: "000000000000", region: "us-east-2" };
const REPORT = `arn:aws:cur:us-east-1:${INPUT.accountId}:definition/starkeep-billing`;

async function verdict(contextName: string, action: string, resource = "*") {
  const ctx = buildContext(contextName, INPUT);
  return (await simulateOne(ctx, INPUT.accountId, action, resource)).verdict;
}

describe("admin-app: cost reads", () => {
  test.each(["ce:GetCostAndUsage", "cur:DescribeReportDefinitions"])(
    "allows %s",
    async (action) => {
      expect(await verdict("admin-app", action)).toBe("Allowed");
    },
  );

  test.each([
    ["ce:CreateCostCategoryDefinition", "*"],
    ["cur:PutReportDefinition", REPORT],
    ["cur:DeleteReportDefinition", REPORT],
  ])("refuses %s", async (action, resource) => {
    expect(await verdict("admin-app", action, resource)).toBe("ImplicitlyDenied");
  });
});

describe("no other role reads Cost Explorer", () => {
  test.each(["install-cloud-data-server", "install-manager"])(
    "%s is refused ce:GetCostAndUsage",
    async (contextName) => {
      expect(await verdict(contextName, "ce:GetCostAndUsage")).toBe("ImplicitlyDenied");
    },
  );

  test("the foundational boundary admits no ce:GetCostAndUsage", async () => {
    const ctx: IamContext = {
      principalArn: `arn:aws:sts::${INPUT.accountId}:assumed-role/starkeep-app-cloud-data-server-role/test`,
      principalRoleName: "starkeep-app-cloud-data-server-role",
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
            Statement: foundationalPermissionsBoundaryStatements(INPUT.stackPrefix),
          },
        },
      ],
      contextVariables: {},
    };
    const r = await simulateOne(ctx, INPUT.accountId, "ce:GetCostAndUsage", "*");
    expect(r.verdict).toBe("ImplicitlyDenied");
  });
});

describe("install-cloud-data-server: report writes stay", () => {
  test.each([
    ["cur:PutReportDefinition", REPORT],
    ["cur:DeleteReportDefinition", REPORT],
    ["cur:DescribeReportDefinitions", "*"],
  ])("allows %s", async (action, resource) => {
    expect(await verdict("install-cloud-data-server", action, resource)).toBe("Allowed");
  });
});
