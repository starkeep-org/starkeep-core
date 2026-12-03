import { describe, it, expect } from "vitest";
import {
  managerPolicyStatements,
  adminAppPolicyStatements,
  appPermissionsBoundaryStatements,
  foundationalPermissionsBoundaryStatements,
  installDdlBoundaryStatements,
  installInfraBoundaryStatements,
} from "../src/bootstrap/index.js";
import { userDataOwnerPermissionsBoundaryStatements } from "../src/bootstrap/user-data-owner-permissions-boundary.js";
import { MAX_STACK_PREFIX_LENGTH } from "../src/bootstrap/index.js";
import type { IamStatement, CfnValue } from "../src/iam-utils.js";

const PREFIX = "starkeep";

function actionsOf(statements: IamStatement[], effect: "Allow" | "Deny" = "Allow"): string[] {
  return statements
    .filter((s) => s.Effect === effect)
    .flatMap((s) => (Array.isArray(s.Action) ? s.Action : [s.Action]));
}

function byId(statements: IamStatement[], sid: string): IamStatement {
  const found = statements.find((s) => s.Sid === sid);
  if (!found) throw new Error(`No statement with Sid ${sid}`);
  return found;
}

function cfnString(v: CfnValue): string {
  if (typeof v === "string") return v;
  if ("Sub" in v) return v.Sub;
  if ("GetAtt" in v) return v.GetAtt;
  return v.Ref;
}

/** Every boundary must carry the mutating-IAM Deny block. */
function expectDeniesMutatingIam(statements: IamStatement[]): void {
  const deny = statements.find((s) => s.Effect === "Deny" && /DenyOtherIam$/.test(s.Sid));
  expect(deny, "expected a DenyOtherIam statement").toBeDefined();
  const actions = Array.isArray(deny!.Action) ? deny!.Action : [deny!.Action];
  for (const verb of ["iam:Create*", "iam:Put*", "iam:Attach*", "iam:Delete*", "iam:Update*"]) {
    expect(actions).toContain(verb);
  }
  expect(deny!.Resource).toBe("*");
}

describe("manager policy (the install/uninstall allow-list)", () => {
  const statements = managerPolicyStatements(PREFIX);

  it("allows exactly the delegation action set — no data-plane power", () => {
    expect([...new Set(actionsOf(statements))].sort()).toEqual(
      [
        "iam:CreateRole",
        "iam:DeleteRole",
        "iam:GetRole",
        "iam:UpdateRole",
        "iam:TagRole",
        "iam:UntagRole",
        "iam:ListRolePolicies",
        "iam:ListAttachedRolePolicies",
        "iam:UpdateAssumeRolePolicy",
        "iam:PutRolePolicy",
        "iam:DeleteRolePolicy",
        "iam:GetRolePolicy",
        "sts:AssumeRole",
        "sts:GetCallerIdentity",
        "ssm:GetParameter",
        "ssm:PutParameter",
        "ssm:DeleteParameter",
        "ssm:AddTagsToResource",
        "ssm:RemoveTagsFromResource",
        "ssm:DescribeParameters",
        "kms:Encrypt",
        "kms:GenerateDataKey",
        "kms:Decrypt",
      ].sort(),
    );
    // The load-bearing negatives: Manager can never read user data or app
    // secrets. Its SSM reads reach the platform's non-secret parameters only.
    const actions = actionsOf(statements);
    for (const s of statements) {
      const acts = Array.isArray(s.Action) ? s.Action : [s.Action];
      if (acts.some((a) => a === "ssm:GetParameter")) {
        expect(cfnString(s.Resource as CfnValue)).toBe(
          `arn:aws:ssm:*:*:parameter/${PREFIX}/platform/*`,
        );
      }
    }
    expect(actions.some((a) => a.startsWith("s3:"))).toBe(false);
    expect(actions.some((a) => a.startsWith("dsql:"))).toBe(false);
  });

  it("gates CreateRole on exactly the three known permissions boundaries", () => {
    const create = byId(statements, "ManagerCreateAppRoleWithBoundary");
    expect(create.Action).toBe("iam:CreateRole");
    expect(cfnString(create.Resource as CfnValue)).toBe(`arn:aws:iam::*:role/${PREFIX}-app-*`);
    const boundaries = (create.Condition!.ArnLike["iam:PermissionsBoundary"] as CfnValue[]).map(
      cfnString,
    );
    expect(boundaries).toEqual([
      `arn:aws:iam::*:policy/${PREFIX}-app-permissions-boundary`,
      `arn:aws:iam::*:policy/${PREFIX}-foundational-permissions-boundary`,
      `arn:aws:iam::*:policy/${PREFIX}-user-data-owner-permissions-boundary`,
    ]);
  });

  it("scopes role management to ${prefix}-app-* and the two install roles only", () => {
    const roleResources = statements
      .filter((s) => {
        const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
        return actions.some((a) => a.startsWith("iam:")) && s.Effect === "Allow";
      })
      .map((s) => cfnString(s.Resource as CfnValue));
    for (const r of roleResources) {
      expect(r).toMatch(
        new RegExp(
          `^arn:aws:iam::\\*:role/${PREFIX}-(app-\\*|install-ddl-role|install-infra-role)$`,
        ),
      );
    }
  });

  it("manages app-creds SSM parameters but can never read them back", () => {
    const creds = byId(statements, "ManagerManageAppCreds");
    expect(cfnString(creds.Resource as CfnValue)).toBe(
      `arn:aws:ssm:*:*:parameter/${PREFIX}/app-creds/*`,
    );
    expect(creds.Action).not.toContain("ssm:GetParameter");
  });

  it("KMS access is confined to SSM-bound ciphertexts via ViaService", () => {
    const kms = byId(statements, "ManagerAppCredsKmsEncrypt");
    expect(kms.Condition).toEqual({
      StringLike: { "kms:ViaService": "ssm.*.amazonaws.com" },
    });
  });
});

