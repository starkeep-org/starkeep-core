/**
 * scripts/teardown-cloud-data-server.sh must delete only the target
 * deployment's cloud-data-server and apps, report every failed call, and
 * delete nothing on --dry-run. The ambient config describes another
 * deployment, as ~/.starkeep does during a teardown of a test prefix.
 *
 * The script also removes what the install leaves outside Pulumi state: the
 * SecureStrings the installer writes under Manager creds, and the keys it
 * writes into ~/.starkeep/config.json. Neither list is derived from the
 * installer, so those checks read both sides.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloudFrontSigningParameterName, delegationSigningParameterName } from "../src/app-creds";
import {
  REGION,
  SCRIPT_TEST_TIMEOUT,
  backupVault,
  connectAddress,
  createSandbox,
  deployment,
  identifiersOf,
  isReadCall,
  mergeAccounts,
  withSignInAddress,
  type Account,
  type Sandbox,
} from "./helpers/fake-aws";

const live = deployment("live");
const target = deployment("sktest");

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox({
    stackPrefix: "live",
    userPoolId: live.userPools[0].Id,
    identityPoolId: live.identityPools[0].IdentityPoolId,
  });
});
afterEach(() => sandbox.cleanup());

const REPO_ROOT = join(__dirname, "..", "..", "..");
const script = readFileSync(join(REPO_ROOT, "scripts", "teardown-cloud-data-server.sh"), "utf8");
const installCli = readFileSync(
  join(
    REPO_ROOT,
    "packages",
    "admin-installer",
    "src",
    "operations",
    "install-cloud-data-server.ts",
  ),
  "utf8",
);
const uninstallOp = readFileSync(
  join(
    REPO_ROOT,
    "packages",
    "admin-installer",
    "src",
    "operations",
    "uninstall-cloud-data-server.ts",
  ),
  "utf8",
);

/** The keys in the script's STALE list. */
function staleKeys(): string[] {
  const block = /STALE = \[([\s\S]*?)\]/.exec(script)?.[1] ?? "";
  return [...block.matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1]!);
}

const run = (extra: string[], account = mergeAccounts(live, target)) =>
  sandbox.run(
    "teardown-cloud-data-server.sh",
    ["--yes", ...extra, "--prefix", "sktest", "--region", REGION],
    account,
  );

