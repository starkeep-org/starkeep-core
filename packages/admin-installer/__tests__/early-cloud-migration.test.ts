/**
 * The cloud database's migrations on an existing cluster, before the cloud
 * data server's install changes anything (STA-295 rework 4).
 *
 * IAM and DSQL are stood in for by one small model: a role's inline policies,
 * and a connect as `admin` that DSQL refuses unless the session's role holds
 * `dsql:DbConnectAdmin` in an attached policy when the connect runs. The policy
 * documents are the real ones, so the check follows the action IAM requires.
 * Tier 3 found that the first version connected through the cloud data
 * server's role, which holds only `dsql:DbConnect` between installs.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MigrationError } from "@starkeep/storage-adapter";

const PREFIX = "sktest";
const ACCOUNT = "111122223333";
const INSTALL_DDL_ROLE = `${PREFIX}-install-ddl-role`;
const CDS_ROLE = `${PREFIX}-app-cloud-data-server-role`;

const iam = vi.hoisted(() => ({
  policies: new Map<string, Map<string, string>>(),
  calls: [] as string[],
  /** DSQL refuses this many connects after an attach, as IAM propagates. */
  staleDenials: 0,
  migrationError: null as Error | null,
  attachError: null as Error | null,
  detachError: null as Error | null,
}));

function noSuchEntity(policy: string): Error {
  return Object.assign(new Error(`The role policy with name ${policy} cannot be found.`), {
    name: "NoSuchEntityException",
  });
}

function holdsAdminConnect(role: string): boolean {
  for (const doc of iam.policies.get(role)?.values() ?? []) {
    const statements = (
      JSON.parse(doc) as { Statement: { Effect: string; Action: string | string[] }[] }
    ).Statement;
    for (const s of statements) {
      const actions = Array.isArray(s.Action) ? s.Action : [s.Action];
      if (s.Effect === "Allow" && actions.includes("dsql:DbConnectAdmin")) return true;
    }
  }
  return false;
}

vi.mock("../src/session", () => ({
  roleChain: vi.fn(async (arns: string[]) => {
    const role = arns.at(-1)!.split("/").at(-1)!;
    iam.calls.push(`assume ${role}`);
    return { accessKeyId: role, secretAccessKey: "SK" };
  }),
}));

vi.mock("../src/iam", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/iam")>();
  const { buildTempInstallDdlPolicy } = await import("../src/temp-policies");
  return {
    ...real,
    attachTempInstallDdlPolicy: vi.fn(async (prefix: string, appId: string) => {
      if (iam.attachError) throw iam.attachError;
      const role = `${prefix}-install-ddl-role`;
      if (!iam.policies.has(role)) iam.policies.set(role, new Map());
      iam.policies.get(role)!.set(`temp-install-ddl-${appId}`, buildTempInstallDdlPolicy(prefix));
      iam.calls.push(`attach temp-install-ddl-${appId}`);
    }),
    detachTempInstallDdlPolicy: vi.fn(async (prefix: string, appId: string) => {
      iam.calls.push(`detach temp-install-ddl-${appId}`);
      if (iam.detachError) throw iam.detachError;
      const name = `temp-install-ddl-${appId}`;
      if (!iam.policies.get(`${prefix}-install-ddl-role`)?.delete(name)) throw noSuchEntity(name);
    }),
  };
});

vi.mock("../src/dsql-schema-init", () => ({
  initializeCloudSchema: vi.fn(async (opts: { credentials: { accessKeyId: string } }) => {
    const role = opts.credentials.accessKeyId;
    if (!holdsAdminConnect(role) || iam.staleDenials > 0) {
      if (holdsAdminConnect(role)) iam.staleDenials--;
      iam.calls.push(`connect admin as ${role}: denied`);
      throw new Error("unable to accept connection, access denied");
    }
    iam.calls.push(`connect admin as ${role}`);
    if (iam.migrationError) throw iam.migrationError;
    return { said: ["Cloud database: current, 0001_baseline."] };
  }),
}));