describe("per-app permissions boundary (the per-app runtime ceiling)", () => {
  const statements = appPermissionsBoundaryStatements(PREFIX);

  it("confines a user's session to that user's part of the app's own prefix", () => {
    const own = byId(statements, "AppS3OwnUserPrefix");
    expect(own.Resource).toBe(
      `arn:aws:s3:::${PREFIX}-files-*/apps/\${aws:PrincipalTag/starkeep:appId}/\${aws:PrincipalTag/starkeep:userId}/*`,
    );
    expect(own.Condition).toBeUndefined();
  });

  it("gives the whole own prefix only to a session that names no user", () => {
    const whole = byId(statements, "AppS3OwnPrefixNoUser");
    expect(whole.Resource).toBe(
      `arn:aws:s3:::${PREFIX}-files-*/apps/\${aws:PrincipalTag/starkeep:appId}/*`,
    );
    expect(whole.Condition).toEqual({ Null: { "aws:PrincipalTag/starkeep:userId": "true" } });
  });

  it("caps shared data at the session's own user", () => {
    expect(byId(statements, "AppS3SharedData").Resource).toBe(
      `arn:aws:s3:::${PREFIX}-files-*/shared/\${aws:PrincipalTag/starkeep:userId}/*`,
    );
  });

  it("scopes ListBucket by s3:prefix to the user's own and shared prefixes (no cross-app or cross-user listing)", () => {
    const list = byId(statements, "AppS3ListOwnAndShared");
    expect(list.Condition!.StringLike["s3:prefix"]).toEqual([
      `apps/\${aws:PrincipalTag/starkeep:appId}/\${aws:PrincipalTag/starkeep:userId}/*`,
      `shared/\${aws:PrincipalTag/starkeep:userId}/*`,
    ]);
  });

  it("permits dsql:DbConnect but never DbConnectAdmin", () => {
    expect(actionsOf(statements)).toContain("dsql:DbConnect");
    expect(actionsOf(statements)).not.toContain("dsql:DbConnectAdmin");
  });

  it("grants no install-time provisioning power (Lambda/APIGW/Pulumi admin)", () => {
    const actions = actionsOf(statements);
    expect(actions.some((a) => a.startsWith("lambda:") && a !== "lambda:InvokeFunction")).toBe(
      false,
    );
    expect(actions.some((a) => a.startsWith("apigateway"))).toBe(false);
    expect(actions.some((a) => a.startsWith("iam:"))).toBe(false);
  });

  it("denies mutating IAM", () => expectDeniesMutatingIam(statements));
});

