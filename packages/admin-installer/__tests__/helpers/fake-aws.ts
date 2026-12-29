/**
 * A sandbox for running the teardown scripts in `scripts/` against a fake
 * `aws` CLI.
 *
 * The fake holds an account's resources in a JSON state file. Read calls
 * answer from the state, `--query` runs through the same JMESPath library the
 * real CLI uses, and destructive calls remove the resource, so a test can
 * compare the account before and after a run. A call for a missing resource
 * fails with that service's not-found error. A call the fake does not model
 * fails with `FakeUnmodeled`, so a script that starts calling something new
 * fails its tests until the fake learns the call.
 *
 * One teardown makes a large number of calls, so a call must not start a Node process.
 * The fake runs in a worker thread for the length of one `run()`, and the
 * sandbox's `aws` is a bash script that passes its arguments to the thread
 * over loopback and prints the answer. A call without an answer fails, and so
 * does its `run()`, because a test that expects a refusal could pass without one.
 */
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const REPO_SCRIPTS = join(__dirname, "..", "..", "..", "..", "scripts");
const JMESPATH = createRequire(__filename).resolve("jmespath");

export const ACCOUNT_ID = "123456789012";
export const REGION = "us-east-2";

/**
 * The per-test timeout for a test that runs a script against the fake `aws`.
 * `pnpm release:publish` runs every package's suites at once, and a full
 * teardown chain starts several hundred short programs, which that load slows.
 */
export const SCRIPT_TEST_TIMEOUT = 120_000;

const FAKE_START_TIMEOUT = 60_000;

export interface Role {
  RoleName: string;
  Tags?: Record<string, string>;
  PermissionsBoundaryArn?: string;
  AttachedPolicies?: string[];
  InlinePolicies?: string[];
}

export interface Account {
  /** Stack name → logical ID → physical ID. */
  stacks: Record<string, Record<string, string>>;
  userPools: {
    Id: string;
    Name: string;
    Tags: Record<string, string>;
    DeletionProtection: string;
    /** The pool's own sign-in address beside the one that AWS gave it. */
    customDomain?: { Domain: string; CertificateArn: string };
  }[];
  identityPools: { IdentityPoolId: string; IdentityPoolName: string }[];
  lambdas: string[];
  logGroups: string[];
  /** EventBridge rule names. Each has one target. */
  eventRules: string[];
  roles: Role[];
  /** Managed policy ARNs. */
  policies: string[];
  apis: { Name: string; ApiId: string; Tags?: Record<string, string> }[];
  /** API Gateway's custom domain names. */
  domainNames: {
    DomainName: string;
    Tags: Record<string, string>;
    /** The name that a DNS record points at. */
    target: string;
    CertificateArn: string;
    mappings: { ApiMappingId: string; ApiId: string }[];
  }[];
  /** Public Route53 zones, each with its records as Route53 lists them. */
  hostedZones: { Id: string; Name: string; records: Record<string, unknown>[] }[];
  dsqlClusters: {
    identifier: string;
    tags: Record<string, string>;
    deletionProtectionEnabled: boolean;
  }[];
  distributions: { Id: string; Comment: string; DomainName: string }[];
  certificates: {
    CertificateArn: string;
    DomainName: string;
    Tags: Record<string, string>;
    /** How many deletes ACM refuses after the last user of the certificate is gone. */
    busyFor?: number;
  }[];
  buckets: string[];
  /** Objects in an unversioned bucket. A bucket with none lists as empty. */
  objects: { bucket: string; key: string; body?: string }[];
  /** CloudFront functions, each with the ARNs of the KeyValueStores it reads. */
  cloudFrontFunctions: { Name: string; keyValueStores: string[] }[];
  /** CloudFront KeyValueStores. */
  keyValueStores: { Name: string; ARN: string }[];
  ssmParameters: string[];
  curReports: string[];
  /** AWS Backup plans, each with its selections. */
  backupPlans: {
    BackupPlanId: string;
    BackupPlanName: string;
    selections: { SelectionId: string; SelectionName: string }[];
  }[];
  /** AWS Backup vaults, each with its recovery points. */
  backupVaults: {
    BackupVaultName: string;
    recoveryPoints: { RecoveryPointArn: string; DeleteAt: string }[];
  }[];
  /** IoT custom authorizers (STA-353's notice authorizer is `<prefix>-push`). */
  iotAuthorizers: { authorizerName: string; status: "ACTIVE" | "INACTIVE" }[];
  /**
   * Calls that fail: when the call's joined arguments contain `match`, it prints
   * `error`. With `times`, the error fires that many times and then stops.
   */
  errors: { match: string; error: string; times?: number }[];
  /**
   * Changes to the account during a run, such as a backup that completes
   * mid-teardown. Set it after `mergeAccounts`, which cannot copy a function.
   * `run()` fails when a change never applied.
   */
  changes?: StateChange[];
}

/**
 * One change to the account during a run: after the `after`-th call whose
 * joined arguments contain `match` has finished, `apply` changes the account
 * once. That call sees the account before the change, and every later call
 * sees it after. `apply` runs inside the fake CLI, from its source text, so it
 * can use only its arguments, never the test's variables or imports. A value
 * that only the test knows, such as `REGION` or a computed name, goes in
 * `data`, which `apply` receives as its second argument. An `apply` that
 * throws fails the call with `FakeStateChange`.
 */
export interface StateChange {
  match: string;
  after: number;
  /** A plain JSON value for `apply`. */
  data?: unknown;
  // A method signature, so that a test's `apply` can declare its data's shape.
  apply(account: Account, data: unknown): void;
}

