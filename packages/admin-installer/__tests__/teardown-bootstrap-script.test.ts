/**
 * scripts/teardown-bootstrap.sh must delete only the deployment it tears down.
 * The ambient config.json usually describes the operator's real deployment, so
 * a teardown of a test prefix must never touch that config's resources, above
 * all its Cognito pools.
 *
 * Each test runs the real script chain (bootstrap → cloud-data-server → apps)
 * against the fake `aws` CLI in ./helpers/fake-aws.ts.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ACCOUNT_ID,
  REGION,
  backupVault,
  connectAddress,
  SCRIPT_TEST_TIMEOUT,
  createSandbox,
  deployment,
  emptyAccount,
  identifiersOf,
  isReadCall,
  mergeAccounts,
  withSignInAddress,
  type Account,
  type Sandbox,
} from "./helpers/fake-aws";

const live = deployment("live");
const target = deployment("sktest");
const LIVE_USER_POOL = live.userPools[0].Id;
const LIVE_IDENTITY_POOL = live.identityPools[0].IdentityPoolId;
const TEST_USER_POOL = target.userPools[0].Id;
const TEST_IDENTITY_POOL = target.identityPools[0].IdentityPoolId;

let sandbox: Sandbox;
beforeEach(() => {
  // The ambient config describes the live deployment, as ~/.starkeep does.
  sandbox = createSandbox({
    stackPrefix: "live",
    userPoolId: LIVE_USER_POOL,
    identityPoolId: LIVE_IDENTITY_POOL,
  });
});
afterEach(() => sandbox.cleanup());

function runTeardown(prefix: string, account: Account, extra: string[] = []) {
  return sandbox.run(
    "teardown-bootstrap.sh",
    ["--yes", ...extra, "--prefix", prefix, "--region", REGION],
    account,
  );
}

const destructive = (calls: string[]) => calls.filter((c) => !isReadCall(c));

describe("teardown-bootstrap.sh", { timeout: SCRIPT_TEST_TIMEOUT }, () => {
  it("deletes the target deployment and never changes the config's deployment", () => {
    const { status, output, calls, account } = runTeardown("sktest", mergeAccounts(live, target), [
      "--force",
      "--delete-backups",
    ]);
    expect(status, output).toBe(0);
    // Every resource of the target is gone, and every resource of the live
    // deployment survived.
    expect(identifiersOf(account).sort()).toEqual(identifiersOf(live).sort());
    for (const call of destructive(calls)) {
      for (const id of identifiersOf(live)) expect(call).not.toContain(id);
    }
    expect(output).toContain(`${LIVE_USER_POOL} still exists.`);
    expect(output).toContain(`${LIVE_IDENTITY_POOL} still exists.`);
    expect(output).toContain("Bootstrap teardown complete.");
  });

  it("leaves nothing of the consent pages' own address, also after a stopped setup (CLOUD-SETUP-871)", () => {
    const others = connectAddress("live");
    const stopped = connectAddress("sktest");
    stopped.ssmParameters = [];
    stopped.domainNames[0]!.mappings = [];
    for (const address of [connectAddress("sktest"), stopped]) {
      const { status, output, account } = runTeardown(
        "sktest",
        mergeAccounts(live, others, target, address),
        ["--force", "--delete-backups"],
      );
      expect(status, output).toBe(0);
      expect(identifiersOf(account).sort()).toEqual(
        identifiersOf(mergeAccounts(live, others)).sort(),
      );
      expect(account.hostedZones[1]!.records.map((r) => r.Name)).toEqual(["sktest.example.com."]);
    }
  });

  it("deletes the sign-in page's own address before the pool, and never another cloud's (CLOUD-SETUP-852)", () => {
    const others = withSignInAddress(live, "live");
    const ours = withSignInAddress(target, "sktest");
    // Under a certificate that the cloud does not know, only this script may
    // delete the address, because the pool cannot go before it.
    const operators = structuredClone(ours);
    operators.userPools[0]!.customDomain = {
      Domain: "login.example.net",
      CertificateArn: "arn:own",
    };
    for (const cloud of [ours, operators]) {
      const { status, output, calls, account } = runTeardown(
        "sktest",
        mergeAccounts(others, cloud),
        ["--force", "--delete-backups"],
      );
      expect(status, output).toBe(0);
      expect(identifiersOf(account).sort()).toEqual(identifiersOf(others).sort());
      const at = (call: string) => calls.findIndex((c) => c.startsWith(call));
      const address = at("cognito-idp delete-user-pool-domain");
      expect(address).toBeGreaterThan(-1);
      expect(address).toBeLessThan(at("cloudformation delete-stack"));
      expect(address).toBeLessThan(at("cognito-idp delete-user-pool "));
      for (const call of destructive(calls)) {
        for (const id of identifiersOf(others)) expect(call).not.toContain(id);
      }
    }
  });

  it("finishes on a rerun after AWS refused to delete the sign-in page's address (CLOUD-SETUP-852)", () => {
    const before = mergeAccounts(live, withSignInAddress(target, "sktest"));
    before.errors.push({
      match: "cognito-idp delete-user-pool-domain",
      error: "An error occurred (InternalErrorException) when calling the operation: again",
    });
    const failed = runTeardown("sktest", before, ["--force", "--delete-backups"]);
    expect(failed.status, failed.output).toBe(1);
    expect(failed.account.userPools.map((p) => p.Id)).toContain(TEST_USER_POOL);
    failed.account.errors = [];
    const again = runTeardown("sktest", failed.account, ["--force", "--delete-backups"]);
    expect(again.status, again.output).toBe(0);
    expect(identifiersOf(again.account).sort()).toEqual(identifiersOf(live).sort());
  });

  it("lists the sign-in page's own address on --dry-run", () => {
    const account = mergeAccounts(live, withSignInAddress(target, "sktest"));
    const { status, output } = runTeardown("sktest", account, ["--dry-run"]);
    expect(status, output).toBe(0);
    expect(output).toMatch(/Sign-in address.*auth\.sktest\.example\.com/);
  });

  it("lists every layer's resources on --dry-run and deletes nothing", () => {
    const before = mergeAccounts(live, target);
    // A certificate an earlier, failed run left: only the bootstrap's own
    // sweep deletes it.
    const leftoverCert = "arn:aws:acm:us-east-1:123456789012:certificate/sktest-leftover";
    before.certificates.push({
      CertificateArn: leftoverCert,
      DomainName: "old.sktest.example.com",
      Tags: { "starkeep:stackPrefix": "sktest" },
    });
    const { status, output, calls, account } = runTeardown("sktest", before, ["--dry-run"]);
    expect(status, output).toBe(0);
    for (const id of [
      TEST_USER_POOL,
      TEST_IDENTITY_POOL,
      "sktestcluster",
      "sktest-app-photos-web",
      // The bootstrap layer's own sweeps.
      "/sktest/app-creds/photos",
      "/sktest/platform/deployment-settings",
      leftoverCert,
    ]) {
      expect(output).toContain(id);
    }
    for (const [label, name] of BOOTSTRAP_RESOURCES) {
      expect(output).toContain(marked("present", label, name));
    }
    expect(output).toContain(marked("present", "Cognito User Pool", TEST_USER_POOL));
    expect(output).toContain(marked("present", "Cognito Identity Pool", TEST_IDENTITY_POOL));
    expect(output).toContain(marked("present", "SSM parameter", "/sktest/app-creds/photos"));
    expect(output).toContain(marked("present", "Certificate", leftoverCert));
    expect(output).not.toContain("Nothing to delete");
    expect(output).toContain("Dry run of Bootstrap teardown: nothing was deleted.");
    expect(destructive(calls)).toEqual([]);
    expect(account).toEqual(before);
  });

  // The bootstrap layer's resources that the teardown names without a lookup,
  // as "<label>", "<name>" pairs of its listing.
  const BOOTSTRAP_RESOURCES: [string, string][] = [
    ["CloudFormation stack", `sktest-bootstrap  (region: ${REGION})`],
    ...target.buckets
      .filter((b) => /^sktest-(pulumi-state|artifacts|app-assets)-/.test(b))
      .map((b): [string, string] => ["S3 bucket", b]),
    ["SSM parameter", "/sktest/pulumi/passphrase"],
    ...["app-admin", "manager", "install-ddl", "install-infra"].map((r): [string, string] => [
      "IAM role",
      `sktest-${r}-role`,
    ]),
    ...["app", "foundational", "install-ddl", "install-infra"].map((p): [string, string] => [
      "IAM policy",
      `sktest-${p}-permissions-boundary`,
    ]),
  ];
  // One line of a dry run's bootstrap listing.
  const marked = (mark: string, label: string, name: string) =>
    `    ${mark.padEnd(8)} ${label.padEnd(21)}: ${name}`;

  it("marks every bootstrap resource absent on --dry-run and says the layer holds nothing to delete", () => {
    const before = mergeAccounts(live);
    const { status, output, calls, account } = runTeardown("sktest", before, ["--dry-run"]);
    expect(status, output).toBe(0);
    for (const [label, name] of [
      ...BOOTSTRAP_RESOURCES,
      ["SSM parameters", "/sktest/app-creds/*"],
      ["SSM parameters", "/sktest/platform/*"],
      ["Certificates", "tagged starkeep:stackPrefix=sktest (us-east-1)"],
      ["Cognito User Pool", "sktest-auth"],
      ["Cognito Identity Pool", "sktest_admin"],
    ]) {
      expect(output).toContain(marked("absent", label, name));
    }
    expect(output).not.toMatch(/^ {4}present /m);
    expect(output.trimEnd().split("\n").at(-1)).toBe("Nothing to delete in the bootstrap layer.");
    expect(destructive(calls)).toEqual([]);
    expect(account).toEqual(before);
  });

  it("marks each bootstrap resource present or absent on --dry-run of a partial teardown", () => {
    const before = mergeAccounts(live, target);
    delete before.stacks["sktest-bootstrap"];
    before.roles = before.roles.filter((r) => !r.RoleName.startsWith("sktest-"));
    before.buckets = before.buckets.filter((b) => !/^sktest-(pulumi-state|app-assets)-/.test(b));
    before.policies = before.policies.filter(
      (p) => !p.includes("/sktest-") || p.endsWith("/sktest-foundational-permissions-boundary"),
    );
    const { status, output } = runTeardown("sktest", before, ["--dry-run"]);
    expect(status, output).toBe(0);
    for (const [label, name] of BOOTSTRAP_RESOURCES) {
      const left =
        name.startsWith("sktest-artifacts-") ||
        name === "sktest-foundational-permissions-boundary" ||
        name === "/sktest/pulumi/passphrase";
      expect(output).toContain(marked(left ? "present" : "absent", label, name));
    }
    expect(output).not.toContain("Nothing to delete");
  });

  // Errors other than "not found" from the dry run's reads and lookups.
  const READ_ERRORS = [
    {
      match: "s3api head-bucket --bucket sktest-pulumi-state-",
      error: "An error occurred (403) when calling the HeadBucket operation: Forbidden",
    },
    {
      match: "iam get-role --role-name sktest-manager-role",
      error: "An error occurred (AccessDenied) when calling the GetRole operation: not authorized",
    },
    {
      match: "ssm get-parameters-by-path --path /sktest/app-creds/",
      error:
        "An error occurred (AccessDeniedException) when calling the GetParametersByPath operation: not authorized",
    },
    {
      match: "acm list-certificates",
      error:
        "An error occurred (ThrottlingException) when calling the ListCertificates operation: Rate exceeded",
    },
    {
      match: `cognito-idp describe-user-pool --user-pool-id ${TEST_USER_POOL}`,
      error:
        "An error occurred (ExpiredTokenException) when calling the DescribeUserPool operation: The security token included in the request is expired",
    },
  ];

  it("marks a bootstrap resource unknown, never absent, when its read or lookup fails on --dry-run", () => {
    const before = mergeAccounts(live, target);
    before.errors.push(...READ_ERRORS);
    const { status, output, calls } = runTeardown("sktest", before, ["--dry-run"]);
    expect(status, output).toBe(1);
    const stateBucket = target.buckets.find((b) => b.startsWith("sktest-pulumi-state-"))!;
    for (const [label, name] of [
      ["S3 bucket", stateBucket],
      ["IAM role", "sktest-manager-role"],
      ["SSM parameters", "/sktest/app-creds/*"],
      ["Certificates", "tagged starkeep:stackPrefix=sktest (us-east-1)"],
      ["Cognito User Pool", "sktest-auth"],
    ]) {
      expect(output).toContain(marked("unknown", label, name));
    }
    expect(output).not.toMatch(/^ {4}absent /m);
    // The cloud-data-server dry run meets the same state-bucket error, so the
    // chain stops there, after the bootstrap listing.
    expect(output).toContain("is incomplete.");
    expect(output).not.toContain("Nothing to delete");
    expect(destructive(calls)).toEqual([]);
  });

  it("does not say the bootstrap layer holds nothing to delete when a lookup fails on --dry-run", () => {
    const before = mergeAccounts(live);
    // The lookup kinds that the test above leaves out, and the stored
    // parameters, in an account that holds none of them.
    before.errors.push(
      READ_ERRORS[2],
      {
        match: "ssm get-parameters-by-path --path /sktest/platform/",
        error:
          "An error occurred (AccessDeniedException) when calling the GetParametersByPath operation: not authorized",
      },
      {
        match: "cognito-identity list-identity-pools",
        error:
          "An error occurred (AccessDeniedException) when calling the ListIdentityPools operation: not authorized",
      },
    );
    const { status, output } = runTeardown("sktest", before, ["--dry-run"]);
    expect(status, output).toBe(1);
    expect(output).toContain(marked("unknown", "SSM parameters", "/sktest/app-creds/*"));
    expect(output).toContain(marked("unknown", "SSM parameters", "/sktest/platform/*"));
    expect(output).toContain(marked("unknown", "Cognito Identity Pool", "sktest_admin"));
    // A lookup that succeeded keeps its absent mark, even after another
    // lookup failed.
    expect(output).toContain(marked("absent", "Cognito User Pool", "sktest-auth"));
    expect(output).toContain(
      marked("absent", "Certificates", "tagged starkeep:stackPrefix=sktest (us-east-1)"),
    );
    expect(output).toContain("Dry run of Bootstrap teardown is incomplete.");
    expect(output).not.toContain("Nothing to delete");
  });

  it("prints the bootstrap listing without marks or presence reads on a real run", () => {
    const { status, output, calls } = runTeardown("sktest", mergeAccounts(live, target), [
      "--force",
    ]);
    expect(status, output).toBe(0);
    expect(output).toContain(`    CloudFormation stack : sktest-bootstrap  (region: ${REGION})`);
    expect(output).not.toMatch(/^ {4}(present|absent|unknown) /m);
    expect(output).not.toContain("Nothing to delete");
    // The bootstrap layer's own reads, before the cloud-data-server teardown
    // starts with its own account lookup.
    const lowerLayers = calls.indexOf("sts get-caller-identity --query Account --output text", 1);
    expect(lowerLayers).toBeGreaterThan(0);
    expect(
      calls
        .slice(0, lowerLayers)
        .filter((c) =>
          /^(cloudformation describe-stacks|s3api head-bucket|ssm get-parameter |iam get-(role|policy))/.test(
            c,
          ),
        ),
    ).toEqual([]);
  });

  it("prints no line for a kind of resource its lookups found none of on a real run", () => {
    const { status, output } = runTeardown("sktest", mergeAccounts(live), ["--force"]);
    expect(status, output).toBe(0);
    expect(output).not.toMatch(/^ {4}(present|absent|unknown) /m);
    expect(output).not.toContain("Nothing to delete");
  });

  it("treats a state bucket that disappears during the run as already deleted", () => {
    const account = mergeAccounts(live, target);
    const stateBucket = target.buckets.find((b) => b.startsWith("sktest-pulumi-state-"))!;
    // The cloud-data-server teardown reads the bucket first and the bootstrap
    // layer's emptying step second. Someone else deletes the bucket after that.
    account.changes = [
      {
        match: "s3api head-bucket --bucket sktest-pulumi-state-",
        after: 2,
        apply: (a) => {
          a.buckets = a.buckets.filter((b) => !b.startsWith("sktest-pulumi-state-"));
        },
      },
    ];
    const { status, output, calls } = runTeardown("sktest", account, ["--force"]);
    expect(status, output).toBe(0);
    // The emptying step still found the bucket; the deletion step did not.
    expect(output).not.toContain(`==> Emptying S3 bucket: ${stateBucket}\n  Not found`);
    expect(output).toContain(`==> Deleting S3 bucket: ${stateBucket}\n  Not found, skipping.`);
    expect(
      calls.filter((c) => c.startsWith(`s3api head-bucket --bucket ${stateBucket}`)),
    ).toHaveLength(3);
    expect(calls).not.toContain(`s3api delete-bucket --bucket ${stateBucket} --region ${REGION}`);
  });

  it("finds pools by prefix name and tag once the stack is gone", () => {
    const account = mergeAccounts(live, target);
    delete account.stacks["sktest-bootstrap"];
    // Same name, another deployment's tag: not this teardown's pool.
    account.userPools.push({
      Id: `${REGION}_OTHERpool`,
      Name: "sktest-auth",
      Tags: { StackPrefix: "other" },
      DeletionProtection: "INACTIVE",
    });
    const { status, output, calls } = runTeardown("sktest", account, ["--force"]);
    expect(status, output).toBe(0);
    expect(calls.filter((c) => /delete-(user|identity)-pool /.test(c))).toEqual([
      `cognito-identity delete-identity-pool --identity-pool-id ${TEST_IDENTITY_POOL} --region ${REGION}`,
      `cognito-idp delete-user-pool --user-pool-id ${TEST_USER_POOL} --region ${REGION}`,
    ]);
  });

  it("updates a user pool only to turn deletion protection off", () => {
    const account = mergeAccounts(live, target);
    account.userPools.push({
      Id: `${REGION}_PROTpool`,
      Name: "sktest-auth",
      Tags: { StackPrefix: "sktest" },
      DeletionProtection: "ACTIVE",
    });
    const { status, output, calls } = runTeardown("sktest", account, ["--force"]);
    expect(status, output).toBe(0);
    expect(calls.filter((c) => c.startsWith("cognito-idp update-user-pool"))).toEqual([
      `cognito-idp update-user-pool --user-pool-id ${REGION}_PROTpool --deletion-protection INACTIVE --region ${REGION}`,
    ]);
  });

  it("stops before deleting anything when a found pool is one the other deployment's config names", () => {
    const account = mergeAccounts(live, target);
    // A stack that points at the live pool, for example after a bad import.
    account.stacks["sktest-bootstrap"].IdentityPool = LIVE_IDENTITY_POOL;
    const { status, output, calls } = runTeardown("sktest", account, ["--force"]);
    expect(status).toBe(1);
    expect(output).toContain(`Cognito pool ${LIVE_IDENTITY_POOL} belongs to the deployment`);
    expect(destructive(calls)).toEqual([]);
  });

  it("fails when a config pool that existed at the start is gone at the end", () => {
    // A cloud-data-server teardown that removes the live identity pool stands
    // in for any step that reaches the other deployment.
    sandbox.stub(
      "teardown-cloud-data-server.sh",
      `#!/usr/bin/env bash\naws cognito-identity delete-identity-pool --identity-pool-id ${LIVE_IDENTITY_POOL} >/dev/null\n`,
    );
    const { status, output } = runTeardown("sktest", mergeAccounts(live, target), ["--force"]);
    expect(status, output).toBe(1);
    expect(output).toContain(
      `the identity pool ${LIVE_IDENTITY_POOL} that ${sandbox.configFile} names (prefix 'live') existed when this teardown started and is gone now.`,
    );
    expect(output).toContain(`${LIVE_USER_POOL} still exists.`);
  });

  it("does not blame the teardown for a config pool that was already gone", () => {
    const account = mergeAccounts(live, target);
    account.identityPools = account.identityPools.filter(
      (p) => p.IdentityPoolId !== LIVE_IDENTITY_POOL,
    );
    const { status, output } = runTeardown("sktest", account, ["--force"]);
    expect(status, output).toBe(0);
  });

  it("reports a pool it cannot delete and exits 1, but treats a missing pool as deleted", () => {
    const account = mergeAccounts(live, target);
    const domainError =
      "An error occurred (InvalidParameterException) when calling the DeleteUserPool " +
      "operation: User pool cannot be deleted. It has a domain configured that should be deleted first.";
    account.errors.push({
      match: `delete-user-pool --user-pool-id ${TEST_USER_POOL}`,
      error: domainError,
    });
    // The identity pool is already gone, which is not a failure.
    account.identityPools = account.identityPools.filter(
      (p) => p.IdentityPoolId !== TEST_IDENTITY_POOL,
    );
    const { status, output } = runTeardown("sktest", account, ["--force"]);
    expect(status, output).toBe(1);
    expect(output).toContain(`ERROR could not delete user pool ${TEST_USER_POOL}: ${domainError}`);
    expect(output).toContain(`identity pool ${TEST_IDENTITY_POOL}: not found or already deleted.`);
    // The script still runs its remaining steps before it fails.
    expect(output).toContain(`${LIVE_IDENTITY_POOL} still exists.`);
    const summary = output.slice(
      output.indexOf("Bootstrap teardown finished, but these steps failed:"),
    );
    expect(summary).toContain(TEST_USER_POOL);
    expect(summary).not.toContain(TEST_IDENTITY_POOL);
    expect(output).not.toContain("Bootstrap teardown complete.");
  });

  it("stops before the bootstrap layer when the cloud-data-server teardown fails", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "apigatewayv2 delete-api --api-id sktestapi",
      error:
        "An error occurred (TooManyRequestsException) when calling the DeleteApi operation: slow down",
    });
    const result = runTeardown("sktest", account, ["--force"]);
    expect(result.status, result.output).toBe(1);
    // The throttled call is retried, and the failure is recorded only after the
    // last attempt.
    expect(result.calls.filter((c) => c.includes("delete-api --api-id sktestapi"))).toHaveLength(4);
    expect(result.output).toContain("could not delete API Gateway sktestapi");
    expect(result.account.stacks["sktest-bootstrap"]).toBeDefined();
    expect(result.account.userPools.map((p) => p.Id)).toContain(TEST_USER_POOL);
  });

  it("retries a throttled call and finishes when the throttling stops", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "apigatewayv2 delete-api --api-id sktestapi",
      error:
        "An error occurred (TooManyRequestsException) when calling the DeleteApi operation: slow down",
      times: 2,
    });
    const {
      status,
      output,
      account: after,
    } = runTeardown("sktest", account, ["--force", "--delete-backups"]);
    expect(status, output).toBe(0);
    expect(output).toContain("aws apigatewayv2 delete-api was throttled; retrying in 5s.");
    expect(output).toContain("aws apigatewayv2 delete-api was throttled; retrying in 10s.");
    expect(output).not.toContain("ERROR");
    expect(identifiersOf(after).sort()).toEqual(identifiersOf(live).sort());
  });

  it("retries a throttled role listing and finishes", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "iam list-roles",
      error: "An error occurred (Throttling) when calling the ListRoles operation: Rate exceeded",
      times: 2,
    });
    const {
      status,
      output,
      account: after,
    } = runTeardown("sktest", account, ["--force", "--delete-backups"]);
    expect(status, output).toBe(0);
    expect(output).toContain("aws iam list-roles was throttled; retrying in 5s.");
    expect(output).not.toContain("ERROR");
    expect(identifiersOf(after).sort()).toEqual(identifiersOf(live).sort());
  });

  it("retries an S3 SlowDown while emptying a bucket and finishes", () => {
    const account = mergeAccounts(live, target);
    account.errors.push({
      match: "s3api list-object-versions --bucket sktest-pulumi-state-",
      error:
        "An error occurred (SlowDown) when calling the ListObjectVersions operation: Please reduce your request rate.",
      times: 2,
    });
    const {
      status,
      output,
      account: after,
    } = runTeardown("sktest", account, ["--force", "--delete-backups"]);
    expect(status, output).toBe(0);
    expect(output).toContain("aws s3api list-object-versions was throttled; retrying in 5s.");
    expect(output).not.toContain("ERROR");
    expect(identifiersOf(after).sort()).toEqual(identifiersOf(live).sort());
  });

  it("warns when another deployment's config names a pool in the target's region", () => {
    const { status, output } = runTeardown("sktest", mergeAccounts(live, target), ["--dry-run"]);
    expect(status, output).toBe(0);
    expect(output).toContain(
      `WARNING: ${REGION} also holds the deployment that ${sandbox.configFile} describes`,
    );
    expect(output).toContain("STARKEEP_AWS_E2E_REGION");
  });

  // STA-353: the cloud-data-server teardown owns the notice authorizer. One
  // that outlives it, here because the teardown's lookup missed it, would
  // keep invoking a function that no longer exists, so the bootstrap teardown
  // names it and goes on.
  it("warns about a notice authorizer that outlives the cloud-data-server teardown", () => {
    const account = mergeAccounts(live, target);
    account.iotAuthorizers.push(
      { authorizerName: "sktest-push", status: "ACTIVE" },
      { authorizerName: "live-push", status: "ACTIVE" },
    );
    account.errors.push({
      match: "iot describe-authorizer --authorizer-name sktest-push --query",
      error:
        "An error occurred (ResourceNotFoundException) when calling the DescribeAuthorizer operation: not found",
      times: 1,
    });
    const { status, output, calls } = runTeardown("sktest", account, [
      "--force",
      "--delete-backups",
    ]);
    expect(status, output).toBe(0);
    expect(output).toContain("WARNING: the notice authorizer sktest-push still exists");
    expect(calls).toContain(
      `iot describe-authorizer --authorizer-name sktest-push --region ${REGION}`,
    );
    expect(calls.filter((c) => c.includes("live-push"))).toEqual([]);
  });

  it("does not warn about a notice authorizer that is gone", () => {
    const { status, output } = runTeardown("sktest", mergeAccounts(live, target), [
      "--force",
      "--delete-backups",
    ]);
    expect(status, output).toBe(0);
    expect(output).not.toContain("notice authorizer");
  });

  it("does not warn when no other deployment's pool is in the target's region", () => {
    const { status, output } = sandbox.run(
      "teardown-bootstrap.sh",
      ["--yes", "--dry-run", "--prefix", "sktest", "--region", "us-west-2"],
      live,
    );
    expect(status, output).toBe(0);
    expect(output).not.toContain("also holds the deployment");
  });

  it("deletes the config's own deployment when the config describes the target", () => {
    const { status, output, account } = runTeardown("live", mergeAccounts(live, target), [
      "--force",
      "--delete-backups",
    ]);
    expect(status, output).toBe(0);
    expect(identifiersOf(account).sort()).toEqual(identifiersOf(target).sort());
    expect(output).toContain("Cloud config cleared");
  });

  describe("with STARKEEP_DIR set to the target's own config, as the e2e harness sets it", () => {
    // The harness and its printed cleanup command point STARKEEP_DIR at the
    // run's state dir, whose config describes the target. The operator's own
    // config still sits at $HOME/.starkeep and describes the live deployment.
    const runConfig = {
      stackPrefix: "sktest",
      userPoolId: TEST_USER_POOL,
      identityPoolId: TEST_IDENTITY_POOL,
    };
    const homeConfig = {
      stackPrefix: "live",
      userPoolId: LIVE_USER_POOL,
      identityPoolId: LIVE_IDENTITY_POOL,
    };
    let runSandbox: Sandbox;
    beforeEach(() => {
      runSandbox = createSandbox(runConfig, homeConfig);
    });
    afterEach(() => runSandbox.cleanup());
    const runAsHarness = (account: Account) =>
      runSandbox.run(
        "teardown-bootstrap.sh",
        ["--yes", "--force", "--delete-backups", "--prefix", "sktest", "--region", REGION],
        account,
      );

    it("stops before deleting anything when a found pool is one the home config names", () => {
      const account = mergeAccounts(live, target);
      account.stacks["sktest-bootstrap"].IdentityPool = LIVE_IDENTITY_POOL;
      const { status, output, calls } = runAsHarness(account);
      expect(status).toBe(1);
      expect(output).toContain(`Cognito pool ${LIVE_IDENTITY_POOL} belongs to the deployment`);
      expect(destructive(calls)).toEqual([]);
    });

    it("fails when a home-config pool that existed at the start is gone at the end", () => {
      runSandbox.stub(
        "teardown-cloud-data-server.sh",
        `#!/usr/bin/env bash\naws cognito-identity delete-identity-pool --identity-pool-id ${LIVE_IDENTITY_POOL} >/dev/null\n`,
      );
      const { status, output } = runAsHarness(mergeAccounts(live, target));
      expect(status, output).toBe(1);
      expect(output).toContain(
        `the identity pool ${LIVE_IDENTITY_POOL} that ${runSandbox.dir}/.starkeep/config.json names (prefix 'live') existed when this teardown started and is gone now.`,
      );
    });

    it("deletes the target, clears the run's config and leaves the home config's pools", () => {
      const { status, output, account } = runAsHarness(mergeAccounts(live, target));
      expect(status, output).toBe(0);
      expect(identifiersOf(account).sort()).toEqual(identifiersOf(live).sort());
      expect(output).toContain("Cloud config cleared");
      expect(output).toContain(`${LIVE_USER_POOL} still exists.`);
      expect(output).toContain(`${LIVE_IDENTITY_POOL} still exists.`);
    });
  });

  it("succeeds against an account that holds nothing of the target", () => {
    const { status, output } = runTeardown("sktest", mergeAccounts(live, emptyAccount()), [
      "--force",
    ]);
    expect(status, output).toBe(0);
  });

  describe("the database's backups (STA-309)", () => {
    const vaultOf = (account: Account, prefix: string) =>
      account.backupVaults.find((v) => v.BackupVaultName === `${prefix}-backups`);

    it("removes the schedule, the backup role and its policy, and keeps the backups until they expire (CLOUD-SETUP-245)", () => {
      const before = mergeAccounts(live, target);
      before.backupVaults = [backupVault("live"), backupVault("sktest", 30)];
      const { status, output, calls, account } = runTeardown("sktest", before, ["--force"]);
      expect(status, output).toBe(0);
      expect(account.backupPlans.map((p) => p.BackupPlanName)).toEqual(["live-backups"]);
      expect(account.roles.map((r) => r.RoleName)).not.toContain("sktest-backup-role");
      expect(account.policies).not.toContain(
        "arn:aws:iam::123456789012:policy/sktest-admin-backups",
      );
      expect(vaultOf(account, "sktest")?.recoveryPoints).toHaveLength(30);
      expect(output).toContain("Kept 30 backups of the database. The last expires on 2027-01-07.");
      expect(output).toContain(
        `scripts/teardown-bootstrap.sh --delete-backups --prefix sktest --region ${REGION}`,
      );
      expect(calls.filter((c) => c.includes("delete-recovery-point"))).toEqual([]);
      expect(account.backupVaults).toEqual(before.backupVaults);
    });

    it("finds no backups, and records no failure, for a deployment that never had a vault", () => {
      // AWS Backup answers a read of the missing vault with AccessDeniedException.
      const before = mergeAccounts(live, target);
      before.backupVaults = [backupVault("live")];
      const dryRun = runTeardown("sktest", before, ["--dry-run", "--delete-backups"]);
      expect(dryRun.status, dryRun.output).toBe(0);
      expect(dryRun.output).not.toContain("could not read the backup vault");
      expect(dryRun.output).not.toContain("Backups of the database:");
      const { status, output, account } = runTeardown("sktest", before, [
        "--force",
        "--delete-backups",
      ]);
      expect(status, output).toBe(0);
      expect(output).toContain("Bootstrap teardown complete.");
      expect(account.backupVaults).toEqual([backupVault("live")]);
    });

    it("deletes the selection before the plan", () => {
      const { status, output, calls } = runTeardown("sktest", mergeAccounts(live, target), [
        "--force",
      ]);
      expect(status, output).toBe(0);
      expect(calls.filter((c) => /^backup delete-backup-(selection|plan)/.test(c))).toEqual([
        "backup delete-backup-selection --backup-plan-id sktest-plan-id --selection-id sktest-selection-id",
        "backup delete-backup-plan --backup-plan-id sktest-plan-id",
      ]);
    });

    it("lists the backups as kept on a dry run, and deletes nothing (CLOUD-SETUP-245)", () => {
      const before = mergeAccounts(live, target);
      const { status, output, calls, account } = runTeardown("sktest", before, ["--dry-run"]);
      expect(status, output).toBe(0);
      expect(output).toContain("sktest-backups, 2 backups, kept");
      expect(output).toContain("sktest-rp2 (expires 2027-01-07)");
      expect(output).toContain("sktest-backup-role");
      expect(output).toContain("sktest-admin-backups");
      expect(destructive(calls)).toEqual([]);
      expect(account).toEqual(before);
    });

    it("names one backup in the singular in both layers' listings", () => {
      const before = mergeAccounts(live, target);
      before.backupVaults = [backupVault("live"), backupVault("sktest", 1)];
      const { status, output } = runTeardown("sktest", before, ["--dry-run"]);
      expect(status, output).toBe(0);
      expect(output).toContain("sktest-backups, 1 backup, kept");
      expect(output).toContain("sktest-backups, 1 backup, kept until each expires");
      expect(output).not.toContain("1 backups");
    });

    it("lists the backups as deleted on a dry run with --delete-backups, and deletes nothing (CLOUD-SETUP-246)", () => {
      const before = mergeAccounts(live, target);
      const { status, output, calls, account } = runTeardown("sktest", before, [
        "--dry-run",
        "--delete-backups",
      ]);
      expect(status, output).toBe(0);
      expect(output).toContain("sktest-backups, 2 backups, deleted");
      expect(destructive(calls)).toEqual([]);
      expect(account).toEqual(before);
    });

    it("deletes every backup and the vault with --delete-backups, and no other deployment's (CLOUD-SETUP-246)", () => {
      const { status, output, calls, account } = runTeardown(
        "sktest",
        mergeAccounts(live, target),
        ["--force", "--delete-backups"],
      );
      expect(status, output).toBe(0);
      expect(vaultOf(account, "sktest")).toBeUndefined();
      expect(vaultOf(account, "live")).toEqual(backupVault("live"));
      for (const call of destructive(calls)) expect(call).not.toContain("live-");
    });

    it("deletes kept backups on a rerun after the deployment is gone (CLOUD-SETUP-247)", () => {
      const account = mergeAccounts(live, emptyAccount());
      account.backupVaults.push(backupVault("sktest", 30));
      const {
        status,
        output,
        account: after,
      } = runTeardown("sktest", account, ["--delete-backups"]);
      expect(status, output).toBe(0);
      expect(vaultOf(after, "sktest")).toBeUndefined();
      expect(output).toContain("Bootstrap teardown complete.");
    });

    it("deletes a vault that holds no backups without the flag", () => {
      const account = mergeAccounts(live, target);
      account.backupVaults = [backupVault("live"), backupVault("sktest", 0)];
      const { status, output, account: after } = runTeardown("sktest", account, ["--force"]);
      expect(status, output).toBe(0);
      expect(vaultOf(after, "sktest")).toBeUndefined();
    });

    it("keeps a backup that finishes during the run without the flag, and says so, instead of failing (CLOUD-SETUP-245)", () => {
      const account = mergeAccounts(live, target);
      account.backupVaults = [backupVault("live"), backupVault("sktest", 0)];
      // The backup lands once the schedule's deletion has finished.
      account.changes = [
        {
          match: "delete-backup-plan --backup-plan-id sktest-plan-id",
          after: 1,
          data: {
            vault: "sktest-backups",
            point: {
              RecoveryPointArn: `arn:aws:backup:${REGION}:${ACCOUNT_ID}:recovery-point:sktest-late`,
              DeleteAt: "2027-01-07T05:00:00.000Z",
            },
          },
          apply: (a, data) => {
            const { vault, point } = data as {
              vault: string;
              point: { RecoveryPointArn: string; DeleteAt: string };
            };
            a.backupVaults.find((v) => v.BackupVaultName === vault)?.recoveryPoints.push(point);
          },
        },
      ];
      const { status, output, account: after } = runTeardown("sktest", account, ["--force"]);
      expect(status, output).toBe(0);
      expect(output).toContain("Kept 1 backup of the database. The last expires on 2027-01-07.");
      expect(output).toContain("--delete-backups");
      expect(output).not.toContain("still holds");
      expect(vaultOf(after, "sktest")?.recoveryPoints).toHaveLength(1);
    });

    it("fails, and keeps the vault, when a backup cannot be deleted", () => {
      const account = mergeAccounts(live, target);
      account.errors.push({
        match:
          "delete-recovery-point --backup-vault-name sktest-backups --recovery-point-arn arn:aws:backup:us-east-2:123456789012:recovery-point:sktest-rp1",
        error:
          "An error occurred (InvalidRequestException) when calling the DeleteRecoveryPoint operation: in use",
      });
      const {
        status,
        output,
        account: after,
      } = runTeardown("sktest", account, ["--force", "--delete-backups"]);
      expect(status, output).toBe(1);
      expect(output).toContain("sktest-backups still holds 1 backup;");
      expect(vaultOf(after, "sktest")?.recoveryPoints).toHaveLength(1);
    });
  });
});