describe("user-data-owner boundary (Drive's layer-2 hard floor)", () => {
  const statements = userDataOwnerPermissionsBoundaryStatements(PREFIX);

  it("caps shared-data custody at the session's own user's shared prefix", () => {
    const shared = byId(statements, "UserDataOwnerS3SharedData");
    expect(shared.Resource).toBe(
      `arn:aws:s3:::${PREFIX}-files-*/shared/\${aws:PrincipalTag/starkeep:userId}/*`,
    );
    expect(shared.Action).toEqual([
      "s3:GetObject",
      "s3:PutObject",
      "s3:DeleteObject",
      "s3:PutObjectTagging",
      "s3:RestoreObject",
    ]);
  });

  // The inventory report is infrastructure, not shared data: it lands under a
  // reserved prefix that the shared/* and own-prefix grants deliberately do not
  // reach, and Drive is the identity the CDS Lambda wears to ingest it.
  it("admits reading the inventory prefix, read-only", () => {
    const inventory = byId(statements, "UserDataOwnerReadInventory");
    expect(inventory.Resource).toBe(`arn:aws:s3:::${PREFIX}-files-*/_starkeep/inventory/*`);
    expect(inventory.Action).toBe("s3:GetObject");
  });

  it("is narrower than foundational: no Lambda, no API Gateway, no DSQL admin", () => {
    const actions = actionsOf(statements);
    expect(actions.some((a) => a.startsWith("lambda:"))).toBe(false);
    expect(actions.some((a) => a.startsWith("apigateway"))).toBe(false);
    expect(actions).not.toContain("dsql:DbConnectAdmin");
    expect(actions).toContain("dsql:DbConnect");
  });

  it("denies mutating IAM", () => expectDeniesMutatingIam(statements));
});

describe("install-ddl boundary", () => {
  const statements = installDdlBoundaryStatements(PREFIX);

  it("allows exactly dsql:DbConnectAdmin and nothing else", () => {
    expect(actionsOf(statements)).toEqual(["dsql:DbConnectAdmin"]);
  });

  it("denies mutating IAM", () => expectDeniesMutatingIam(statements));
});

describe("install-infra boundary", () => {
  const statements = installInfraBoundaryStatements(PREFIX);

  it("permits provisioning surfaces but no data plane (files bucket untouchable)", () => {
    const resources = statements
      .filter((s) => s.Effect === "Allow")
      .flatMap((s) => (Array.isArray(s.Resource) ? s.Resource : [s.Resource]))
      .map((r) => cfnString(r as CfnValue));
    expect(resources.some((r) => r.includes(`${PREFIX}-files-`))).toBe(false);
    const actions = actionsOf(statements);
    expect(actions.some((a) => a.startsWith("dsql:"))).toBe(false);
  });

  it("PassRole is restricted to per-app roles handed to Lambda", () => {
    const pass = byId(statements, "InstallInfraPassRoleAppToLambda");
    expect(pass.Action).toBe("iam:PassRole");
    expect(cfnString(pass.Resource as CfnValue)).toBe(`arn:aws:iam::*:role/${PREFIX}-app-*`);
  });

  it("creates a CloudFront distribution only with the deployment's tag, and touches only distributions that carry it (STA-95 PR 6)", () => {
    expect(byId(statements, "InstallInfraOwnDistributionCreate")).toMatchObject({
      Action: "cloudfront:CreateDistribution",
      Resource: "*",
      Condition: { StringEquals: { "aws:RequestTag/starkeep:stackPrefix": PREFIX } },
    });
    expect(byId(statements, "InstallInfraOwnDistributionTagOnCreate").Condition).toEqual({
      StringEquals: { "aws:RequestTag/starkeep:stackPrefix": PREFIX },
      Null: {
        "aws:ResourceTag/starkeep:managed": "true",
        "aws:ResourceTag/starkeep:stackPrefix": "true",
      },
    });
    const manage = byId(statements, "InstallInfraOwnDistribution");
    expect(manage.Resource).toBe("arn:aws:cloudfront::*:distribution/*");
    expect(manage.Condition).toEqual({
      StringEquals: { "aws:ResourceTag/starkeep:stackPrefix": PREFIX },
    });
    // Every other distribution grant carries a tag condition.
    for (const s of statements.filter((x) => actionsOf([x]).some((a) => a.includes("Distribution")))) {
      expect(s.Condition, s.Sid).toBeDefined();
    }
  });

  it("reads CloudFront's origin secret and no other app credential", () => {
    expect(byId(statements, "InstallInfraCloudFrontOriginSecret")).toMatchObject({
      Action: "ssm:GetParameter",
      Resource: `arn:aws:ssm:*:*:parameter/${PREFIX}/app-creds/_cloudfront-origin`,
    });
  });

  it("denies mutating IAM", () => expectDeniesMutatingIam(statements));
});