export function emptyAccount(): Account {
  return {
    stacks: {},
    userPools: [],
    identityPools: [],
    lambdas: [],
    logGroups: [],
    eventRules: [],
    roles: [],
    policies: [],
    apis: [],
    domainNames: [],
    hostedZones: [],
    dsqlClusters: [],
    distributions: [],
    certificates: [],
    buckets: [],
    objects: [],
    cloudFrontFunctions: [],
    keyValueStores: [],
    ssmParameters: [],
    curReports: [],
    backupPlans: [],
    backupVaults: [],
    iotAuthorizers: [],
    errors: [],
  };
}

/** The vault a deployment's backups live in, with `count` backups, the newest expiring on 2027-01-07. */
export function backupVault(prefix: string, count = 2): Account["backupVaults"][number] {
  return {
    BackupVaultName: `${prefix}-backups`,
    recoveryPoints: Array.from({ length: count }, (_, i) => ({
      RecoveryPointArn: `arn:aws:backup:${REGION}:${ACCOUNT_ID}:recovery-point:${prefix}-rp${i + 1}`,
      DeleteAt: `2027-01-${String(7 - (count - 1 - i)).padStart(2, "0")}T05:00:00.000000+00:00`,
    })),
  };
}

/** The resources a full install of one deployment leaves in the account. */
export function deployment(prefix: string): Account {
  const managed = { "starkeep:managed": "true" };
  const userPool = `${REGION}_${prefix}Pool`;
  const identityPool = `${REGION}:${prefix}-identity`;
  const cluster = `${prefix}cluster`;
  const boundaries = ["app", "foundational", "install-ddl", "install-infra"].map(
    (b) => `arn:aws:iam::${ACCOUNT_ID}:policy/${prefix}-${b}-permissions-boundary`,
  );
  const adminBackups = `arn:aws:iam::${ACCOUNT_ID}:policy/${prefix}-admin-backups`;
  return {
    ...emptyAccount(),
    stacks: {
      [`${prefix}-bootstrap`]: { UserPool: userPool, IdentityPool: identityPool },
    },
    userPools: [
      {
        Id: userPool,
        Name: `${prefix}-auth`,
        Tags: { StackPrefix: prefix },
        DeletionProtection: "INACTIVE",
      },
    ],
    identityPools: [{ IdentityPoolId: identityPool, IdentityPoolName: `${prefix}_admin` }],
    lambdas: [`${prefix}-app-cloud-data-server-api`, `${prefix}-app-photos-web`],
    logGroups: [
      `/aws/lambda/${prefix}-app-cloud-data-server-api`,
      `/aws/lambda/${prefix}-app-photos-web`,
    ],
    eventRules: [`${prefix}-jobs-tick`],
    roles: [
      { RoleName: `${prefix}-app-photos-role`, Tags: managed, InlinePolicies: ["runtime"] },
      { RoleName: `${prefix}-app-cloud-data-server-role`, Tags: managed },
      { RoleName: `${prefix}-app-admin-role`, Tags: managed, AttachedPolicies: [adminBackups] },
      {
        RoleName: `${prefix}-backup-role`,
        Tags: managed,
        InlinePolicies: ["StarkeepBackupRolePolicy"],
      },
      { RoleName: `${prefix}-manager-role` },
      { RoleName: `${prefix}-install-ddl-role` },
      { RoleName: `${prefix}-install-infra-role` },
    ],
    policies: [...boundaries, adminBackups],
    apis: [{ Name: `${prefix}-gateway`, ApiId: `${prefix}api` }],
    dsqlClusters: [
      {
        identifier: cluster,
        tags: { "starkeep:appId": "cloud-data-server", "starkeep:stackPrefix": prefix },
        deletionProtectionEnabled: true,
      },
    ],
    distributions: [
      {
        Id: `E${prefix.toUpperCase()}`,
        Comment: `${prefix} platform CDN`,
        DomainName: `${prefix}.cloudfront.net`,
      },
    ],
    certificates: [
      {
        CertificateArn: `arn:aws:acm:us-east-1:${ACCOUNT_ID}:certificate/${prefix}-cert`,
        DomainName: `${prefix}.example.com`,
        Tags: {
          "starkeep:appId": "cloud-data-server",
          "starkeep:stackPrefix": prefix,
          "starkeep:customDomainMode": "external",
        },
      },
    ],
    buckets: ["pulumi-state", "artifacts", "app-assets", "files", "billing"].map(
      (b) => `${prefix}-${b}-${ACCOUNT_ID}-${REGION}`,
    ),
    objects: ["apps/photos/_immutable/app.js", "sites/blog/index.html"].map((key) => ({
      bucket: `${prefix}-app-assets-${ACCOUNT_ID}-${REGION}`,
      key,
    })),
    ssmParameters: [
      `/${prefix}/pulumi/passphrase`,
      `/${prefix}/app-creds/photos`,
      `/${prefix}/app-creds/_cloudfront-signing`,
      `/${prefix}/app-creds/_delegation-signing`,
      `/${prefix}/platform/deployment-settings`,
    ],
    curReports: [`${prefix}-billing`],
    backupPlans: [
      {
        BackupPlanId: `${prefix}-plan-id`,
        BackupPlanName: `${prefix}-backups`,
        selections: [
          { SelectionId: `${prefix}-selection-id`, SelectionName: `${prefix}-database` },
        ],
      },
    ],
    backupVaults: [backupVault(prefix)],
  };
}

/**
 * What the consent pages' own address holds once its setup finished
 * (STA-300), and the account's zone with the records of the domain.
 */
