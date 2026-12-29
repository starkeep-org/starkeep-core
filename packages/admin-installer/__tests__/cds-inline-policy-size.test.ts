/**
 * The cloud-data-server role's inline policies must fit AWS's quota together.
 *
 * IAM caps the inline policies of one role at 10,240 characters in total,
 * whitespace excluded. During an install the role holds three: the standing
 * runtime and broker-power policies, and the temp-install policy, which is the
 * largest by far. Before the custom domain the three came to within 14
 * characters of the quota at the default prefix, so any new install-time grant
 * has to make room. Over the quota, PutRolePolicy refuses the temp policy and
 * the install stops before it changes anything.
 *
 * A custom domain's record-name condition grows with the domain's length, and
 * a change of domain names two domains, so the quota caps how long a domain
 * can be. These cases are the ones that must keep fitting.
 */
import { describe, expect, it } from "vitest";
import { MAX_STACK_PREFIX_LENGTH } from "@starkeep/aws-bootstrap";
import {
  ROLE_INLINE_POLICY_QUOTA,
  buildBrokerPowerPolicy,
  cloudDataServerInlinePolicySize as inlineTotal,
  customDomainPolicyFits,
} from "../src/iam";
import {
  buildRuntimePolicy,
  buildTempDomainAddressesPolicy,
  buildTempInstallCloudDataServerPolicy,
  buildTempMoveObjectsPolicy,
} from "../src/temp-policies";
import { validateCustomDomain } from "../src/custom-domain";

/** The longest region name, which the Pulumi state bucket's name embeds. */
const LONGEST_REGION = "ap-southeast-2";
const LONGEST_PREFIX = "x".repeat(MAX_STACK_PREFIX_LENGTH);

/** A valid host name of exactly `length` characters (at least 6). */
function domainOf(length: number, tag = "a"): string {
  const labels: string[] = [];
  let left = length - ".com".length;
  while (left > 0) {
    // Never leave a single character, which a dot alone would have to fill.
    const label = left > 63 ? (left - 63 === 1 ? 61 : 63) : left;
    labels.push(tag.repeat(label));
    left -= label + 1;
  }
  return validateCustomDomain(`${labels.join(".")}.com`);
}

describe("cloud-data-server role inline policies", () => {
  it("fit with no custom domain at the longest allowed prefix", () => {
    expect(inlineTotal(LONGEST_PREFIX, LONGEST_REGION, [])).toBeLessThanOrEqual(
      ROLE_INLINE_POLICY_QUOTA,
    );
  });

  it("fit with the object move's policy, which no install holds at the same time", () => {
    const size = (doc: string) => doc.replace(/\s/g, "").length;
    const bucket = `${LONGEST_PREFIX}-files-000000000000-${LONGEST_REGION}`;
    const total =
      size(buildRuntimePolicy(LONGEST_PREFIX, "cloud-data-server", [], false, false)) +
      size(buildBrokerPowerPolicy(LONGEST_PREFIX, "000000000000")) +
      size(buildTempMoveObjectsPolicy(bucket, "cleanup"));
    expect(total).toBeLessThanOrEqual(ROLE_INLINE_POLICY_QUOTA);
  });

  // `connect.` takes 8 of the 253 characters a DNS name may have.
  it.each([8, 16])(
    "fit with the policy of the cloud's own addresses for two of the longest domains, prefix of %i",
    (length) => {
      const size = (doc: string) => doc.replace(/\s/g, "").length;
      const prefix = "x".repeat(length);
      const total =
        size(buildRuntimePolicy(prefix, "cloud-data-server", [], false, false)) +
        size(buildBrokerPowerPolicy(prefix, "000000000000")) +
        size(
          buildTempDomainAddressesPolicy(
            prefix,
            "000000000000",
            LONGEST_REGION,
            [`connect.${domainOf(245, "a")}`, `connect.${domainOf(245, "b")}`],
            // The longest id that Cognito gives a pool.
            `${LONGEST_REGION}_${"x".repeat(55 - LONGEST_REGION.length - 1)}`,
          ),
        );
      // The spare characters are for a right that AWS turns out to need.
      expect(total).toBeLessThanOrEqual(ROLE_INLINE_POLICY_QUOTA - 2_000);
    },
  );

  // The wildcard name's record grant (STA-95) costs a domain's length again,
  // so the quota now caps one domain below DNS's 253 characters. A longer one
  // gets the "too long" refusal (CLOUD-SETUP-089). The notice grants (STA-353)
  // took 174 characters, which lowered the cap from 240 to 182. The landed
  // objects' alias, with a shorter invoke config pattern, raised it to 183.
  it("fit with one 183-character domain", () => {
    const domain = domainOf(183);
    expect(domain).toHaveLength(183);
    expect(customDomainPolicyFits(LONGEST_PREFIX, LONGEST_REGION, [domain])).toBe(true);
  });

  it("refuse one 184-character domain, so the installer must check", () => {
    expect(customDomainPolicyFits(LONGEST_PREFIX, LONGEST_REGION, [domainOf(184)])).toBe(false);
  });

  it("fit during a change between two domains totalling 176 characters", () => {
    const first = domainOf(88, "a");
    const second = domainOf(88, "b");
    expect(first.length + second.length).toBe(176);
    expect(customDomainPolicyFits(LONGEST_PREFIX, LONGEST_REGION, [first, second])).toBe(true);
  });

  it("refuse a change between two domains totalling 178 characters", () => {
    expect(
      customDomainPolicyFits(LONGEST_PREFIX, LONGEST_REGION, [
        domainOf(89, "a"),
        domainOf(89, "b"),
      ]),
    ).toBe(false);
  });

  it("refuse two 253-character domains, so the installer must check", () => {
    expect(
      customDomainPolicyFits(LONGEST_PREFIX, LONGEST_REGION, [
        domainOf(253, "a"),
        domainOf(253, "b"),
      ]),
    ).toBe(false);
  });
});

