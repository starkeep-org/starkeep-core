/**
 * A stand-in AWS Backup client for tests in this package and the CLI's
 * (STA-309). It holds one deployment's plan, selection, vault and jobs in
 * memory, under the names `backups.ts` gives the world's prefix.
 */
/**
 * A stand-in AWS Backup client over one deployment's plan, selection and
 * vault. `plan: null` is a deployment whose backups no install set up yet;
 * `deny` makes every call fail as a sign-in without the bootstrap's grants.
 * Each call's command name lands in `calls`.
 */
export interface FakeBackupWorld {
  prefix: string;
  plan: { id: string; schedule: string; keepDays: number; createdAt: Date } | null;
  selection: boolean;
  /**
   * The plan's off mark. Unset, it follows the selection: a plan without one
   * reads as the operator's "off". False with no selection is a setup that
   * stopped half way.
   */
  offTag?: boolean;
  recoveryPoints: Array<{
    arn: string;
    createdAt: Date;
    deleteAt: Date;
    scheduled: boolean;
    tags?: Record<string, string>;
    /** The cluster that the backup holds, or the deployment's own, `abc`. */
    clusterId?: string;
  }>;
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
    prefix: "sktest",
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
      const planArn = () => `arn:aws:backup:us-east-1:123456789012:backup-plan:${world.plan?.id}`;
      const planList = () =>
        world.plan
          ? [
              {
                BackupPlanName: `${world.prefix}-backups`,
                BackupPlanId: world.plan.id,
                BackupPlanArn: planArn(),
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
              ? [{ SelectionName: `${world.prefix}-database`, SelectionId: "sel-1" }]
              : [],
          };
        case "ListRecoveryPointsByBackupVault":
          return {
            RecoveryPoints: world.recoveryPoints.map((r) => ({
              RecoveryPointArn: r.arn,
              ResourceArn: `arn:aws:dsql:us-east-2:123:cluster/${r.clusterId ?? "abc"}`,
              Status: "COMPLETED",
              CreationDate: r.createdAt,
              CalculatedLifecycle: { DeleteAt: r.deleteAt },
              ...(r.scheduled ? { CreatedBy: { BackupPlanId: world.plan?.id } } : {}),
            })),
          };
        case "TagResource":
          if (input.ResourceArn === planArn()) world.offTag = true;
          return {};
        case "UntagResource":
          if (input.ResourceArn === planArn()) world.offTag = false;
          return {};
        case "ListTags":
          if (input.ResourceArn === planArn()) {
            return {
              Tags: {
                StackPrefix: world.prefix,
                ...((world.offTag ?? !world.selection) ? { "starkeep:backups": "off" } : {}),
              },
            };
          }
          return {
            Tags: world.recoveryPoints.find((r) => r.arn === input.ResourceArn)?.tags ?? {},
          };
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