export function connectAddress(prefix: string): Account {
  const domain = `${prefix}.example.com`;
  const Tags = { "starkeep:appId": "connect-address", "starkeep:stackPrefix": prefix };
  const target = `d-${prefix}.execute-api.${REGION}.amazonaws.com`;
  const CertificateArn = `arn:aws:acm:${REGION}:${ACCOUNT_ID}:certificate/${prefix}-connect-cert`;
  const alias = (Name: string, DNSName: string) => ({
    Name,
    Type: "A",
    AliasTarget: { HostedZoneId: "ZALIAS", DNSName, EvaluateTargetHealth: false },
  });
  return {
    ...emptyAccount(),
    apis: [{ Name: `${prefix}-connect`, ApiId: `${prefix}connectapi`, Tags }],
    domainNames: [
      {
        DomainName: `connect.${domain}`,
        Tags,
        target,
        CertificateArn,
        mappings: [{ ApiMappingId: `${prefix}map`, ApiId: `${prefix}connectapi` }],
      },
    ],
    hostedZones: [
      {
        Id: `/hostedzone/Z${prefix.toUpperCase()}`,
        Name: `${domain}.`,
        records: [
          alias(`${domain}.`, `${prefix}.cloudfront.net.`),
          alias(`connect.${domain}.`, `${target}.`),
        ],
      },
    ],
    certificates: [{ CertificateArn, DomainName: domain, Tags }],
    ssmParameters: [`/${prefix}/app-creds/_connect-address`],
  };
}

/**
 * A deployment whose sign-in page answers on `auth.<domain>` (STA-300): the
 * address hangs on the pool, under the certificate of the domain, and AWS holds
 * the certificate for a while after the address went.
 */
export function withSignInAddress(account: Account, prefix: string): Account {
  const out = structuredClone(account);
  const certificate = out.certificates.find((c) => c.Tags["starkeep:stackPrefix"] === prefix)!;
  certificate.busyFor = 3;
  out.userPools.find((p) => p.Tags.StackPrefix === prefix)!.customDomain = {
    Domain: `auth.${certificate.DomainName}`,
    CertificateArn: certificate.CertificateArn,
  };
  out.ssmParameters.push(`/${prefix}/app-creds/_sign-in-address`);
  return out;
}

/** Merges copies of the accounts, list by list, so a test can change the result freely. */
export function mergeAccounts(...accounts: Account[]): Account {
  const out = emptyAccount();
  for (const a of structuredClone(accounts)) {
    out.stacks = { ...out.stacks, ...a.stacks };
    for (const key of Object.keys(out) as (keyof Account)[]) {
      if (key === "stacks") continue;
      (out[key] as unknown[]).push(...(a[key] as unknown[]));
    }
  }
  return out;
}

/** Every identifier a deployment's resources carry, for "never named" assertions. */
export function identifiersOf(a: Account): string[] {
  return [
    ...Object.keys(a.stacks),
    ...Object.values(a.stacks).flatMap((r) => Object.values(r)),
    ...a.userPools.map((p) => p.Id),
    ...a.userPools.flatMap((p) => (p.customDomain ? [p.customDomain.Domain] : [])),
    ...a.identityPools.map((p) => p.IdentityPoolId),
    ...a.lambdas,
    ...a.logGroups,
    ...a.eventRules,
    ...a.roles.map((r) => r.RoleName),
    ...a.policies,
    ...a.apis.flatMap((x) => [x.ApiId, x.Name]),
    ...a.domainNames.flatMap((n) => [n.DomainName, n.target]),
    ...a.dsqlClusters.map((c) => c.identifier),
    ...a.distributions.map((d) => d.Id),
    ...a.cloudFrontFunctions.map((f) => f.Name),
    ...a.keyValueStores.map((k) => k.Name),
    ...a.certificates.map((c) => c.CertificateArn),
    ...a.buckets,
    ...a.ssmParameters,
    ...a.curReports,
    ...a.backupPlans.flatMap((p) => [p.BackupPlanId, ...p.selections.map((x) => x.SelectionId)]),
    ...a.backupVaults.flatMap((v) => [
      v.BackupVaultName,
      ...v.recoveryPoints.map((r) => r.RecoveryPointArn),
    ]),
    ...a.iotAuthorizers.map((x) => x.authorizerName),
  ];
}

/** Whether a logged call only reads. */
export function isReadCall(call: string): boolean {
  const [service, op] = call.split(" ");
  return service === "sts" || op === "wait" || /^(list|describe|get|head)-/.test(op);
}

/**
 * The sandbox's `aws`. It starts no other program. Its own errors must not
 * read as "no such resource" to `is_not_found` in scripts/teardown-common.sh.
 */
const AWS_COMMAND = String.raw`#!/bin/bash
unanswered() {
  echo "$1 $2" >>"$0.unanswered"
  echo "The fake aws gave no answer to $1 $2." >&2
  exit 253
}
exec 3<>"/dev/tcp/127.0.0.1/$FAKE_AWS_PORT" || unanswered "$@"
printf '%s\0' "$FAKE_AWS_TOKEN" "$PWD" "$#" "$@" >&3
{ IFS= read -r -d '' token && IFS= read -r -d '' code &&
  IFS= read -r -d '' out && IFS= read -r -d '' err; } <&3 || unanswered "$@"
[[ -n "$token" && "$token" == "$FAKE_AWS_TOKEN" ]] || unanswered "$@"
printf '%s' "$out"
printf '%s' "$err" >&2
exit "$code"
`;