describe("foundational boundary (cloud-data-server only)", () => {
  const statements = foundationalPermissionsBoundaryStatements(PREFIX);

  it("may assume per-app roles (broker power) — unique among boundaries", () => {
    const assume = byId(statements, "BrokerAssumeAppRoles");
    // TagSession: the broker names the user each session acts for.
    expect(assume.Action).toEqual(["sts:AssumeRole", "sts:TagSession"]);
    expect(cfnString(assume.Resource as CfnValue)).toContain(`role/${PREFIX}-app-`);
  });

  it("may invoke any app's function, and holds every Lambda verb on its own functions only", () => {
    expect(byId(statements, "InvokeAppFunctions")).toMatchObject({
      Action: "lambda:InvokeFunction",
      Resource: `arn:aws:lambda:*:*:function:${PREFIX}-app-*`,
    });
    expect(byId(statements, "Lambda")).toMatchObject({
      Action: "lambda:*",
      Resource: `arn:aws:lambda:*:*:function:${PREFIX}-app-cloud-data-server-*`,
    });
  });

  it("may manage the jobs tick's EventBridge rule under its own prefix", () => {
    expect(byId(statements, "JobsTick")).toMatchObject({
      Action: "events:*",
      Resource: `arn:aws:events:*:*:rule/${PREFIX}-*`,
    });
  });

  it("writes, lists and deletes the vault and mobile keys, and reads values nowhere new", () => {
    const write = byId(statements, "WriteMobileKeys");
    expect(write.Action).toEqual(["ssm:PutParameter", "ssm:DeleteParameter"]);
    expect(write.Resource).toEqual([
      `arn:aws:ssm:*:*:parameter/${PREFIX}/platform/mobile-keys/*`,
      `arn:aws:ssm:*:*:parameter/${PREFIX}/app-creds/_vault/*`,
    ]);
    // The vault lists one user's names by path, and writes SecureStrings
    // under the SSM service key.
    expect(byId(statements, "ReadSsmParameters").Action).toEqual([
      "ssm:GetParameter",
      "ssm:GetParametersByPath",
    ]);
    expect(byId(statements, "SsmSecureStringKmsDecrypt").Action).toEqual([
      "kms:Decrypt",
      "kms:Encrypt",
      "kms:GenerateDataKey",
    ]);
  });

  it("denies mutating IAM (service-linked-role creation aside)", () => {
    const deny = byId(statements, "DenyOtherIam");
    expect(deny.Effect).toBe("Deny");
  });
});

