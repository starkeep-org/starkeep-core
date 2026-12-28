/**
 * The temporary policy for the consent pages' address (STA-300) reaches this
 * address and nothing beside it: no other domain name of API Gateway, no other
 * record, no certificate without the address's tag, and no other function.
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
    ["the distribution's certificate", "starkeep", "cloud-data-server"],
    ["another deployment's certificate", "other", "connect-address"],
  ])("does not delete %s", async (_label, prefix, appId) => {
    expect(
      await verdict("acm:DeleteCertificate", "arn:aws:acm:us-east-2:000000000000:certificate/x", {
        "aws:ResourceTag/starkeep:stackPrefix": prefix,
        "aws:ResourceTag/starkeep:appId": appId,
      }),
    ).toBe("ImplicitlyDenied");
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
