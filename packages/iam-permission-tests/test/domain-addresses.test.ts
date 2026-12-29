/**
 * The temporary policy for the cloud's own addresses (STA-300) reaches these
 * addresses and nothing beside them: no other domain name of API Gateway, no
 * other record, no certificate of another cloud, no other function, no other
 * user pool, and no distribution by a call of the role's own.
 */
import { describe, expect, test } from "vitest";
import { CUSTOM_DOMAIN, buildContext } from "../src/contexts";
import { simulateOne } from "../src/simulate";

const INPUT = { stackPrefix: "starkeep", accountId: "000000000000", region: "us-east-2" };
const HOST = `connect.${CUSTOM_DOMAIN}`;
const NAMES = "arn:aws:apigateway:us-east-2::/domainnames";
const RECORDS = "route53:ChangeResourceRecordSetsNormalizedRecordNames";
const TYPES = "route53:ChangeResourceRecordSetsRecordTypes";

async function verdict(
  action: string,
  resource: string,
  contextVariables?: Record<string, string | string[]>,
) {
  const ctx = buildContext("domain-addresses", INPUT);
  return (await simulateOne(ctx, INPUT.accountId, action, resource, contextVariables)).verdict;
}

describe("domain-addresses", () => {
  test.each([
    ["the domain itself", CUSTOM_DOMAIN],
    ["another name under the domain", `photos.${CUSTOM_DOMAIN}`],
    ["a longer name that starts alike", `${HOST}.example.net`],
    ["another domain's address", "connect.example.net"],
  ])("deletes no domain name for %s", async (_label, name) => {
    expect(await verdict("apigateway:DELETE", `${NAMES}/${name}`)).toBe("ImplicitlyDenied");
  });

  test.each([
    ["the domain's own record", [CUSTOM_DOMAIN], ["A"]],
    ["the wildcard's neighbour", [`photos.${CUSTOM_DOMAIN}`], ["A"]],
    ["a batch mixing the address with another name", [HOST, CUSTOM_DOMAIN], ["A"]],
    ["a record of another type", [HOST], ["TXT"]],
  ])("writes no record for %s", async (_label, names, types) => {
    const zone = "arn:aws:route53:::hostedzone/ZONE1";
    expect(
      await verdict("route53:ChangeResourceRecordSets", zone, {
        [RECORDS]: names,
        [TYPES]: types,
      }),
    ).toBe("ImplicitlyDenied");
  });

  test.each([
    ["an app's certificate", "starkeep", "photos"],
    ["another deployment's certificate", "other", "connect-address"],
    ["another deployment's distribution certificate", "other", "cloud-data-server"],
  ])("does not delete %s", async (_label, prefix, appId) => {
    expect(
      await verdict("acm:DeleteCertificate", "arn:aws:acm:us-east-2:000000000000:certificate/x", {
        "aws:ResourceTag/starkeep:stackPrefix": prefix,
        "aws:ResourceTag/starkeep:appId": appId,
      }),
    ).toBe("ImplicitlyDenied");
  });

  // The policy may delete a certificate with the cloud's own tags, and ACM
  // refuses while the distribution holds it. The same tags open no gateway.
  test("does not delete the cloud's own gateway", async () => {
    expect(
      await verdict("apigateway:DELETE", "arn:aws:apigateway:us-east-2::/apis/abc123", {
        "aws:ResourceTag/starkeep:stackPrefix": "starkeep",
        "aws:ResourceTag/starkeep:appId": "cloud-data-server",
      }),
    ).not.toBe("Allowed");
  });

  test("gives no address to another user pool", async () => {
    const pool = "arn:aws:cognito-idp:us-east-2:000000000000:userpool/us-east-2_other";
    for (const action of ["CreateUserPoolDomain", "DeleteUserPoolDomain"]) {
      expect(await verdict(`cognito-idp:${action}`, pool)).toBe("ImplicitlyDenied");
    }
  });

  test("changes no distribution by the role's own call", async () => {
    const distribution = "arn:aws:cloudfront::000000000000:distribution/E1";
    for (const variables of [undefined, { "aws:ViaAWSService": "false" }]) {
      expect(await verdict("cloudfront:UpdateDistribution", distribution, variables)).toBe(
        "ImplicitlyDenied",
      );
    }
  });

  test("opens no other function to a caller", async () => {
    expect(
      await verdict(
        "lambda:AddPermission",
        "arn:aws:lambda:us-east-2:000000000000:function:starkeep-app-cloud-data-server-dispatcher",
      ),
    ).toBe("ImplicitlyDenied");
  });
});