describe("admin-app policy", () => {
  const statements = adminAppPolicyStatements(PREFIX);

  it("can assume Manager but holds no IAM mutation power of its own", () => {
    const assume = byId(statements, "AdminAppAssumeManager");
    expect(assume.Action).toBe("sts:AssumeRole");
    const actions = actionsOf(statements);
    expect(actions.some((a) => a.startsWith("iam:"))).toBe(false);
  });

  // The cloud data server install brands both sign-in clients through
  // `ensureBranding`, which describes a client's style, then creates one or
  // overwrites the one there. Every reinstall takes the overwrite path, so a
  // missing action fails each one with AccessDenied, which no other test sees.
  it("can read, create and overwrite a sign-in client's branding on the user pool", () => {
    const cognito = byId(statements, "AdminAppCognito");
    expect(cognito.Action).toEqual(
      expect.arrayContaining([
        "cognito-idp:DescribeManagedLoginBrandingByClient",
        "cognito-idp:CreateManagedLoginBranding",
        "cognito-idp:UpdateManagedLoginBranding",
      ]),
    );
    expect(cfnString(cognito.Resource as CfnValue)).toBe("UserPool.Arn");
  });

  // A custom domain's "Set up" refuses a record the cloud did not create
  // before it saves anything (CLOUD-SETUP-186), which takes a read of the
  // zone's records. The admin-app role writes no DNS record itself.
  it("can read the account's Route53 zones and records, and write none", () => {
    expect(byId(statements, "AdminAppReadHostedZones").Action).toEqual([
      "route53:ListHostedZones",
      "route53:GetHostedZone",
      "route53:ListResourceRecordSets",
    ]);
    const route53 = actionsOf(statements).filter((a) => a.startsWith("route53:"));
    expect(route53.every((a) => /^route53:(List|Get)/.test(a))).toBe(true);
  });
});

describe("managed-policy size (AWS 6144-char ceiling)", () => {
  // Each permissions boundary is deployed as an AWS::IAM::ManagedPolicy, whose
  // document may not exceed 6144 characters — whitespace excluded — or
  // CreateStack fails with `Cannot exceed quota for PolicySize: 6144`. The
  // StackPrefix is interpolated into these documents at generation time, so the
  // worst case is the longest prefix the template permits
  // (MAX_STACK_PREFIX_LENGTH). Guarding at that length means no permitted
  // deploy can overflow, regardless of the prefix the operator picks.
  const MANAGED_POLICY_SIZE_LIMIT = 6144;
  const MAX_PREFIX = "x".repeat(MAX_STACK_PREFIX_LENGTH);

  // Resolve any CFN intrinsic to the string it deploys to, so the size matches
  // the policy document CloudFormation actually submits. The boundaries use
  // plain interpolated strings today; the Sub/Ref arms are defensive.
  function resolveCfn(v: unknown): unknown {
    if (v === null || typeof v !== "object") return v;
    if (Array.isArray(v)) return v.map(resolveCfn);
    const o = v as Record<string, unknown>;
    if ("Sub" in o) return (o.Sub as string).replace(/\$\{[^}]+\}/g, "123456789012");
    if ("GetAtt" in o) return "arn:aws:iam::123456789012:role/placeholder";
    if ("Ref" in o) return "arn:aws:iam::123456789012:policy/placeholder";
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(o)) out[k] = resolveCfn(val);
    return out;
  }

  // AWS counts the policy document with whitespace stripped.
  function policyDocSize(statements: IamStatement[]): number {
    const doc = { Version: "2012-10-17", Statement: resolveCfn(statements) };
    return JSON.stringify(doc).replace(/\s/g, "").length;
  }

  // Every managed policy in the bootstrap template = the five boundaries.
  const managedPolicies: Record<string, (p: string) => IamStatement[]> = {
    "app-permissions-boundary": appPermissionsBoundaryStatements,
    "foundational-permissions-boundary": foundationalPermissionsBoundaryStatements,
    "user-data-owner-permissions-boundary": userDataOwnerPermissionsBoundaryStatements,
    "install-ddl-permissions-boundary": installDdlBoundaryStatements,
    "install-infra-permissions-boundary": installInfraBoundaryStatements,
  };

  for (const [name, build] of Object.entries(managedPolicies)) {
    it(`${name} fits under 6144 at the longest allowed prefix`, () => {
      const size = policyDocSize(build(MAX_PREFIX));
      expect(
        size,
        `${name} is ${size} chars at a ${MAX_STACK_PREFIX_LENGTH}-char prefix ` +
          `(limit ${MANAGED_POLICY_SIZE_LIMIT}). Trim the boundary or lower ` +
          `MAX_STACK_PREFIX_LENGTH.`,
      ).toBeLessThanOrEqual(MANAGED_POLICY_SIZE_LIMIT);
    });
  }
});
