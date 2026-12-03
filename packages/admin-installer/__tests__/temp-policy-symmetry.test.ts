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
  buildTempInstallDdlPolicy,
  buildTempInstallInfraPolicy,
  buildTempUninstallInfraPolicy,
  buildTempInstallCloudDataServerPolicy,
  buildTempOwnDistributionPolicy,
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

  it("temp-install-infra and temp-uninstall-infra with the own-address store ⊆ install-infra boundary", () => {
    const store = "arn:aws:cloudfront::111122223333:key-value-store/abc";
    for (const policy of [
      buildTempInstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION, store),
      buildTempUninstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION, store),
    ]) {
      expect(uncovered(policy, installInfraBoundaryStatements(STACK_PREFIX))).toEqual([]);
      const statement = (
        JSON.parse(policy) as { Statement: Array<{ Sid: string; Resource: unknown }> }
      ).Statement.find((st) => st.Sid.endsWith("OwnAddress"));
      // The temp policy names the deployment's one store, never every store.
      expect(statement?.Resource).toBe(store);
    }
  });

  it("temp-own-distribution, for one app and for the platform's sync, ⊆ install-infra boundary (STA-95 PR 6)", () => {
    const store = "arn:aws:cloudfront::111122223333:key-value-store/abc";
    for (const appId of [APP_ID, undefined]) {
      expect(
        uncovered(
          buildTempOwnDistributionPolicy(STACK_PREFIX, appId, ACCOUNT_ID, REGION, store),
          installInfraBoundaryStatements(STACK_PREFIX),
        ),
        String(appId),
      ).toEqual([]);
    }
  });

  it("fits an own-distribution install beside another install in install-infra's 10,240-character inline total", () => {
    // IAM caps a role's inline policies at 10,240 characters in total. A
    // second own-distribution install at the same time waits for room
    // (attachOwnDistributionPolicy in own-distribution.ts).
    const store = "arn:aws:cloudfront::111122223333:key-value-store/0123456789abcdef0123456789abcdef";
    const prefix = "p".repeat(16);
    const [own, other] = ["a".repeat(24), "b".repeat(24)];
    const docs = [
      buildTempInstallInfraPolicy(prefix, own, ACCOUNT_ID, REGION, store),
      buildTempOwnDistributionPolicy(prefix, own, ACCOUNT_ID, REGION, store, {
        besideInstall: true,
      }),
      buildTempInstallInfraPolicy(prefix, other, ACCOUNT_ID, REGION, store),
    ];
    const total = docs.reduce((n, doc) => n + doc.replace(/\s/g, "").length, 0);
    expect(total).toBeLessThanOrEqual(10_240);
  });

  it("leaves out beside an install what the install's own policy grants", () => {
    const store = "arn:aws:cloudfront::111122223333:key-value-store/abc";
    const sids = (doc: string) =>
      (JSON.parse(doc) as { Statement: { Sid: string }[] }).Statement.map((st) => st.Sid);
    const beside = sids(
      buildTempOwnDistributionPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION, store, {
        besideInstall: true,
      }),
    );
    expect(beside).toEqual([
      "TempOwnDistributionOriginSecret",
      "TempOwnDistributionCreate",
      "TempOwnDistributionTagOnCreate",
      "TempOwnDistribution",
    ]);
  });

  it("temp-install-infra without the store grants nothing on it", () => {
    expect(buildTempInstallInfraPolicy(STACK_PREFIX, APP_ID, ACCOUNT_ID, REGION)).not.toContain(
      "cloudfront-keyvaluestore",
    );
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

  it("per-app runtime policy ⊆ per-app boundary", () => {
    expect(
      uncovered(
        buildRuntimePolicy(STACK_PREFIX, APP_ID, ["image", "video"], true, true),
        appPermissionsBoundaryStatements(STACK_PREFIX),
      ),
    ).toEqual([]);
  });
});
