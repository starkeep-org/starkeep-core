/**
 * Co-edit guard as a standing test (runs the same matcher as
 * scripts/check-temp-vs-boundary.ts):
 * every Action a temp/runtime policy grants must be Allowed by its matching
 * permissions boundary. IAM intersects policy with boundary, so a verb the
 * boundary doesn't allow is silently denied at runtime — this catches the
 * "extended the temp policy, forgot the boundary" failure mode at test time.
 */
import { describe, it, expect } from "vitest";
import {
  appPermissionsBoundaryStatements,
  foundationalPermissionsBoundaryStatements,
  installDdlBoundaryStatements,
  installInfraBoundaryStatements,
  type IamStatement,
} from "@starkeep/aws-bootstrap";
import {
  buildTempDomainAddressesPolicy,
  buildTempInstallDdlPolicy,
  buildTempInstallInfraPolicy,
  buildTempUninstallInfraPolicy,
  buildTempEdgeAddressPolicy,
  buildTempInstallCloudDataServerPolicy,
  buildTempMoveObjectsPolicy,
  buildRuntimePolicy,
} from "../src/temp-policies";
import { uncoveredActions } from "../src/policy-subsumption";

const STACK_PREFIX = "starkeep";
const APP_ID = "exampleapp";
const ACCOUNT_ID = "111122223333";
const REGION = "us-east-1";

/** Actions the policy Allows that no boundary statement covers. */
function uncovered(policyJson: string, boundary: IamStatement[]): string[] {
  return uncoveredActions(JSON.parse(policyJson), boundary).map(
    (m) => `${m.sid ?? "(no sid)"}: ${m.action}`,
  );
}

describe("temp/runtime policies are subsumed by their boundaries", () => {
  it("temp-install-ddl ⊆ install-ddl boundary", () => {
    expect(
      uncovered(
        buildTempInstallDdlPolicy(STACK_PREFIX),
        installDdlBoundaryStatements(STACK_PREFIX),
      ),
    ).toEqual([]);
  });

  it("temp-install-infra ⊆ install-infra boundary", () => {
    expect(
      uncovered(
        buildTempInstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION),
        installInfraBoundaryStatements(STACK_PREFIX),
      ),
    ).toEqual([]);
  });

  it("temp-uninstall-infra ⊆ install-infra boundary", () => {
    expect(
      uncovered(
        buildTempUninstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION),
        installInfraBoundaryStatements(STACK_PREFIX),
      ),
    ).toEqual([]);
  });

  it("temp-install-infra, temp-uninstall-infra and the address write's policy with the address map ⊆ install-infra boundary", () => {
    for (const policy of [
      buildTempInstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION, "E1DIST"),
      buildTempUninstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION, "E1DIST"),
      buildTempEdgeAddressPolicy(STACK_PREFIX, ACCOUNT_ID),
    ]) {
      expect(uncovered(policy, installInfraBoundaryStatements(STACK_PREFIX))).toEqual([]);
    }
  });

  it("temp-install-infra and temp-uninstall-infra with the address map name the deployment's two functions and no distribution", () => {
    for (const policy of [
      buildTempInstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION, "E1DIST"),
      buildTempUninstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION, "E1DIST"),
    ]) {
      const resources = (
        JSON.parse(policy) as { Statement: Array<{ Sid: string; Resource: unknown }> }
      ).Statement.filter((st) => st.Sid.includes("OwnAddress")).flatMap((st) =>
        ([] as unknown[]).concat(st.Resource),
      );
      expect(resources.sort()).toEqual([
        `arn:aws:cloudfront::${ACCOUNT_ID}:function/${STACK_PREFIX}-app-asset-host`,
        `arn:aws:cloudfront::${ACCOUNT_ID}:function/${STACK_PREFIX}-signed-out-redirect`,
      ]);
      expect(policy).not.toContain("keyvaluestore");
    }
  });

  it("temp-install-infra without the map grants nothing on the edge", () => {
    const policy = buildTempInstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION);
    expect(policy).not.toContain("cloudfront-keyvaluestore");
    expect(policy).not.toContain("cloudfront:UpdateFunction");
  });

  it("temp-install-cloud-data-server ⊆ foundational boundary", () => {
    expect(
      uncovered(
        buildTempInstallCloudDataServerPolicy(STACK_PREFIX, ACCOUNT_ID, REGION),
        foundationalPermissionsBoundaryStatements(STACK_PREFIX),
      ),
    ).toEqual([]);
  });

  it("temp-install-cloud-data-server with a custom domain ⊆ foundational boundary", () => {
    expect(
      uncovered(
        buildTempInstallCloudDataServerPolicy(STACK_PREFIX, ACCOUNT_ID, REGION, [
          "photos.example.com",
        ]),
        foundationalPermissionsBoundaryStatements(STACK_PREFIX),
      ),
    ).toEqual([]);
  });

  it("temp-domain-addresses ⊆ foundational boundary", () => {
    expect(
      uncovered(
        buildTempDomainAddressesPolicy(
          STACK_PREFIX,
          ACCOUNT_ID,
          REGION,
          ["connect.photos.example.com"],
          `${REGION}_pool`,
        ),
        foundationalPermissionsBoundaryStatements(STACK_PREFIX),
      ),
    ).toEqual([]);
  });

  it("per-app runtime policy ⊆ per-app boundary", () => {
    expect(
      uncovered(
        buildRuntimePolicy(STACK_PREFIX, APP_ID, ["image", "video"], true, true),
        appPermissionsBoundaryStatements(STACK_PREFIX, 2),
      ),
    ).toEqual([]);
  });

  it.each(["survey", "move", "cleanup"] as const)(
    "temp-move-objects (%s) ⊆ foundational boundary",
    (work) => {
      const bucket = `${STACK_PREFIX}-files-${ACCOUNT_ID}-${REGION}`;
      expect(
        uncovered(
          buildTempMoveObjectsPolicy(bucket, work),
          foundationalPermissionsBoundaryStatements(STACK_PREFIX),
        ),
      ).toEqual([]);
    },
  );
});