/** The worker thread that answers the calls of one run, each as the CLI process it stands for. */
const FAKE_AWS = String.raw`
const fs = require("node:fs");
const net = require("node:net");
const { resolve } = require("node:path");
const { workerData } = require("node:worker_threads");
const jmespath = require(workerData.jmespath);
const statePath = workerData.state;

// A request is the token, the caller's folder, the number of arguments and the
// arguments. An answer is the token, the exit code, stdout and stderr. A NUL
// ends each field.
const server = net.createServer((socket) => {
  let request = Buffer.alloc(0);
  socket.on("error", () => {});
  socket.on("data", (chunk) => {
    request = Buffer.concat([request, chunk]);
    const [token, cwd, count, ...args] = request.toString("utf8").split("\0");
    // The text after the last NUL is an unfinished field.
    if (count === undefined || args.length <= Number(count)) return;
    if (token !== workerData.token) return socket.destroy();
    const { code, stdout, stderr } = answer(args.slice(0, Number(count)), cwd);
    socket.end([token, code, stdout, stderr, ""].join("\0"));
  });
});
server.listen(0, "127.0.0.1", () => {
  Atomics.store(workerData.port, 0, server.address().port);
  Atomics.notify(workerData.port, 0);
});

function answer(args, cwd) {
const reply = { code: 0, stdout: "", stderr: "" };
const EXIT = Symbol("exit");
const exit = (code) => { reply.code = code; throw EXIT; };
const dueChanges = [];
let st;
try {
  call();
} catch (err) {
  if (err !== EXIT) {
    reply.code = 1;
    reply.stderr += err.stack + "\n";
  }
}
// Every exit of the call applies the due changes, so the account the call left
// behind gets the change.
if (dueChanges.length) {
  try {
    for (const c of dueChanges) new Function("return (" + c.apply + ")")()(st, c.data);
  } catch (err) {
    reply.stderr += "\nAn error occurred (FakeStateChange): " + err.message + "\n";
    reply.code = 254;
  }
  fs.writeFileSync(statePath, JSON.stringify(st));
}
return reply;

function call() {
fs.appendFileSync(workerData.log, args.join(" ") + "\n");
st = JSON.parse(fs.readFileSync(statePath, "utf8"));
const [service, op] = args;
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const opName = op.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join("");
// Account.changes: count this call against each change, and run a change once
// its after-th matching call has finished.
for (const c of st.changes || []) {
  if ((c.seen || 0) >= c.after || !args.join(" ").includes(c.match)) continue;
  c.seen = (c.seen || 0) + 1;
  if (c.seen === c.after) dueChanges.push(c);
  fs.writeFileSync(statePath, JSON.stringify(st));
}

function fail(code, message) {
  reply.stderr += "\nAn error occurred (" + code + ") when calling the " + opName + " operation: " + message + "\n";
  exit(254);
}
function notFound(what) {
  const code = { iam: "NoSuchEntity", ssm: "ParameterNotFound", apigatewayv2: "NotFoundException" }[service]
    || "ResourceNotFoundException";
  fail(code, what + " not found");
}
for (const e of st.errors) {
  if (!args.join(" ").includes(e.match)) continue;
  if (e.times !== undefined) {
    if (e.times <= 0) continue;
    e.times -= 1;
    fs.writeFileSync(statePath, JSON.stringify(st));
  }
  reply.stderr += e.error + "\n";
  exit(254);
}
function out(result) {
  const q = opt("--query");
  const v = q ? jmespath.search(result, q) : result;
  if (opt("--output") === "text") {
    const t = (x) => x === null || x === undefined ? "None"
      : typeof x === "boolean" ? (x ? "True" : "False") : String(x);
    // Rows of a list of lists print one per line, as the real CLI prints them.
    const text = !Array.isArray(v) ? t(v)
      : v.some(Array.isArray) ? v.map((row) => Array.isArray(row) ? row.map(t).join("\t") : t(row)).join("\n")
      : v.map(t).join("\t");
    reply.stdout += text + "\n";
  } else {
    reply.stdout += JSON.stringify(v) + "\n";
  }
  exit(0);
}
function find(list, pred, what) {
  const item = list.find(pred);
  if (!item) notFound(what);
  return item;
}
function vaultOrDenied() {
  const vault = st.backupVaults.find((v) => v.BackupVaultName === opt("--backup-vault-name"));
  if (!vault) fail("AccessDeniedException", "Insufficient privileges to perform this action.");
  return vault;
}
function remove(list, pred, what) {
  const i = list.findIndex(pred);
  if (i < 0) notFound(what);
  list.splice(i, 1);
  fs.writeFileSync(statePath, JSON.stringify(st));
  out({});
}
const tagList = (tags, k = "Key", v = "Value") => Object.entries(tags || {}).map(([a, b]) => ({ [k]: a, [v]: b }));
const role = () => find(st.roles, (r) => r.RoleName === opt("--role-name"), opt("--role-name"));
const domainName = () => find(st.domainNames, (n) => n.DomainName === opt("--domain-name"), "Domain name");
const inRegion = (c) => c.CertificateArn.includes(":acm:" + opt("--region") + ":");
const zone = () => find(st.hostedZones, (z) => z.Id === "/hostedzone/" + opt("--hosted-zone-id"), "Hosted zone");
const arnOfCluster = (c) => "arn:aws:dsql:us-east-2:123456789012:cluster/" + c.identifier;

if (op === "wait") out({});
switch (service + " " + op) {
  case "sts get-caller-identity": out({ Account: "123456789012" });

  case "cloudformation describe-stack-resource": {
    const name = opt("--stack-name");
    const stack = st.stacks[name];
    if (!stack) fail("ValidationError", "Stack '" + name + "' does not exist");
    const id = stack[opt("--logical-resource-id")];
    if (!id) fail("ValidationError", "Resource " + opt("--logical-resource-id") + " does not exist for stack " + name);
    out({ StackResourceDetail: { PhysicalResourceId: id } });
  }
  case "cloudformation describe-stacks": {
    const name = opt("--stack-name");
    if (!st.stacks[name]) fail("ValidationError", "Stack with id " + name + " does not exist");
    out({ Stacks: [{ StackName: name }] });
  }
  case "cloudformation delete-stack":
    delete st.stacks[opt("--stack-name")];
    fs.writeFileSync(statePath, JSON.stringify(st));
    out({});

  case "cognito-idp list-user-pools": out({ UserPools: st.userPools.map((p) => ({ Id: p.Id, Name: p.Name })) });
  case "cognito-idp describe-user-pool": {
    const p = find(st.userPools, (x) => x.Id === opt("--user-pool-id"), "User pool " + opt("--user-pool-id"));
    out({ UserPool: { Id: p.Id, Name: p.Name, UserPoolTags: p.Tags, DeletionProtection: p.DeletionProtection, CustomDomain: p.customDomain?.Domain } });
  }
  case "cognito-idp update-user-pool":
    find(st.userPools, (x) => x.Id === opt("--user-pool-id"), "User pool");
    out({});
  case "cognito-idp describe-user-pool-domain": {
    // AWS answers for a name that no pool has with an empty description.
    const p = st.userPools.find((x) => x.customDomain?.Domain === opt("--domain"));
    out({ DomainDescription: p ? { UserPoolId: p.Id, CustomDomainConfig: { CertificateArn: p.customDomain.CertificateArn } } : {} });
  }
  case "cognito-idp delete-user-pool-domain": {
    const p = st.userPools.find((x) => x.Id === opt("--user-pool-id") && x.customDomain?.Domain === opt("--domain"));
    if (!p) fail("InvalidParameterException", "No such domain or user pool exists.");
    delete p.customDomain;
    fs.writeFileSync(statePath, JSON.stringify(st));
    out({});
  }
  case "cognito-idp delete-user-pool":
    if (st.userPools.find((x) => x.Id === opt("--user-pool-id"))?.customDomain) {
      fail("InvalidParameterException", "User pool cannot be deleted. It has a domain configured that should be deleted first.");
    }
    remove(st.userPools, (x) => x.Id === opt("--user-pool-id"), "User pool " + opt("--user-pool-id"));
  case "cognito-identity list-identity-pools": out({ IdentityPools: st.identityPools });
  case "cognito-identity describe-identity-pool":
    out(find(st.identityPools, (x) => x.IdentityPoolId === opt("--identity-pool-id"), "IdentityPool"));
  case "cognito-identity delete-identity-pool":
    remove(st.identityPools, (x) => x.IdentityPoolId === opt("--identity-pool-id"), "IdentityPool " + opt("--identity-pool-id"));

  case "lambda list-functions": out({ Functions: st.lambdas.map((n) => ({ FunctionName: n })) });
  case "lambda delete-function": remove(st.lambdas, (n) => n === opt("--function-name"), "Function");
  case "logs describe-log-groups": {
    const prefix = opt("--log-group-name-prefix") || "";
    out({ logGroups: st.logGroups.filter((g) => g.startsWith(prefix)).map((g) => ({ logGroupName: g })) });
  }
  case "events list-rules":
    out({ Rules: st.eventRules.filter((n) => n.startsWith(opt("--name-prefix") || "")).map((n) => ({ Name: n })) });
  case "events list-targets-by-rule":
    find(st.eventRules, (n) => n === opt("--rule"), "Rule");
    out({ Targets: [{ Id: "jobs-tick-target" }] });
  case "events remove-targets":
    find(st.eventRules, (n) => n === opt("--rule"), "Rule");
    out({ FailedEntryCount: 0 });
  case "events delete-rule": remove(st.eventRules, (n) => n === opt("--name"), "Rule");
  case "logs delete-log-group": remove(st.logGroups, (g) => g === opt("--log-group-name"), "Log group");

  case "iam list-roles":
    out({ Roles: st.roles.map((r) => ({
      RoleName: r.RoleName,
      ...(r.PermissionsBoundaryArn ? { PermissionsBoundary: { PermissionsBoundaryArn: r.PermissionsBoundaryArn } } : {}),
    })) });
  case "iam list-role-tags": out({ Tags: tagList(role().Tags) });
  case "iam get-role": out({ Role: { RoleName: role().RoleName } });
  case "iam list-attached-role-policies":
    out({ AttachedPolicies: (role().AttachedPolicies || []).map((a) => ({ PolicyArn: a })) });
  case "iam list-role-policies": out({ PolicyNames: role().InlinePolicies || [] });
  case "iam delete-role-permissions-boundary": {
    const r = role();
    if (!r.PermissionsBoundaryArn) notFound("Permissions boundary");
    delete r.PermissionsBoundaryArn;
    fs.writeFileSync(statePath, JSON.stringify(st));
    out({});
  }
  case "iam detach-role-policy": {
    const r = role();
    r.AttachedPolicies = (r.AttachedPolicies || []).filter((a) => a !== opt("--policy-arn"));
    fs.writeFileSync(statePath, JSON.stringify(st));
    out({});
  }
  case "iam delete-role-policy": {
    const r = role();
    r.InlinePolicies = (r.InlinePolicies || []).filter((p) => p !== opt("--policy-name"));
    fs.writeFileSync(statePath, JSON.stringify(st));
    out({});
  }
  case "iam delete-role": remove(st.roles, (r) => r.RoleName === opt("--role-name"), "Role");
  case "iam get-policy": out({ Policy: { Arn: find(st.policies, (p) => p === opt("--policy-arn"), "Policy") } });
  case "iam list-entities-for-policy": out({ PolicyRoles: [] });
  case "iam list-policy-versions": out({ Versions: [] });
  case "iam delete-policy": remove(st.policies, (p) => p === opt("--policy-arn"), "Policy");

  case "apigatewayv2 get-apis": out({ Items: st.apis });
  case "apigatewayv2 delete-api":
    if (st.domainNames.some((n) => n.mappings.some((m) => m.ApiId === opt("--api-id")))) {
      fail("BadRequestException", "Deleting API failed. Please remove all base path mappings related to the API in your domains");
    }
    remove(st.apis, (a) => a.ApiId === opt("--api-id"), "API");
  case "apigatewayv2 get-domain-names":
    out({ Items: st.domainNames.map((n) => ({ DomainName: n.DomainName, Tags: n.Tags })) });
  case "apigatewayv2 get-domain-name":
    out({ DomainName: domainName().DomainName, DomainNameConfigurations: [{ ApiGatewayDomainName: domainName().target }] });
  case "apigatewayv2 get-api-mappings": out({ Items: domainName().mappings });
  case "apigatewayv2 delete-api-mapping":
    remove(domainName().mappings, (m) => m.ApiMappingId === opt("--api-mapping-id"), "API mapping");
  case "apigatewayv2 delete-domain-name": remove(st.domainNames, (n) => n === domainName(), "Domain name");

  case "dsql list-clusters":
    out({ clusters: st.dsqlClusters.map((c) => ({ identifier: c.identifier, arn: arnOfCluster(c) })) });
  case "dsql list-tags-for-resource":
    out({ tags: find(st.dsqlClusters, (c) => arnOfCluster(c) === opt("--resource-arn"), "Cluster").tags });
  case "dsql get-cluster": {
    const c = find(st.dsqlClusters, (x) => x.identifier === opt("--identifier"), "Cluster");
    out({ identifier: c.identifier, status: "ACTIVE", deletionProtectionEnabled: c.deletionProtectionEnabled });
  }
  case "dsql update-cluster":
    find(st.dsqlClusters, (x) => x.identifier === opt("--identifier"), "Cluster").deletionProtectionEnabled = false;
    fs.writeFileSync(statePath, JSON.stringify(st));
    out({});
  case "dsql delete-cluster": {
    const c = find(st.dsqlClusters, (x) => x.identifier === opt("--identifier"), "Cluster");
    if (c.deletionProtectionEnabled) fail("ValidationException", "Cluster has deletion protection enabled");
    remove(st.dsqlClusters, (x) => x === c, "Cluster");
  }

  case "cloudfront list-distributions":
    out({ DistributionList: st.distributions.length ? { Items: st.distributions } : { Quantity: 0 } });
  case "cloudfront get-distribution": {
    const d = find(st.distributions, (x) => x.Id === opt("--id"), "Distribution");
    out({ ETag: "E1", Distribution: { Id: d.Id, DomainName: d.DomainName, Status: "Deployed",
      DistributionConfig: { Enabled: false } } });
  }
  case "cloudfront get-distribution-config":
    find(st.distributions, (x) => x.Id === opt("--id"), "Distribution");
    out({ ETag: "E1", DistributionConfig: { Enabled: false, Aliases: { Quantity: 0 } } });
  case "cloudfront delete-distribution": remove(st.distributions, (x) => x.Id === opt("--id"), "Distribution");
  case "cloudfront list-key-groups": out({ KeyGroupList: { Items: [] } });
  case "cloudfront list-public-keys": out({ PublicKeyList: { Items: [] } });
  case "cloudfront list-origin-access-controls": out({ OriginAccessControlList: { Items: [] } });
  case "cloudfront list-cache-policies": out({ CachePolicyList: { Items: [] } });
  case "cloudfront list-response-headers-policies": out({ ResponseHeadersPolicyList: { Items: [] } });
  case "cloudfront describe-function": {
    const f = st.cloudFrontFunctions.find((x) => x.Name === opt("--name"));
    if (!f) fail("NoSuchFunctionExists", "The function does not exist");
    const arns = f.keyValueStores;
    out({ ETag: "E1", FunctionSummary: { Name: f.Name, FunctionConfig: { Comment: "", Runtime: "cloudfront-js-2.0",
      ...(arns.length ? { KeyValueStoreAssociations: { Quantity: arns.length,
        Items: arns.map((a) => ({ KeyValueStoreARN: a })) } } : {}) } } });
  }
  case "cloudfront delete-function":
    remove(st.cloudFrontFunctions, (x) => x.Name === opt("--name"), "Function");
  case "cloudfront describe-key-value-store": {
    const k = st.keyValueStores.find((x) => x.Name === opt("--name"));
    if (!k) fail("EntityNotFound", "The key value store does not exist");
    out({ ETag: "K1", KeyValueStore: { Name: k.Name, ARN: k.ARN } });
  }
  case "cloudfront delete-key-value-store":
    remove(st.keyValueStores, (x) => x.Name === opt("--name"), "Key value store");

  case "acm list-certificates":
    out({ CertificateSummaryList: st.certificates.filter(inRegion).map((c) => ({ CertificateArn: c.CertificateArn })) });
  case "acm list-tags-for-certificate":
    out({ Tags: tagList(find(st.certificates, (c) => c.CertificateArn === opt("--certificate-arn"), "Certificate").Tags) });
  case "acm describe-certificate": {
    const c = find(st.certificates, (x) => x.CertificateArn === opt("--certificate-arn"), "Certificate");
    out({ Certificate: { CertificateArn: c.CertificateArn, DomainName: c.DomainName, InUseBy: [] } });
  }
  case "acm delete-certificate": {
    const c = st.certificates.find((x) => x.CertificateArn === opt("--certificate-arn"));
    const used = c && [...st.domainNames, ...st.userPools.map((p) => p.customDomain || {})]
      .some((n) => n.CertificateArn === c.CertificateArn);
    if (c && (used || c.busyFor > 0)) {
      if (!used) c.busyFor -= 1;
      fs.writeFileSync(statePath, JSON.stringify(st));
      fail("ResourceInUseException", "Certificate " + c.CertificateArn + " is in use.");
    }
    remove(st.certificates, (x) => x === c, "Certificate");
  }
  case "route53 list-hosted-zones":
    out({ HostedZones: st.hostedZones.map((z) => ({ Id: z.Id, Name: z.Name, Config: { PrivateZone: false } })) });
  case "route53 list-resource-record-sets": {
    // Route53 starts at the first record at or after the asked name.
    const from = zone().records.findIndex((r) => r.Name === opt("--start-record-name") && r.Type === opt("--start-record-type"));
    out({ ResourceRecordSets: from < 0 ? [] : zone().records.slice(from, from + Number(opt("--max-items"))) });
  }
  case "route53 change-resource-record-sets": {
    const [change] = JSON.parse(opt("--change-batch")).Changes;
    if (change.Action !== "DELETE") fail("FakeUnmodeled", args.join(" "));
    const same = (r) => JSON.stringify(r) === JSON.stringify(change.ResourceRecordSet);
    if (!zone().records.some(same)) fail("InvalidChangeBatch", "the record does not match");
    remove(zone().records, same, "Record");
  }

  case "s3api head-bucket":
    if (!st.buckets.includes(opt("--bucket"))) fail("404", "Not Found");
    out({});
  case "s3api list-object-versions": {
    const held = st.objects.filter((o) => o.bucket === opt("--bucket"));
    out(held.length ? { Versions: held.map((o) => ({ Key: o.key, VersionId: "null" })) } : {});
  }
  case "s3api list-objects-v2": {
    const held = st.objects.filter((o) => o.bucket === opt("--bucket") && o.key.startsWith(opt("--prefix") || ""));
    out(held.length ? { Contents: held.map((o) => ({ Key: o.key })) } : {});
  }
  case "s3api delete-objects": {
    const payload = JSON.parse(fs.readFileSync(resolve(cwd, opt("--delete").replace("file://", "")), "utf8"));
    const keys = new Set(payload.Objects.map((o) => o.Key));
    st.objects = st.objects.filter((o) => o.bucket !== opt("--bucket") || !keys.has(o.key));
    fs.writeFileSync(statePath, JSON.stringify(st));
    out({});
  }
  case "s3api get-object": {
    if (!st.buckets.includes(opt("--bucket"))) fail("NoSuchBucket", "The specified bucket does not exist");
    const o = st.objects.find((x) => x.bucket === opt("--bucket") && x.key === opt("--key"));
    if (!o) fail("NoSuchKey", "The specified key does not exist.");
    fs.writeFileSync(resolve(cwd, args[args.length - 1]), o.body || "");
    out({});
  }
  case "s3api delete-bucket-policy": out({});
  case "s3api delete-bucket": remove(st.buckets, (b) => b === opt("--bucket"), "Bucket");

  case "ssm get-parameter":
    out({ Parameter: { Name: find(st.ssmParameters, (p) => p === opt("--name"), "Parameter") } });
  case "ssm get-parameters-by-path":
    out({ Parameters: st.ssmParameters.filter((p) => p.startsWith(opt("--path"))).map((p) => ({ Name: p })) });
  case "ssm delete-parameter": remove(st.ssmParameters, (p) => p === opt("--name"), "Parameter");

  case "backup list-backup-plans":
    out({ BackupPlansList: st.backupPlans.map(({ BackupPlanId, BackupPlanName }) => ({ BackupPlanId, BackupPlanName })) });
  case "backup list-backup-selections":
    out({ BackupSelectionsList: find(st.backupPlans, (p) => p.BackupPlanId === opt("--backup-plan-id"), "Backup plan").selections });
  case "backup delete-backup-selection":
    remove(find(st.backupPlans, (p) => p.BackupPlanId === opt("--backup-plan-id"), "Backup plan").selections,
      (x) => x.SelectionId === opt("--selection-id"), "Selection");
  case "backup delete-backup-plan": {
    const plan = find(st.backupPlans, (p) => p.BackupPlanId === opt("--backup-plan-id"), "Backup plan");
    if (plan.selections.length > 0) fail("InvalidRequestException", "Related backup plan selections must be deleted prior to backup plan deletion.");
    remove(st.backupPlans, (p) => p === plan, "Backup plan");
  }
  case "backup list-backup-vaults":
    out({ BackupVaultList: st.backupVaults.map((v) => ({ BackupVaultName: v.BackupVaultName,
      NumberOfRecoveryPoints: v.recoveryPoints.length })) });
  // AWS Backup answers a read of a missing vault with AccessDeniedException,
  // even for an administrator, never with a not-found error.
  case "backup describe-backup-vault": {
    const vault = vaultOrDenied();
    out({ BackupVaultName: vault.BackupVaultName, NumberOfRecoveryPoints: vault.recoveryPoints.length });
  }
  case "backup list-recovery-points-by-backup-vault":
    out({ RecoveryPoints: vaultOrDenied()
      .recoveryPoints.map((r) => ({ RecoveryPointArn: r.RecoveryPointArn, CalculatedLifecycle: { DeleteAt: r.DeleteAt } })) });
  case "backup delete-recovery-point":
    remove(find(st.backupVaults, (v) => v.BackupVaultName === opt("--backup-vault-name"), "Backup vault").recoveryPoints,
      (r) => r.RecoveryPointArn === opt("--recovery-point-arn"), "Recovery point");
  case "backup delete-backup-vault": {
    const vault = find(st.backupVaults, (v) => v.BackupVaultName === opt("--backup-vault-name"), "Backup vault");
    if (vault.recoveryPoints.length > 0) fail("InvalidRequestException", "Backup vault cannot be deleted because it contains recovery points.");
    remove(st.backupVaults, (v) => v === vault, "Backup vault");
  }

  case "cur describe-report-definitions":
    out({ ReportDefinitions: st.curReports.map((n) => ({ ReportName: n })) });
  case "cur delete-report-definition": remove(st.curReports, (n) => n === opt("--report-name"), "Report");

  case "iot describe-authorizer": {
    const a = find(st.iotAuthorizers, (x) => x.authorizerName === opt("--authorizer-name"), "Authorizer");
    out({ authorizerDescription: { authorizerName: a.authorizerName, status: a.status } });
  }
  case "iot update-authorizer": {
    const a = find(st.iotAuthorizers, (x) => x.authorizerName === opt("--authorizer-name"), "Authorizer");
    if (opt("--status")) a.status = opt("--status");
    fs.writeFileSync(statePath, JSON.stringify(st));
    out({ authorizerName: a.authorizerName });
  }
  case "iot delete-authorizer": {
    // IoT Core refuses to delete an active authorizer (STA-353 plan, probe P2).
    const a = find(st.iotAuthorizers, (x) => x.authorizerName === opt("--authorizer-name"), "Authorizer");
    if (a.status === "ACTIVE") fail("InvalidRequestException", "Cannot delete authorizer " + a.authorizerName + " in ACTIVE status. Update status to INACTIVE and delete.");
    remove(st.iotAuthorizers, (x) => x === a, "Authorizer");
  }

  default:
    fail("FakeUnmodeled", args.join(" "));
}
}
}
`;

