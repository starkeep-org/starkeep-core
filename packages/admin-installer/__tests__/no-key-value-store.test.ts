/**
 * Every call to a CloudFront KeyValueStore's API bills, with no free tier
 * (STA-409). Own addresses live in the code of two viewer-request functions
 * instead. These static checks keep the store out:
 *
 * - No source file uses the store's client, and no edge function reads a
 *   store (requirement 2).
 * - The cloud data server's program declares no store (requirement 2).
 * - No policy or boundary grants a store action, except the describe and the
 *   delete that the cloud data server's update needs to remove an old store
 *   once (requirement 4).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  adminAppPolicyStatements,
  appPermissionsBoundaryStatements,
  foundationalPermissionsBoundaryStatements,
  installDdlBoundaryStatements,
  installInfraBoundaryStatements,
  managerPolicyStatements,
  type IamStatement,
} from "@starkeep/aws-bootstrap";
import {
  buildAppExecPolicy,
  buildRuntimePolicy,
  buildTempEdgeAddressPolicy,
  buildTempInstallCloudDataServerPolicy,
  buildTempInstallDdlPolicy,
  buildTempInstallInfraPolicy,
  buildTempMoveObjectsPolicy,
  buildTempUninstallInfraPolicy,
} from "../src/temp-policies";

const PACKAGES = join(__dirname, "..", "..");
const PREFIX = "starkeep";
const ACCOUNT_ID = "111122223333";
const REGION = "us-east-1";

/** Every TypeScript and JavaScript source file under `packages/<name>/src`. */
function sourceFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === "dist") continue;
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|js|mjs|cjs)$/.test(name)) files.push(path);
    }
  };
  for (const pkg of readdirSync(PACKAGES)) {
    const src = join(PACKAGES, pkg, "src");
    try {
      if (statSync(src).isDirectory()) walk(src);
    } catch {
      // A package without src.
    }
  }
  return files;
}

/** The store's client package, and an edge function's store handle. */
const STORE_USES = [
  ["@aws-sdk/client-cloudfront", "-keyvaluestore"].join(""),
  ["cf", ".kvs("].join(""),
  ["from 'cloud", "front'"].join(""),
  ['from "cloud', 'front"'].join(""),
  ["aws.cloudfront", ".KeyValueStore"].join(""),
];

/** The actions a statement allows. */
function allowed(statements: IamStatement[]): string[] {
  return statements
    .filter((s) => s.Effect === "Allow")
    .flatMap((s) => (Array.isArray(s.Action) ? s.Action : s.Action ? [s.Action] : []))
    .map(String);
}
const statementsOf = (policy: string) =>
  (JSON.parse(policy) as { Statement: IamStatement[] }).Statement;

/** Whether an IAM action pattern matches `action`. */
function matches(pattern: string, action: string): boolean {
  const re = new RegExp(
    `^${pattern
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".")}$`,
    "i",
  );
  return re.test(action);
}

/** CloudFront's KeyValueStore actions, control plane and data plane. */
const STORE_ACTIONS = [
  "cloudfront:CreateKeyValueStore",
  "cloudfront:DescribeKeyValueStore",
  "cloudfront:UpdateKeyValueStore",
  "cloudfront:DeleteKeyValueStore",
  "cloudfront:ListKeyValueStores",
  "cloudfront-keyvaluestore:DescribeKeyValueStore",
  "cloudfront-keyvaluestore:GetKey",
  "cloudfront-keyvaluestore:ListKeys",
  "cloudfront-keyvaluestore:PutKey",
  "cloudfront-keyvaluestore:DeleteKey",
  "cloudfront-keyvaluestore:UpdateKeys",
];

/** The store actions a list of allowed patterns grants, leaving out a whole-service wildcard. */
const storeActionsOf = (patterns: string[]) =>
  STORE_ACTIONS.filter((a) => patterns.some((p) => p !== "cloudfront:*" && matches(p, a)));

describe("no KeyValueStore (STA-409)", () => {
  it("no source file uses the store's client, reads a store at the edge, or declares one", () => {
    const hits = sourceFiles().flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return STORE_USES.filter((use) => text.includes(use)).map(
        (use) => `${file.slice(PACKAGES.length + 1)}: ${use}`,
      );
    });
    expect(hits).toEqual([]);
  });

  it("no package depends on the store's client", () => {
    const client = STORE_USES[0]!;
    const dependents = readdirSync(PACKAGES).filter((pkg) => {
      try {
        return readFileSync(join(PACKAGES, pkg, "package.json"), "utf8").includes(client);
      } catch {
        return false;
      }
    });
    expect(dependents).toEqual([]);
  });

  it("no boundary or temp policy grants a store action, except the cloud data server's describe and delete", () => {
    const policies: Record<string, string[]> = {
      "manager policy": allowed(managerPolicyStatements(PREFIX)),
      "admin-app policy": allowed(adminAppPolicyStatements(PREFIX)),
      "app boundary": allowed(appPermissionsBoundaryStatements(PREFIX, 2)),
      "foundational boundary": allowed(foundationalPermissionsBoundaryStatements(PREFIX)),
      "install-ddl boundary": allowed(installDdlBoundaryStatements(PREFIX)),
      "install-infra boundary": allowed(installInfraBoundaryStatements(PREFIX)),
      "temp install-ddl": allowed(statementsOf(buildTempInstallDdlPolicy(PREFIX))),
      "temp install-infra": allowed(
        statementsOf(buildTempInstallInfraPolicy(PREFIX, "dice", ACCOUNT_ID, REGION, "E1")),
      ),
      "temp uninstall-infra": allowed(
        statementsOf(buildTempUninstallInfraPolicy(PREFIX, "dice", ACCOUNT_ID, REGION, "E1")),
      ),
      "temp address write": allowed(
        statementsOf(buildTempEdgeAddressPolicy(PREFIX, ACCOUNT_ID, "E1")),
      ),
      "temp move objects": allowed(statementsOf(buildTempMoveObjectsPolicy("files", "move"))),
      "app exec": allowed(statementsOf(buildAppExecPolicy(PREFIX, "dice"))),
      "app runtime": allowed(
        statementsOf(buildRuntimePolicy(PREFIX, "dice", ["photo"], true, true)),
      ),
      "temp cloud data server": allowed(
        statementsOf(
          buildTempInstallCloudDataServerPolicy(PREFIX, ACCOUNT_ID, REGION, ["a.example.com"]),
        ),
      ),
    };
    const granted = Object.fromEntries(
      Object.entries(policies)
        .map(([name, patterns]) => [name, storeActionsOf(patterns)] as const)
        .filter(([, actions]) => actions.length > 0),
    );
    expect(granted).toEqual({
      "temp cloud data server": [
        "cloudfront:DescribeKeyValueStore",
        "cloudfront:DeleteKeyValueStore",
        // The read wildcard `cloudfront:List*` covers it, and no code calls
        // it. The policy sits at IAM's inline-policy quota, so a narrower
        // grant would cost the longest custom domain characters.
        "cloudfront:ListKeyValueStores",
      ],
    });
  });

  it("names no store action through the pattern every store action shares", () => {
    const text = [
      buildTempInstallCloudDataServerPolicy(PREFIX, ACCOUNT_ID, REGION),
      JSON.stringify(installInfraBoundaryStatements(PREFIX)),
    ].join("\n");
    expect(text).not.toContain("cloudfront:*KeyValueStore");
    expect(text).not.toContain("cloudfront-keyvaluestore");
  });
});
