/**
 * A throwaway Starkeep folder and an operation context whose AWS calls are
 * stand-ins, for the operation tests.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { rmSync } from "node:fs";
import { afterEach, expect } from "vitest";
import { DEFAULT_APPS_DIR } from "../../src/app-discovery.js";
import type { OperationContext, OperationOverrides } from "../../src/operations/context.js";
import type { OperationEvent } from "../../src/operations/events.js";

export const CREDS = { accessKeyId: "AKIA", secretAccessKey: "secret", sessionToken: "token" };

/** A config the cloud data server install has completed. */
export const INSTALLED_CONFIG = {
  stackPrefix: "sktest",
  accountId: "123456789012",
  userPoolId: "us-east-1_abc",
  userPoolClientId: "admin-client",
  identityPoolId: "us-east-1:pool",
  deviceUserPoolClientId: "device-client",
  cognitoDomain: "sktest.auth.us-east-1.amazoncognito.com",
  deploymentName: "Home",
  apiGatewayId: "gw",
  apiGatewayUrl: "https://gw.example",
  publicBaseUrl: "https://d123.cloudfront.net",
  authorizerId: "auth",
  s3Bucket: "bucket",
  auroraEndpoint: "abc.dsql.us-east-1.on.aws",
  apiGatewayExecutionArn: "arn:aws:execute-api:us-east-1:123456789012:gw",
  cloudAppsUserPoolClientId: "cloud-apps",
  mobileAppsUserPoolClientId: "mobile-apps",
};

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export function starkeepDirWith(config: Record<string, unknown> | null): string {
  const dir = mkdtempSync(join(tmpdir(), "op-test-sk-"));
  dirs.push(dir);
  if (config) writeFileSync(join(dir, "config.json"), JSON.stringify(config));
  return dir;
}

export function readConfigIn(dir: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(dir, "config.json"), "utf8")) as Record<string, unknown>;
}

/** A copy of core's example app, with `patch` merged into its manifest. */
export function exampleApp(patch: Record<string, unknown> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "op-test-app-"));
  dirs.push(dir);
  const manifest = JSON.parse(
    readFileSync(join(DEFAULT_APPS_DIR, "starkeep.manifest.json"), "utf-8"),
  ) as Record<string, unknown>;
  writeFileSync(join(dir, "starkeep.manifest.json"), JSON.stringify({ ...manifest, ...patch }));
  cpSync(join(DEFAULT_APPS_DIR, "package.json"), join(dir, "package.json"));
  return dir;
}

/**
 * A stand-in AWS Backup client over one deployment's plan, selection and
 * vault. `plan: null` is a deployment whose backups no install set up yet;
 * `deny` makes every call fail as a sign-in without the bootstrap's grants.
 * Each call's command name lands in `calls`.
 */
export interface FakeBackupWorld {
  plan: { id: string; schedule: string; keepDays: number; createdAt: Date } | null;
  selection: boolean;
  recoveryPoints: Array<{ arn: string; createdAt: Date; deleteAt: Date; scheduled: boolean }>;
  jobs: Array<{ id: string; state: string; createdAt: Date; scheduled?: boolean; reason?: string }>;
  /** The states a started job's polls go through. */
  jobStates: Array<{ State: string; PercentDone?: string; StatusMessage?: string }>;
  deny: boolean;
  dsqlOptIn: boolean;
  calls: string[];
  inputs: Record<string, unknown[]>;
}

export function fakeBackupWorld(patch: Partial<FakeBackupWorld> = {}): FakeBackupWorld {
  return {
    plan: {
      id: "plan-1",
      schedule: "cron(0 5 ? * * *)",
      keepDays: 30,
      createdAt: new Date("2026-01-01T00:00:00Z"),
    },
    selection: true,
    recoveryPoints: [],
    jobs: [],
    jobStates: [{ State: "COMPLETED" }],
    deny: false,
    dsqlOptIn: true,
    calls: [],
    inputs: {},
    ...patch,
  };
}