export interface RunResult {
  status: number | null;
  output: string;
  /** Every aws call, as its space-joined arguments. */
  calls: string[];
  /** The account after the run. */
  account: Account;
}

export interface Sandbox {
  dir: string;
  configFile: string;
  /** Replaces one of the copied scripts with `body`. */
  stub(script: string, body: string): void;
  run(script: string, args: string[], account: Account): RunResult;
  cleanup(): void;
}

/** Starts the fake for one run. The thread ends with `stop()`, or with this process. */
function startFakeAws(files: { state: string; log: string }): {
  env: { FAKE_AWS_PORT: string; FAKE_AWS_TOKEN: string };
  stop(): void;
} {
  const port = new Int32Array(new SharedArrayBuffer(4));
  // The token keeps a call away from another program that reuses the port.
  const token = randomUUID();
  const worker = new Worker(FAKE_AWS, {
    eval: true,
    execArgv: [],
    workerData: { ...files, port, token, jmespath: JMESPATH },
  });
  worker.unref();
  const stop = () => void worker.terminate();
  // `run()` blocks this thread until the script ends, so it waits for the port the same way.
  if (Atomics.wait(port, 0, 0, FAKE_START_TIMEOUT) === "timed-out") {
    stop();
    throw new Error("The fake aws did not start.");
  }
  return { env: { FAKE_AWS_PORT: String(port[0]), FAKE_AWS_TOKEN: token }, stop };
}