const { initializeCloudSchema } = await import("../src/dsql-schema-init");
const { migrateExistingCloudDatabase, isClusterGone } =
  await import("../src/early-cloud-migration");
const { toOperationError } = await import("../src/operations/errors");

const input = {
  hostname: "abc.dsql.us-east-2.on.aws",
  region: "us-east-2",
  stackPrefix: PREFIX,
  accountId: ACCOUNT,
  managerRoleArn: `arn:aws:iam::${ACCOUNT}:role/${PREFIX}-manager-role`,
  manager: async () => ({
    accessKeyId: "manager",
    secretAccessKey: "SK",
    sessionToken: "ST",
    expiration: new Date(0),
  }),
};

beforeEach(() => {
  // Between installs: the cloud data server's role connects, but not as admin.
  iam.policies = new Map([
    [
      CDS_ROLE,
      new Map([
        [
          "runtime",
          JSON.stringify({
            Statement: [{ Effect: "Allow", Action: "dsql:DbConnect", Resource: "*" }],
          }),
        ],
      ]),
    ],
  ]);
  iam.calls = [];
  iam.staleDenials = 0;
  iam.migrationError = null;
  iam.attachError = null;
  iam.detachError = null;
  vi.useRealTimers();
});

describe("the cloud database's migrations before the deploy", () => {
  it("connect as admin through the install-ddl role, under a policy attached first and detached after", async () => {
    await migrateExistingCloudDatabase(input);
    expect(iam.calls).toEqual([
      "attach temp-install-ddl-cloud-data-server",
      `assume ${INSTALL_DDL_ROLE}`,
      `connect admin as ${INSTALL_DDL_ROLE}`,
      "detach temp-install-ddl-cloud-data-server",
    ]);
    expect(holdsAdminConnect(INSTALL_DDL_ROLE)).toBe(false);
  });

  it("leave the upgrades that need the new code to the run after the deploy", async () => {
    await migrateExistingCloudDatabase({ ...input, migrate: { build: "abc" } });
    expect(vi.mocked(initializeCloudSchema).mock.lastCall![0]).toMatchObject({
      migrate: { build: "abc", beforeDeploy: true },
    });
  });

  it("wait out IAM's propagation with a new session per attempt", async () => {
    iam.staleDenials = 1;
    await migrateExistingCloudDatabase(input);
    expect(iam.calls).toEqual([
      "attach temp-install-ddl-cloud-data-server",
      `assume ${INSTALL_DDL_ROLE}`,
      `connect admin as ${INSTALL_DDL_ROLE}: denied`,
      `assume ${INSTALL_DDL_ROLE}`,
      `connect admin as ${INSTALL_DDL_ROLE}`,
      "detach temp-install-ddl-cloud-data-server",
    ]);
  });

  it("detach the policy when a migration fails, and pass the failure on", async () => {
    iam.migrationError = new MigrationError("FAILED", "Upgrade 0002_keys failed: disk full.");
    await expect(migrateExistingCloudDatabase(input)).rejects.toBe(iam.migrationError);
    expect(iam.calls.at(-1)).toBe("detach temp-install-ddl-cloud-data-server");
    expect(holdsAdminConnect(INSTALL_DDL_ROLE)).toBe(false);
  });

  it("remove a policy that a crashed earlier run left attached", async () => {
    iam.policies.set(
      INSTALL_DDL_ROLE,
      new Map([["temp-install-ddl-cloud-data-server", '{"Statement":[]}']]),
    );
    await migrateExistingCloudDatabase(input);
    expect(iam.policies.get(INSTALL_DDL_ROLE)?.has("temp-install-ddl-cloud-data-server")).toBe(
      false,
    );
  });

  it("try the detach when the attach throws, and pass the attach's failure on", async () => {
    iam.attachError = Object.assign(new Error("Rate exceeded"), { name: "Throttling" });
    await expect(migrateExistingCloudDatabase(input)).rejects.toBe(iam.attachError);
    expect(iam.calls).toEqual(["detach temp-install-ddl-cloud-data-server"]);
  });

  it("pass a failed migration on when the detach fails too, and say the policy stayed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    iam.migrationError = new MigrationError("FAILED", "Upgrade 0002_keys failed: disk full.");
    iam.detachError = Object.assign(new Error("Rate exceeded"), { name: "Throttling" });
    await expect(migrateExistingCloudDatabase(input)).rejects.toBe(iam.migrationError);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(`temp-install-ddl-cloud-data-server on ${INSTALL_DDL_ROLE}`),
    );
    warn.mockRestore();
  });

  it("detach with a live Manager session, however long the migrations took", async () => {
    const { detachTempInstallDdlPolicy } = await import("../src/iam");
    let session = 0;
    const manager = async () => ({
      ...(await input.manager()),
      accessKeyId: `manager-${++session}`,
    });
    await migrateExistingCloudDatabase({ ...input, manager });
    expect(vi.mocked(detachTempInstallDdlPolicy).mock.lastCall?.[2].accessKeyId).toBe("manager-2");
  });

  it("stop when the detach fails after the migrations", async () => {
    iam.detachError = Object.assign(new Error("Rate exceeded"), { name: "Throttling" });
    await expect(migrateExistingCloudDatabase(input)).rejects.toBe(iam.detachError);
  });

  it("give up on a lasting refusal after the retry's bound, as a failed install, not an expired sign-in", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
    iam.staleDenials = Number.POSITIVE_INFINITY;
    const run = migrateExistingCloudDatabase(input);
    const failed = run.then(
      () => null,
      (err: unknown) => err,
    );
    await vi.runAllTimersAsync();
    const err = (await failed) as Error;
    vi.mocked(console.log).mockRestore();

    const connects = iam.calls.filter((c) => c.startsWith("connect admin"));
    expect(connects).toHaveLength(24);
    expect(iam.calls.at(-1)).toBe("detach temp-install-ddl-cloud-data-server");
    expect(err.message).toContain(`${INSTALL_DDL_ROLE}`);
    expect(err.message).toContain(input.hostname);
    const op = toOperationError(err);
    expect(op.code).toBe("INSTALL_FAILED");
  });

  it("pass a refused attach on as it came", async () => {
    iam.attachError = Object.assign(new Error("not authorized to perform: iam:PutRolePolicy"), {
      name: "AccessDenied",
    });
    await expect(migrateExistingCloudDatabase(input)).rejects.toBe(iam.attachError);
  });
});

describe("a cluster that no longer exists", () => {
  const host = input.hostname;
  const dnsError = (hostname: string) =>
    Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), {
      code: "ENOTFOUND",
      syscall: "getaddrinfo",
      hostname,
    });

  it("is a name lookup of the cluster's own hostname that finds nothing", () => {
    expect(isClusterGone(dnsError(host), host)).toBe(true);
    expect(isClusterGone(new Error("wrapped", { cause: dnsError(host) }), host)).toBe(true);
  });

  it("is not a lookup of another AWS endpoint that finds nothing", () => {
    expect(isClusterGone(dnsError("iam.amazonaws.com"), host)).toBe(false);
    expect(isClusterGone(dnsError("sts.us-east-2.amazonaws.com"), host)).toBe(false);
  });

  it("is not a migration that started", () => {
    const err = new MigrationError("FAILED", "Upgrade 0002_keys failed.");
    expect(isClusterGone(err, host)).toBe(false);
  });

  it("is not an attach that IAM's endpoint could not be found for", async () => {
    iam.attachError = dnsError("iam.amazonaws.com");
    const err = await migrateExistingCloudDatabase(input).catch((e: unknown) => e);
    expect(isClusterGone(err, host)).toBe(false);
  });
});