describe("teardown-cloud-data-server.sh", { timeout: SCRIPT_TEST_TIMEOUT }, () => {
  it("deletes the target's resources and never changes the other deployment's", () => {
    const { status, output, calls, account } = run(["--force"]);
    expect(status, output).toBe(0);
    expect(account.lambdas.filter((l) => l.startsWith("sktest-"))).toEqual([]);
    expect(account.logGroups.filter((l) => l.includes("sktest-"))).toEqual([]);
    expect(account.eventRules).toEqual(["live-jobs-tick"]);
    expect(account.apis.map((a) => a.ApiId)).not.toContain("sktestapi");
    expect(account.dsqlClusters.map((c) => c.identifier)).not.toContain("sktestcluster");
    expect(account.distributions.map((d) => d.Id)).not.toContain("ESKTEST");
    expect(account.certificates.map((c) => c.CertificateArn)).not.toContain(
      target.certificates[0].CertificateArn,
    );
    expect(account.buckets).not.toContain(`sktest-files-123456789012-${REGION}`);
    expect(account.curReports).not.toContain("sktest-billing");

    const after = identifiersOf(account);
    for (const id of identifiersOf(live)) expect(after).toContain(id);
    for (const call of calls.filter((c) => !isReadCall(c))) {
      for (const id of identifiersOf(live)) expect(call).not.toContain(id);
    }
  });

  it("deletes every signing SecureString the install writes", () => {
    const { status, output, account } = run(["--force"]);
    expect(status, output).toBe(0);
    for (const name of [
      cloudFrontSigningParameterName("sktest"),
      delegationSigningParameterName("sktest"),
    ]) {
      expect(target.ssmParameters, name).toContain(name);
      expect(account.ssmParameters, name).not.toContain(name);
    }
  });

  it("reports a failed delete of the delegation signing key", () => {
    const name = delegationSigningParameterName("sktest");
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: `ssm delete-parameter --name ${name}`,
      error:
        "An error occurred (AccessDeniedException) when calling the DeleteParameter operation: denied",
    });
    const { status, output } = run(["--force"], account);
    expect(status, output).toBe(1);
    expect(output).toContain(`could not delete ${name}: An error occurred (AccessDeniedException)`);
  });

  it("strips every authorizer id the install writes into config.json", () => {
    // The authorizers die with the gateway, so a kept id points at nothing.
    const written = [...installCli.matchAll(/^\s*([A-Za-z]*[aA]uthorizerId): outputs\./gm)].map(
      (m) => m[1]!,
    );
    expect(written.length).toBeGreaterThan(0);
    const stale = staleKeys();
    for (const key of written) expect(stale, key).toContain(key);
  });

  it("strips every key the cloud data server's uninstall clears from config.json", () => {
    // Both remove the deployment, so a reinstall after either starts from the
    // same config: a kept key, such as the drain windows an update carried
    // from the old own-address edge, would apply to the next deployment.
    const cleared = [...uninstallOp.matchAll(/^\s*delete cleared\.(\w+);/gm)].map((m) => m[1]!);
    expect(cleared).toContain("carriedMoves");
    const stale = staleKeys();
    for (const key of cleared) expect(stale, key).toContain(key);
  });

  it("retries a throttled cluster lookup and finishes", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "dsql list-clusters",
      error:
        "An error occurred (ThrottlingException) when calling the ListClusters operation: Rate exceeded",
      times: 2,
    });
    const { status, output, account: after } = run(["--force"], account);
    expect(status, output).toBe(0);
    expect(output).toContain("aws dsql list-clusters was throttled; retrying in 5s.");
    expect(output).not.toContain("ERROR");
    expect(after.dsqlClusters.map((c) => c.identifier)).not.toContain("sktestcluster");
  });

  it("retries throttled CloudFront and S3 calls and finishes", () => {
    const account = mergeAccounts(live, target);
    account.errors.push(
      {
        match: "cloudfront list-key-groups",
        error:
          "An error occurred (Throttling) when calling the ListKeyGroups operation: Rate exceeded",
        times: 2,
      },
      {
        match: `s3api list-objects-v2 --bucket sktest-files-`,
        error:
          "An error occurred (SlowDown) when calling the ListObjectsV2 operation: Please reduce your request rate.",
        times: 2,
      },
    );
    const { status, output, account: after } = run(["--force"], account);
    expect(status, output).toBe(0);
    expect(output).toContain("aws cloudfront list-key-groups was throttled; retrying in 5s.");
    expect(output).toContain("aws s3api list-objects-v2 was throttled; retrying in 5s.");
    expect(output).not.toContain("ERROR");
    expect(after.buckets).not.toContain(`sktest-files-123456789012-${REGION}`);
  });

  it("deletes the public-site functions too, whose names would block the next install", () => {
    const { status, output } = run(["--force"], mergeAccounts(live, target));
    expect(status, output).toBe(0);
    expect(output).toContain("Function: sktest-signed-out-redirect not found, skipping.");
    expect(output).toContain("Function: sktest-site-paths not found, skipping.");
    expect(output).toContain("Function: sktest-site-headers not found, skipping.");
  });

  it("deletes the common data headers function, whose name would block the next install (CLOUD-SETUP-119)", () => {
    const account = mergeAccounts(live, target);
    account.cloudFrontFunctions.push(
      { Name: "sktest-common-data-headers", keyValueStores: [] },
      { Name: "live-common-data-headers", keyValueStores: [] },
    );
    const { status, output, account: after } = run(["--force"], account);
    expect(status, output).toBe(0);
    expect(after.cloudFrontFunctions.map((f) => f.Name)).toEqual(["live-common-data-headers"]);
  });

  it("lists viewer-response functions among the resources on --dry-run, and deletes nothing (CLOUD-SETUP-118)", () => {
    const before = mergeAccounts(live, target);
    before.cloudFrontFunctions.push({ Name: "sktest-common-data-headers", keyValueStores: [] });
    const { status, output, account } = run(["--dry-run", "--force"], before);
    expect(status, output).toBe(0);
    expect(output).toContain("viewer-request and viewer-response functions");
    expect(account).toEqual(before);
  });

  it("reports a failed lookup of the viewer-request functions rather than skipping them", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "cloudfront describe-function",
      error: "An error occurred (AccessDenied) when calling the DescribeFunction operation: denied",
    });
    const { status, output } = run(["--force"], account);
    expect(status, output).toBe(1);
    expect(output).not.toContain("sktest-signed-out-redirect not found");
    expect(output).toContain(
      "function lookup (sktest-signed-out-redirect): An error occurred (AccessDenied)",
    );
    expect(output).toContain(
      "function lookup (sktest-common-data-file-path): An error occurred (AccessDenied)",
    );
  });

  it("looks up every viewer-request function, the own-address store and the frame header policy, whose names are account-global", () => {
    const { status, output } = run(["--force"], mergeAccounts(live, target));
    expect(status, output).toBe(0);
    for (const fn of [
      "sktest-signed-out-redirect",
      "sktest-common-data-file-path",
      "sktest-common-data-headers",
      // The name that a cloud on the old layout still holds.
      "sktest-shared-file-path",
      "sktest-app-asset-host",
      "sktest-main-address-only",
    ]) {
      expect(output).toContain(`Function: ${fn} not found, skipping.`);
    }
    expect(output).toContain("Response headers policy sktest-frame-options: not found, skipping.");
  });

  describe("the old own-address store (STA-409, CLOUD-SETUP-381)", () => {
    const STORE_ARN = "arn:aws:cloudfront::123456789012:key-value-store/abc123";
    const storeCalls = (calls: string[]) => calls.filter((c) => c.includes("key-value-store"));
    /** The target's two map functions, reading the store when `reads` holds. */
    const withFunctions = (reads: boolean) => {
      const account = mergeAccounts(live, target);
      account.cloudFrontFunctions.push(
        ...["sktest-signed-out-redirect", "sktest-app-asset-host"].map((Name) => ({
          Name,
          keyValueStores: reads ? [STORE_ARN] : [],
        })),
      );
      if (reads) account.keyValueStores.push({ Name: "sktest-own-addresses", ARN: STORE_ARN });
      return account;
    };

    it("deletes the store that the functions still read, after the functions", () => {
      const { status, output, account, calls } = run(["--force"], withFunctions(true));
      expect(status, output).toBe(0);
      expect(output).toContain("Key value store: deleted sktest-own-addresses.");
      expect(account.keyValueStores).toEqual([]);
      expect(account.cloudFrontFunctions).toEqual([]);
      expect(storeCalls(calls)).toEqual([
        expect.stringContaining("cloudfront describe-key-value-store --name sktest-own-addresses"),
        expect.stringContaining("cloudfront delete-key-value-store --name sktest-own-addresses"),
      ]);
      const functionDeletes = calls.flatMap((c, n) =>
        c.startsWith("cloudfront delete-function") ? [n] : [],
      );
      const lastFunctionDelete = Math.max(...functionDeletes);
      expect(lastFunctionDelete).toBeLessThan(
        calls.findIndex((c) => c.startsWith("cloudfront delete-key-value-store")),
      );
    });

    it("makes no store call for a stack whose functions read no store, since every call bills", () => {
      const { status, output, calls } = run(["--force"], withFunctions(false));
      expect(status, output).toBe(0);
      expect(output).toContain("Key value store: sktest-own-addresses not held, skipping.");
      expect(storeCalls(calls)).toEqual([]);
    });

    it("makes no store call when the functions and the Pulumi state are gone", () => {
      const { status, calls } = run(["--force"]);
      expect(status).toBe(0);
      expect(storeCalls(calls)).toEqual([]);
    });

    it("finds the store through the Pulumi state on a rerun after the functions went", () => {
      const account = mergeAccounts(live, target);
      account.keyValueStores.push({ Name: "sktest-own-addresses", ARN: STORE_ARN });
      account.objects.push({
        bucket: `sktest-pulumi-state-123456789012-${REGION}`,
        key: ".pulumi/stacks/sktest-cloud-data-server.json",
        body: JSON.stringify({
          checkpoint: {
            latest: {
              resources: [
                { type: "aws:cloudfront/keyValueStore:KeyValueStore", id: "sktest-own-addresses" },
              ],
            },
          },
        }),
      });
      const { status, output, account: after } = run(["--force"], account);
      expect(status, output).toBe(0);
      expect(output).toContain("Key value store: deleted sktest-own-addresses.");
      expect(after.keyValueStores).toEqual([]);
    });

    it("reports a failed read of the Pulumi state rather than skipping the store", () => {
      const account = mergeAccounts(live, target);
      account.errors.push({
        match: "s3api get-object",
        error: "An error occurred (AccessDenied) when calling the GetObject operation: denied",
      });
      const { status, output } = run(["--force"], account);
      expect(status, output).toBe(1);
      expect(output).toContain("key value store lookup in the Pulumi state");
    });
  });

  it("reports a failed lookup of the own-address store rather than skipping it", () => {
    const account = mergeAccounts(live, target);
    account.cloudFrontFunctions.push({
      Name: "sktest-signed-out-redirect",
      keyValueStores: ["arn:aws:cloudfront::123456789012:key-value-store/abc123"],
    });
    account.errors.push({
      match: "cloudfront describe-key-value-store",
      error:
        "An error occurred (AccessDenied) when calling the DescribeKeyValueStore operation: denied",
    });
    const { status, output } = run(["--force"], account);
    expect(status, output).toBe(1);
    expect(output).toContain(
      "key value store lookup (sktest-own-addresses): An error occurred (AccessDenied)",
    );
  });

  it("keeps a protected cluster without --force, and that is not a failure", () => {
    const { status, output, account } = run([]);
    expect(status, output).toBe(0);
    expect(output).toContain("sktestcluster (protected: kept unless --force");
    expect(account.dsqlClusters.map((c) => c.identifier)).toContain("sktestcluster");
  });

  it("lists the resolved resources on --dry-run, including the apps, and deletes nothing", () => {
    const before = mergeAccounts(live, target);
    const { status, output, calls, account } = run(["--dry-run", "--force"], before);
    expect(status, output).toBe(0);
    for (const id of [
      "sktestapi",
      "sktest-app-cloud-data-server-api",
      "sktestcluster (protected: --force lifts the protection)",
      "livecluster (skipped: belongs to deployment 'live')",
      "ESKTEST",
      target.certificates[0].CertificateArn,
      // From teardown-cloud-apps.sh --dry-run.
      "sktest-app-photos-web",
    ]) {
      expect(output).toContain(id);
    }
    expect(output).toContain("Dry run of Cloud-data-server teardown: nothing was deleted.");
    expect(calls.filter((c) => !isReadCall(c))).toEqual([]);
    expect(account).toEqual(before);
  });

  describe("the notice authorizer (STA-353, CLOUD-SETUP-422)", () => {
    /** Both deployments with an active notice authorizer, and one whose name only starts alike. */
    function withAuthorizers() {
      const account = mergeAccounts(live, target);
      account.iotAuthorizers.push(
        { authorizerName: "live-push", status: "ACTIVE" },
        { authorizerName: "sktest-push", status: "ACTIVE" },
        { authorizerName: "sktest-push-sentinel", status: "ACTIVE" },
      );
      return account;
    }

    it("sets the target's authorizer inactive and deletes it, by its exact name", () => {
      const { status, output, calls, account } = run(["--force"], withAuthorizers());
      expect(status, output).toBe(0);
      expect(account.iotAuthorizers.map((a) => a.authorizerName)).toEqual([
        "live-push",
        "sktest-push-sentinel",
      ]);
      const writes = calls.filter((c) => c.startsWith("iot ") && !isReadCall(c));
      expect(writes).toEqual([
        expect.stringMatching(
          /^iot update-authorizer --authorizer-name sktest-push --status INACTIVE/,
        ),
        expect.stringMatching(/^iot delete-authorizer --authorizer-name sktest-push( |$)/),
      ]);
    });

    it("lists the authorizer on --dry-run and changes nothing", () => {
      const before = withAuthorizers();
      const { status, output, calls, account } = run(["--dry-run", "--force"], before);
      expect(status, output).toBe(0);
      expect(output).toMatch(/Notice auth\s*: sktest-push\n/);
      expect(calls.filter((c) => !isReadCall(c))).toEqual([]);
      expect(account).toEqual(before);
    });

    it("deletes an authorizer that a failed delete already left inactive", () => {
      const account = withAuthorizers();
      account.iotAuthorizers.find((a) => a.authorizerName === "sktest-push")!.status = "INACTIVE";
      const { status, output, account: after } = run(["--force"], account);
      expect(status, output).toBe(0);
      expect(after.iotAuthorizers.map((a) => a.authorizerName)).not.toContain("sktest-push");
    });

    it("skips a deployment without notices", () => {
      const { status, output } = run(["--force"]);
      expect(status, output).toBe(0);
      expect(output).toMatch(/Notice auth\s*: <none>/);
    });
  });

  describe("the sign-in page's own address (STA-300, CLOUD-SETUP-852)", () => {
    const others = withSignInAddress(live, "live");
    const all = () => mergeAccounts(others, withSignInAddress(target, "sktest"));
    const PARAMETER = "/sktest/app-creds/_sign-in-address";
    const [certificate] = target.certificates;
    const poolOf = (account: Account) => account.userPools.find((p) => p.Name === "sktest-auth");
    /** What of the target's address the account still holds. */
    const left = (account: Account) => [
      ...(poolOf(account)?.customDomain ? ["address"] : []),
      ...(account.ssmParameters.includes(PARAMETER) ? ["parameter"] : []),
      ...(account.certificates.some((c) => c.CertificateArn === certificate!.CertificateArn)
        ? ["certificate"]
        : []),
    ];

    it("removes the parameter, the address and then the certificate, and touches no other cloud's", () => {
      const { status, output, calls, account } = run(["--force"], all());
      expect(status, output).toBe(0);
      expect(left(account)).toEqual([]);
      // The pool belongs to the bootstrap.
      expect(poolOf(account)).toBeDefined();
      const order = [
        `ssm delete-parameter --name ${PARAMETER}`,
        "cognito-idp delete-user-pool-domain --domain auth.sktest.example.com",
        "cloudfront delete-distribution",
        "acm delete-certificate --certificate-arn " + certificate!.CertificateArn,
      ].map((call) => calls.findIndex((c) => c.startsWith(call)));
      expect(order, calls.join("\n")).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));

      const after = identifiersOf(account);
      for (const id of identifiersOf(others)) expect(after).toContain(id);
      for (const call of calls.filter((c) => !isReadCall(c))) {
        for (const id of identifiersOf(others)) expect(call).not.toContain(id);
      }
    });

    it("keeps an address of a pool with this name that another deployment's tag names", () => {
      const before = all();
      poolOf(before)!.Tags = { StackPrefix: "live" };
      const { calls } = run(["--force"], before);
      expect(calls.filter((c) => c.includes("delete-user-pool-domain"))).toEqual([]);
    });

    it("keeps an address that the operator gave the pool, under another certificate", () => {
      const before = all();
      const own = { Domain: "login.example.net", CertificateArn: "arn:own" };
      poolOf(before)!.customDomain = own;
      const { status, output, account } = run(["--force"], before);
      expect(status, output).toBe(0);
      expect(poolOf(account)!.customDomain).toEqual(own);
    });

    it("lists the address on --dry-run, and deletes nothing", () => {
      const before = all();
      const { status, output, account } = run(["--dry-run", "--force"], before);
      expect(status, output).toBe(0);
      expect(output).toContain(`Sign-in page : address auth.sktest.example.com, SSM ${PARAMETER}`);
      expect(account).toEqual(before);
    });

    it.each([
      ["cognito-idp list-user-pools", ["address"]],
      ["cognito-idp describe-user-pool ", ["address"]],
      ["cognito-idp describe-user-pool-domain", ["address"]],
      ["cognito-idp delete-user-pool-domain", ["address"]],
      [`ssm delete-parameter --name ${PARAMETER}`, ["parameter"]],
    ])("reports a failed %s, and a rerun leaves nothing", (match, stays) => {
      const before = all();
      before.errors.push({
        match,
        error: "An error occurred (AccessDenied) when calling the operation: denied",
      });
      const failed = run(["--force"], before);
      expect(failed.status, failed.output).toBe(1);
      expect(left(failed.account)).toEqual(expect.arrayContaining(stays));
      failed.account.errors = [];
      const again = run(["--force"], failed.account);
      expect(again.status, again.output).toBe(0);
      expect(left(again.account)).toEqual([]);
    });

    it("deletes a certificate that AWS still held when the earlier run ended", () => {
      const before = all();
      before.certificates.find((c) => c.CertificateArn === certificate!.CertificateArn)!.busyFor =
        1_000;
      const failed = run(["--force"], before);
      expect(failed.status, failed.output).toBe(1);
      expect(left(failed.account)).toEqual(["certificate"]);
      expect(failed.output).toContain("Run this script again in a few minutes.");
      failed.account.certificates.at(-1)!.busyFor = 2;
      const again = run(["--force"], failed.account);
      expect(again.status, again.output).toBe(0);
      expect(left(again.account)).toEqual([]);
    });
  });

  describe("the consent pages' own address (STA-300, CLOUD-SETUP-871)", () => {
    const all = () => mergeAccounts(live, connectAddress("live"), target, connectAddress("sktest"));
    const sktest = connectAddress("sktest");
    const [record] = sktest.hostedZones[0]!.records.slice(-1);
    const certificateArn = sktest.certificates[0]!.CertificateArn;

    /** What of the target's address the account still holds. */
    const left = (account: Account) => ({
      apis: account.apis.filter((a) => a.ApiId.startsWith("sktest")),
      names: account.domainNames.filter((n) => n.DomainName.includes("sktest")),
      records: account.hostedZones.flatMap((z) => z.records).filter((r) => r.Name === record!.Name),
      certificates: account.certificates.filter((c) => c.CertificateArn === certificateArn),
      parameters: account.ssmParameters.filter((p) => p === "/sktest/app-creds/_connect-address"),
    });
    const NOTHING = { apis: [], names: [], records: [], certificates: [], parameters: [] };

    /** The states in which a setup or a removal can stop, from the installer's order. */
    const STOPPED: Record<string, (account: Account) => void> = {
      "a finished setup": () => {},
      "a setup before the parameter": (a) => drop(a, "parameter"),
      "a setup before the record": (a) => drop(a, "parameter", "record"),
      "a setup before the mapping": (a) => drop(a, "parameter", "record", "mapping"),
      "a setup before the name": (a) => drop(a, "parameter", "record", "name"),
      "a setup with a certificate alone": (a) => drop(a, "parameter", "record", "name", "api"),
      "a removal whose certificate AWS still holds": (a) => {
        drop(a, "parameter", "record", "name", "api");
        a.certificates.find((c) => c.CertificateArn === certificateArn)!.busyFor = 5;
      },
    };
    function drop(account: Account, ...parts: string[]): void {
      const name = account.domainNames.find((n) => n.DomainName.includes("sktest"))!;
      for (const part of parts) {
        if (part === "parameter") {
          account.ssmParameters = account.ssmParameters.filter(
            (p) => p !== "/sktest/app-creds/_connect-address",
          );
        } else if (part === "record") {
          for (const z of account.hostedZones)
            z.records = z.records.filter((r) => r.Name !== record!.Name);
        } else if (part === "mapping") name.mappings = [];
        else if (part === "name")
          account.domainNames = account.domainNames.filter((n) => n !== name);
        else account.apis = account.apis.filter((x) => x.ApiId !== "sktestconnectapi");
      }
    }

    it.each(Object.keys(STOPPED))("leaves nothing after %s", (state) => {
      const before = all();
      STOPPED[state]!(before);
      const { status, output, calls, account } = run(["--force"], before);
      expect(status, output).toBe(0);
      expect(left(account)).toEqual(NOTHING);
      // The domain's own record belongs to the stack, and the other
      // deployment's address stays.
      const others = connectAddress("live");
      expect(account.domainNames).toEqual(others.domainNames);
      expect(account.hostedZones[0]).toEqual(others.hostedZones[0]);
      expect(account.hostedZones[1]!.records).toHaveLength(1);
      const after = identifiersOf(account);
      for (const id of identifiersOf(others)) expect(after).toContain(id);
      for (const call of calls.filter((c) => !isReadCall(c))) {
        for (const id of identifiersOf(others)) expect(call).not.toContain(id);
      }
    });

    it("removes the parameter, the record, the name and the API in the installer's order", () => {
      const { output, calls } = run(["--force"], all());
      const order = [
        "ssm delete-parameter --name /sktest/app-creds/_connect-address",
        "route53 change-resource-record-sets",
        "apigatewayv2 delete-api-mapping",
        "apigatewayv2 delete-domain-name",
        "apigatewayv2 delete-api --api-id sktestconnectapi",
        `acm delete-certificate --region ${REGION}`,
      ].map((call) => calls.findIndex((c) => c.startsWith(call)));
      expect(order, output).not.toContain(-1);
      expect(order).toEqual([...order].sort((a, b) => a - b));
    });

    it("lists the address on --dry-run, and deletes nothing", () => {
      const before = all();
      const { status, output, account } = run(["--dry-run", "--force"], before);
      expect(status, output).toBe(0);
      expect(output).toContain(
        "Consent pages: name connect.sktest.example.com with its Route53 record, " +
          `API sktestconnectapi, certificate ${certificateArn}, ` +
          "SSM /sktest/app-creds/_connect-address",
      );
      expect(account).toEqual(before);
    });

    it("keeps a record that somebody pointed elsewhere", () => {
      const before = all();
      const foreign = { ...record, AliasTarget: { DNSName: "other.example.net." } };
      before.hostedZones[1]!.records[1] = foreign;
      const { status, output, account } = run(["--force"], before);
      expect(status, output).toBe(0);
      expect(left(account)).toEqual({ ...NOTHING, records: [foreign] });
    });

    it.each([
      "apigatewayv2 get-domain-names",
      "apigatewayv2 get-domain-name ",
      "route53 list-hosted-zones",
      "route53 list-resource-record-sets",
      "apigatewayv2 delete-domain-name",
    ])("reports a failed %s, and a rerun leaves nothing", (match) => {
      const before = all();
      before.errors.push({
        match,
        error: "An error occurred (AccessDenied) when calling the operation: denied",
      });
      const failed = run(["--force"], before);
      expect(failed.status, failed.output).toBe(1);
      expect(left(failed.account)).toMatchObject({ names: [{}] });
      failed.account.errors = [];
      const again = run(["--force"], failed.account);
      expect(again.status, again.output).toBe(0);
      expect(left(again.account)).toEqual(NOTHING);
    });

    it("keeps the name when its record cannot be deleted, so that a rerun finds both", () => {
      const before = all();
      before.errors.push({
        match: "route53 change-resource-record-sets",
        error: "An error occurred (AccessDenied) when calling the operation: denied",
      });
      const failed = run(["--force"], before);
      expect(failed.status, failed.output).toBe(1);
      expect(left(failed.account)).toMatchObject({ records: [record], names: [{}] });
      failed.account.errors = [];
      const again = run(["--force"], failed.account);
      expect(again.status, again.output).toBe(0);
      expect(left(again.account)).toEqual(NOTHING);
    });

    it("reports a certificate that AWS holds for too long, and says what to do", () => {
      const before = all();
      before.certificates.find((c) => c.CertificateArn === certificateArn)!.busyFor = 1000;
      const { status, output, account } = run(["--force"], before);
      expect(status, output).toBe(1);
      expect(left(account)).toMatchObject({ names: [], records: [], certificates: [{}] });
      expect(output).toContain(`could not delete certificate ${certificateArn}`);
      expect(output).toContain("Run this script again in a few minutes.");
    });
  });

  it("reports a failed delete, still deletes the rest, and exits 1", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "dsql delete-cluster --identifier sktestcluster",
      error:
        "An error occurred (InternalServerException) when calling the DeleteCluster operation: boom",
    });
    const result = run(["--force"], account);
    expect(result.status, result.output).toBe(1);
    expect(result.output).toContain(
      "could not delete DSQL cluster sktestcluster: An error occurred (InternalServerException)",
    );
    expect(result.output).toContain("Cloud-data-server teardown finished, but these steps failed:");
    expect(result.account.buckets).not.toContain(`sktest-files-123456789012-${REGION}`);
  });

  it("fails when a lookup fails, rather than reporting nothing to delete", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "dsql list-clusters",
      error:
        "An error occurred (AccessDeniedException) when calling the ListClusters operation: denied",
    });
    const { status, output } = run(["--force"], account);
    expect(status, output).toBe(1);
    expect(output).toContain("aws dsql list-clusters: An error occurred (AccessDeniedException)");
  });

  it("skips the cost report without a failure where a control policy denies the report read (CLOUD-SETUP-119)", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "cur describe-report-definitions",
      error:
        "An error occurred (AccessDeniedException) when calling the DescribeReportDefinitions " +
        "operation: User: arn:aws:sts::123456789012:assumed-role/x/y is not authorized to perform: " +
        "cur:DescribeReportDefinitions with an explicit deny in a service control policy",
    });
    const { status, output } = run(["--force"], account);
    expect(status, output).toBe(0);
    expect(output).toContain("The account allows no cost report, skipping.");
    expect(output).toContain("Cloud-data-server teardown complete.");
  });

  it("still records any other failure of the cost report lookup", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "cur describe-report-definitions",
      error:
        "An error occurred (AccessDeniedException) when calling the DescribeReportDefinitions " +
        "operation: User: arn:aws:sts::123456789012:assumed-role/x/y is not authorized to perform: " +
        "cur:DescribeReportDefinitions because no identity-based policy allows the action",
    });
    const { status, output } = run(["--force"], account);
    expect(status, output).toBe(1);
    expect(output).toContain("aws cur describe-report-definitions: An error occurred");
  });

  it("deletes a billing bucket that turning the report off kept, with its files (CLOUD-SETUP-119)", () => {
    const account = mergeAccounts(live, target);
    account.curReports = account.curReports.filter((n) => n !== "sktest-billing");
    const result = run(["--force"], account);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(`Deleted sktest-billing-123456789012-${REGION}.`);
    expect(result.account.buckets).not.toContain(`sktest-billing-123456789012-${REGION}`);
    expect(result.account.curReports).toEqual(["live-billing"]);
  });

  it("treats resources that are already gone as deleted", () => {
    const { status, output } = run(["--force"], mergeAccounts(live));
    expect(status, output).toBe(0);
    expect(output).toContain("Cloud-data-server teardown complete.");
  });

  describe("the database's backups (STA-309, CLOUD-SETUP-244)", () => {
    const withThirty = () => {
      const before = mergeAccounts(live, target);
      before.backupVaults = [backupVault("live"), backupVault("sktest", 30)];
      return before;
    };

    it("keeps the backups and the schedule, and says how many it kept and until when", () => {
      const before = withThirty();
      const { status, output, calls, account } = run(["--force"], before);
      expect(status, output).toBe(0);
      expect(output).toContain("Kept 30 backups of the database. The last expires on 2027-01-07.");
      expect(calls.filter((c) => c.startsWith("backup delete-"))).toEqual([]);
      expect(account.backupVaults).toEqual(before.backupVaults);
      expect(account.backupPlans).toEqual(before.backupPlans);
    });

    it("lists the backups as kept on a dry run, and deletes nothing", () => {
      const before = withThirty();
      const { status, output, calls, account } = run(["--dry-run", "--force"], before);
      expect(status, output).toBe(0);
      expect(output).toContain(
        "Backups      : sktest-backups, 30 backups, kept until each expires",
      );
      expect(output).toContain("sktest-rp30 (expires 2027-01-07)");
      expect(calls.filter((c) => !isReadCall(c))).toEqual([]);
      expect(account).toEqual(before);
    });

    it("says nothing about kept backups when the deployment has none", () => {
      const before = mergeAccounts(live, target);
      before.backupVaults = before.backupVaults.filter(
        (v) => v.BackupVaultName !== "sktest-backups",
      );
      const { status, output } = run(["--force"], before);
      expect(status, output).toBe(0);
      expect(output).not.toContain("Kept ");
      expect(output).toContain("Backups      : <none>");
    });
  });
});