/**
 * Copies every script in `scripts/` into a temp directory, puts the fake `aws`
 * first on PATH, and points STARKEEP_DIR at a temp config. `homeConfig`, when
 * given, becomes `$HOME/.starkeep/config.json`, the config a run without
 * STARKEEP_DIR would read.
 */
export function createSandbox(
  config: Record<string, unknown>,
  homeConfig?: Record<string, unknown>,
): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), "teardown-"));
  for (const sub of ["scripts", "bin", "starkeep", "env"]) mkdirSync(join(dir, sub));
  if (homeConfig) {
    mkdirSync(join(dir, ".starkeep"));
    writeFileSync(join(dir, ".starkeep", "config.json"), JSON.stringify(homeConfig));
  }
  for (const f of readdirSync(REPO_SCRIPTS)) {
    if (!f.endsWith(".sh")) continue;
    copyFileSync(join(REPO_SCRIPTS, f), join(dir, "scripts", f));
    chmodSync(join(dir, "scripts", f), 0o755);
  }
  writeFileSync(join(dir, "bin", "aws"), AWS_COMMAND);
  chmodSync(join(dir, "bin", "aws"), 0o755);
  // The scripts wait between retries of a throttled call. The tests skip the wait.
  writeFileSync(join(dir, "bin", "sleep"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "bin", "sleep"), 0o755);
  const configFile = join(dir, "starkeep", "config.json");
  writeFileSync(configFile, JSON.stringify(config));

  return {
    dir,
    configFile,
    stub(script, body) {
      writeFileSync(join(dir, "scripts", script), body);
      chmodSync(join(dir, "scripts", script), 0o755);
    },
    run(script, args, account) {
      const state = join(dir, "state.json");
      const log = join(dir, "aws.log");
      const unanswered = join(dir, "bin", "aws.unanswered");
      for (const c of account.changes ?? []) {
        if (!Number.isInteger(c.after) || c.after < 1)
          throw new Error(`The state change on "${c.match}" needs a positive whole \`after\`.`);
      }
      // A state change's function goes into the state file as its source text.
      writeFileSync(
        state,
        JSON.stringify(account, (_key, v: unknown) => (typeof v === "function" ? String(v) : v)),
      );
      writeFileSync(log, "");
      writeFileSync(unanswered, "");
      const fake = startFakeAws({ state, log });
      let result;
      try {
        result = spawnSync("bash", [join(dir, "scripts", script), ...args], {
          encoding: "utf8",
          env: {
            PATH: `${join(dir, "bin")}:${process.env.PATH}`,
            HOME: dir,
            STARKEEP_DIR: join(dir, "starkeep"),
            STARKEEP_ENV_DIR: join(dir, "env"),
            ...fake.env,
          },
        });
      } finally {
        fake.stop();
      }
      const missed = readFileSync(unanswered, "utf8").trim();
      if (missed) throw new Error(`The fake aws gave no answer to ${missed}.\n${result.stderr}`);
      const after = JSON.parse(readFileSync(state, "utf8")) as Account;
      // A change that never applied leaves the race untested, so the run fails.
      for (const c of (after.changes ?? []) as (StateChange & { seen?: number })[]) {
        if ((c.seen ?? 0) < c.after)
          throw new Error(
            `The state change on "${c.match}" never applied: ${c.seen ?? 0} of ${c.after} matching calls.`,
          );
      }
      // The changes come back as source text and counts, which no test reads.
      delete after.changes;
      return {
        status: result.status,
        output: result.stdout + result.stderr,
        calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
        account: after,
      };
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