export function fakeBackupClient(world: FakeBackupWorld): {
  send(command: unknown): Promise<unknown>;
} {
  let polls = 0;
  return {
    async send(command: unknown) {
      const name = (command as object).constructor.name.replace(/Command$/, "");
      const input = (command as { input: Record<string, unknown> }).input;
      world.calls.push(name);
      (world.inputs[name] ??= []).push(input);
      if (world.deny) {
        throw Object.assign(new Error("not authorized"), { name: "AccessDeniedException" });
      }
      const planList = () =>
        world.plan
          ? [
              {
                BackupPlanName: "sktest-backups",
                BackupPlanId: world.plan.id,
                CreationDate: world.plan.createdAt,
              },
            ]
          : [];
      switch (name) {
        case "DescribeRegionSettings":
          return { ResourceTypeOptInPreference: { DSQL: world.dsqlOptIn } };
        case "CreateBackupVault":
          return {};
        case "ListBackupPlans":
          return { BackupPlansList: planList() };
        case "CreateBackupPlan":
          world.plan = {
            id: "plan-new",
            schedule: "cron(0 5 ? * * *)",
            keepDays: 30,
            createdAt: new Date(),
          };
          return { BackupPlanId: world.plan.id };
        case "CreateBackupSelection":
          world.selection = true;
          return { SelectionId: "sel-1" };
        case "DeleteBackupSelection":
          world.selection = false;
          return {};
        case "GetBackupPlan":
          return {
            BackupPlan: {
              Rules: [
                {
                  RuleName: "scheduled",
                  ScheduleExpression: world.plan!.schedule,
                  Lifecycle: { DeleteAfterDays: world.plan!.keepDays },
                },
              ],
            },
          };
        case "UpdateBackupPlan": {
          const rule = (input.BackupPlan as { Rules: Array<Record<string, unknown>> }).Rules[0]!;
          world.plan!.schedule = rule.ScheduleExpression as string;
          world.plan!.keepDays = (rule.Lifecycle as { DeleteAfterDays: number }).DeleteAfterDays;
          return {};
        }
        case "ListBackupSelections":
          return {
            BackupSelectionsList: world.selection
              ? [{ SelectionName: "sktest-database", SelectionId: "sel-1" }]
              : [],
          };
        case "ListRecoveryPointsByBackupVault":
          return {
            RecoveryPoints: world.recoveryPoints.map((r) => ({
              RecoveryPointArn: r.arn,
              Status: "COMPLETED",
              CreationDate: r.createdAt,
              CalculatedLifecycle: { DeleteAt: r.deleteAt },
              ...(r.scheduled ? { CreatedBy: { BackupPlanId: world.plan?.id } } : {}),
            })),
          };
        case "ListTags":
          return { Tags: { "starkeep:backupKind": "on-demand" } };
        case "ListBackupJobs":
          return {
            BackupJobs: world.jobs.map((j) => ({
              BackupJobId: j.id,
              State: j.state,
              CreationDate: j.createdAt,
              StatusMessage: j.reason,
              ...(j.scheduled ? { CreatedBy: { BackupPlanId: world.plan?.id } } : {}),
            })),
          };
        case "StartBackupJob":
          return { BackupJobId: "job-new" };
        case "DescribeBackupJob": {
          const state = world.jobStates[Math.min(polls, world.jobStates.length - 1)]!;
          polls += 1;
          return state.State === "COMPLETED"
            ? {
                ...state,
                RecoveryPointArn: "arn:aws:backup:us-east-1:123456789012:recovery-point:new",
              }
            : state;
        }
        case "DescribeRecoveryPoint":
          return {
            CompletionDate: new Date("2026-12-08T12:03:00Z"),
            CalculatedLifecycle: { DeleteAt: new Date("2027-01-07T12:03:00Z") },
          };
        default:
          throw new Error(`The fake Backup client does not model ${name}.`);
      }
    },
  };
}

export interface TestContext {
  ctx: OperationContext;
  events: OperationEvent[];
  emit: (e: OperationEvent) => void;
  lanes: string[];
  progress(): string;
}

export function testContext(
  starkeepDir: string,
  overrides: OperationOverrides = {},
  options: { signedIn?: boolean } = {},
): TestContext {
  const events: OperationEvent[] = [];
  const lanes: string[] = [];
  return {
    events,
    lanes,
    emit: (e) => void events.push(e),
    progress: () =>
      events
        .filter((e): e is Extract<OperationEvent, { type: "progress" }> => e.type === "progress")
        .map((e) => e.message)
        .join("\n"),
    ctx: {
      starkeepDir,
      adminLane: async (region) => {
        lanes.push(region);
        if (options.signedIn === false) {
          const { OperationError } = await import("../../src/operations/errors.js");
          throw new OperationError("NOT_SIGNED_IN", "Run `starkeep login --admin` first.");
        }
        return CREDS;
      },
      overrides: {
        sts: { send: async () => ({ Account: "999999999999" }) } as never,
        platformRecord: { read: async () => null, write: async () => {} },
        deployedAppSource: async () => null,
        findForeignRecords: async () => [],
        backupClient: fakeBackupClient(fakeBackupWorld()),
        sleep: async () => {},
        ...overrides,
      },
    },
  };
}

/** An `expect(...).rejects` matcher input for an OperationError with `code`. */
export function withCode(code: string) {
  return expect.objectContaining({ name: "OperationError", code });
}

/**
 * A git repository shaped like a platform checkout, with `commit` to add a
 * commit and `branch` to work on another branch.
 */
export function platformRepo(): {
  dir: string;
  git: (...args: string[]) => string;
  commit: (file: string, text: string) => string;
} {
  const dir = mkdtempSync(join(tmpdir(), "op-test-repo-"));
  dirs.push(dir);
  const git = (...args: string[]) =>
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  git("init", "-q", "-b", "main");
  const commit = (file: string, text: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
    git("add", file);
    git("commit", "-q", "-m", `edit ${file}`);
    return git("rev-parse", "HEAD");
  };
  commit("pnpm-lock.yaml", "lock");
  commit("packages/admin-installer/index.ts", "one");
  return { dir, git, commit };
}