describe("temp-install S3 statements", () => {
  type Statement = { Sid: string; Action: string[]; Resource: string | string[] };
  const statements = (
    JSON.parse(buildTempInstallCloudDataServerPolicy("starkeep", "111122223333", "us-east-2")) as {
      Statement: Statement[];
    }
  ).Statement;
  const bySid = (sid: string) => statements.find((s) => s.Sid === sid)!;

  it("give the billing bucket its own statement, which reads and writes no object", () => {
    const billing = bySid("TempInstallBillingBucket");
    expect(billing.Resource).toBe("arn:aws:s3:::starkeep-billing-*");
    expect([...billing.Action].sort()).toEqual(
      [
        "s3:CreateBucket",
        "s3:DeleteBucket",
        "s3:ListBucket",
        "s3:ListBucketVersions",
        "s3:DeleteObject*",
        "s3:GetBucket*",
        "s3:Get*Configuration",
        "s3:PutBucketPolicy",
        "s3:DeleteBucketPolicy",
        "s3:PutBucketTagging",
        "s3:PutBucketVersioning",
        "s3:PutBucketPublicAccessBlock",
        "s3:PutBucketOwnershipControls",
        "s3:PutEncryptionConfiguration",
      ].sort(),
    );
  });

  it("hold the files-bucket statement to the files bucket", () => {
    expect(bySid("TempInstallS3Bucket").Resource).toBe("arn:aws:s3:::starkeep-files-*");
  });

  it("read bucket settings through patterns that admit no object action", () => {
    for (const s of statements) {
      for (const action of [s.Action].flat()) {
        expect(action, s.Sid).not.toBe("s3:Get*");
      }
    }
  });
});

// STA-353: the notice grants. The install creates the deployment's notice
// authorizer and reads the account's IoT endpoint; the broker publishes to the
// deployment's notice topics. Each grant names the deployment's prefix.
describe("notice grants", () => {
  type Statement = { Sid: string; Action: string | string[]; Resource: string | string[] };
  const temp = (
    JSON.parse(buildTempInstallCloudDataServerPolicy("starkeep", "111122223333", "us-east-2")) as {
      Statement: Statement[];
    }
  ).Statement;
  const broker = (
    JSON.parse(buildBrokerPowerPolicy("starkeep", "111122223333")) as { Statement: Statement[] }
  ).Statement;
  const iotStatements = (statements: Statement[]) =>
    statements.filter((s) => [s.Action].flat().some((a) => a.startsWith("iot:")));

  it("give the install every IoT verb on the deployment's authorizer alone, and the endpoint read", () => {
    expect(iotStatements(temp).map((s) => s.Sid)).toEqual([
      "TempInstallJobsTick",
      "TempInstallLogsList",
    ]);
    expect(temp.find((s) => s.Sid === "TempInstallJobsTick")).toMatchObject({
      Action: ["events:*", "iot:*"],
      Resource: [
        "arn:aws:events:*:111122223333:rule/starkeep-jobs-tick",
        "arn:aws:iot:*:111122223333:authorizer/starkeep-push",
      ],
    });
    expect(temp.find((s) => s.Sid === "TempInstallLogsList")).toMatchObject({
      Action: ["logs:DescribeLogGroups", "iot:DescribeEndpoint"],
      Resource: "*",
    });
  });

  it("give the broker iot:Publish on the deployment's notice topics alone", () => {
    const [statement] = iotStatements(broker);
    expect(iotStatements(broker)).toHaveLength(1);
    expect(statement!.Action).toContain("iot:Publish");
    expect([statement!.Action].flat().filter((a) => a.startsWith("iot:"))).toEqual(["iot:Publish"]);
    expect([statement!.Resource].flat().filter((r) => r.startsWith("arn:aws:iot:"))).toEqual([
      "arn:aws:iot:*:111122223333:topic/starkeep/starkeep/*",
    ]);
  });
});
