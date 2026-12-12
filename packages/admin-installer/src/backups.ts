/**
 * The cloud database's backups through AWS Backup (STA-309): setting them up,
 * reading their state, changing the schedule, and a backup on demand.
 *
 * Every call runs with the cloud operator's sign-in. The bootstrap stack
 * holds the backup role and the sign-in's grants (`admin-backups-policy.ts`);
 * this module creates, with the sign-in and create-if-missing, what holds the
 * operator's settings or outlives the stack:
 *
 * - the vault `<prefix>-backups`, where every backup lives;
 * - the plan `<prefix>-backups`, whose one rule, `scheduled`, holds the
 *   frequency and the time kept. The plan is the only record of the settings,
 *   so a redeploy, an update or a reinstall keeps them (R3, plan D3);
 * - the plan's selection `<prefix>-database`, which picks the cluster by its
 *   `starkeep:stackPrefix` tag. "On" means the selection exists; "off" marks
 *   the plan with `starkeep:backups=off`, deletes the selection and keeps the
 *   plan, so "on" restores the saved settings (R5). A plan with neither is a
 *   setup that stopped half way, which reads as "not set up" until the next
 *   install or update finishes it (contingency C4).
 *
 * No function here deletes a backup: a settings change or "off" leaves every
 * backup to its own expiry (R6), and the sign-in holds no delete grant.
 */
import {
  BackupClient,
  CreateBackupPlanCommand,
  CreateBackupSelectionCommand,
  CreateBackupVaultCommand,
  DeleteBackupSelectionCommand,
  DescribeBackupJobCommand,
  DescribeRecoveryPointCommand,
  DescribeRegionSettingsCommand,
  GetBackupPlanCommand,
  ListBackupJobsCommand,
  ListBackupPlansCommand,
  ListBackupSelectionsCommand,
  ListRecoveryPointsByBackupVaultCommand,
  ListTagsCommand,
  StartBackupJobCommand,
  TagResourceCommand,
  UntagResourceCommand,
  UpdateBackupPlanCommand,
  type BackupJob,
  type BackupRule,
  type BackupRuleInput,
  type RecoveryPointByBackupVault,
} from "@aws-sdk/client-backup";
import { GetCallerIdentityCommand, STSClient } from "@aws-sdk/client-sts";
import {
  COMPLETION_WINDOW_MINUTES,
  DEFAULT_BACKUP_SETTINGS,
  START_WINDOW_MINUTES,
  frequencyOfSchedule,
  intervalMsOf,
  scheduleExpressionOf,
  settingsRefusal,
  type BackupFrequency,
  type BackupSettings,
} from "./backup-settings";
import {
  BACKING_UP_LINE,
  OFF_BEFORE_UPGRADE_LINE,
  SET_UP_WITH_BOOTSTRAP,
  SET_UP_WITH_UPDATE,
  WAITING_LINE,
  failedLine,
  notSetUpLine,
  regionOffLine,
} from "./backups-text";
import { OperationError } from "./operations/errors";
import { isAccessDeniedError } from "./retry-on-access-denied";
import type { Emit } from "./operations/events";

export { BackupClient };

/** The deployment whose backups the calls reach. */
export interface BackupTarget {
  stackPrefix: string;
  region: string;
  accountId: string;
  /** The cloud database's cluster id, or null when no cloud data server is installed. */
  clusterId: string | null;
}

/** An AWS Backup client for one deployment, with stand-ins for time in tests. */
export interface BackupAws {
  client: Pick<BackupClient, "send">;
  target: BackupTarget;
  /** Waits between polls and retries. Defaults to a real wait. */
  sleep?: (ms: number) => Promise<void>;
  /** The current time. Defaults to the clock. */
  now?: () => Date;
}

/** A client for `region`, with the given credentials or the process's own. */
export function createBackupClient(
  region: string,
  credentials?: { accessKeyId: string; secretAccessKey: string; sessionToken?: string },
): BackupClient {
  return new BackupClient({ region, ...(credentials ? { credentials } : {}) });
}

/**
 * The Backup client a terminal or admin-web reads with: the admin session's
 * credentials, and the deployment from `config.json`. The account comes from
 * the config, or from the credentials when an older install left it out.
 */
export async function backupAwsForAdmin(
  config: { stackPrefix: string; accountId?: unknown; auroraEndpoint?: unknown },
  admin: {
    region: string;
    stsCredentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string };
  },
): Promise<BackupAws> {
  const credentials = {
    accessKeyId: admin.stsCredentials.accessKeyId,
    secretAccessKey: admin.stsCredentials.secretAccessKey,
    sessionToken: admin.stsCredentials.sessionToken,
  };
  let accountId = typeof config.accountId === "string" ? config.accountId : "";
  if (!accountId) {
    const identity = await new STSClient({ region: admin.region, credentials }).send(
      new GetCallerIdentityCommand({}),
    );
    accountId = identity.Account ?? "";
  }
  return {
    client: createBackupClient(admin.region, credentials),
    target: {
      stackPrefix: config.stackPrefix,
      region: admin.region,
      accountId,
      clusterId: clusterIdOf(
        typeof config.auroraEndpoint === "string" ? config.auroraEndpoint : undefined,
      ),
    },
  };
}

/** The names of a deployment's backup resources (plan D1). */
export function backupNames(stackPrefix: string): {
  vault: string;
  plan: string;
  selection: string;
  role: string;
} {
  return {
    vault: `${stackPrefix}-backups`,
    plan: `${stackPrefix}-backups`,
    selection: `${stackPrefix}-database`,
    role: `${stackPrefix}-backup-role`,
  };
}

/** The cluster id in a DSQL endpoint: its first label. */
export function clusterIdOf(auroraEndpoint: string | undefined): string | null {
  const id = auroraEndpoint?.split(".")[0]?.trim();
  return id ? id : null;
}

function clusterArn(target: BackupTarget, clusterId: string): string {
  return `arn:aws:dsql:${target.region}:${target.accountId}:cluster/${clusterId}`;
}

function backupRoleArn(target: BackupTarget): string {
  return `arn:aws:iam::${target.accountId}:role/${backupNames(target.stackPrefix).role}`;
}

/** The rule's name in the plan, and the tag its backups carry. */
const RULE_NAME = "scheduled";
const KIND_TAG = "starkeep:backupKind";
const UPGRADE_TAG = "starkeep:upgradeId";
/** The tag that scopes the sign-in's plan grants (`admin-backups-policy.ts`). */
const PLAN_TAG = "StackPrefix";
/**
 * The plan's mark that the operator turned scheduled backups off (plan
 * contingency C4). A plan without its selection and without the mark is a
 * setup that stopped half way, which reads as "not set up", never as "off".
 */
const OFF_TAG = "starkeep:backups";

const RUNNING_STATES = new Set(["CREATED", "PENDING", "RUNNING", "ABORTING"]);
const FAILED_STATES = new Set(["FAILED", "ABORTED", "EXPIRED"]);
const POLL_MS = 10_000;

const realSleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

function errorName(err: unknown): string {
  return (err as { name?: string; Code?: string })?.name ?? (err as { Code?: string })?.Code ?? "";
}

function isAccessDenied(err: unknown): boolean {
  const name = errorName(err);
  return name === "AccessDeniedException" || name === "AccessDenied";
}

function isNotFound(err: unknown): boolean {
  return errorName(err) === "ResourceNotFoundException";
}

function isThrottled(err: unknown): boolean {
  const name = errorName(err);
  const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
  return (
    /Throttl|TooManyRequests|RequestLimitExceeded/.test(name) || status === 429 || status === 503
  );
}

/**
 * One AWS call, tried again after a throttle or a 503 (the profile's
 * transient errors), so a busy account does not fail a backup.
 */
async function send<T>(aws: BackupAws, command: object): Promise<T> {
  const sleep = aws.sleep ?? realSleep;
  for (const delay of [1000, 2000, 4000, 8000, null]) {
    try {
      return (await aws.client.send(command as never)) as T;
    } catch (err) {
      if (delay === null || !isThrottled(err)) throw err;
      await sleep(delay);
    }
  }
  throw new Error("unreachable");
}

// ── The settings ────────────────────────────────────────────────────────────

/** Whether, and how, the deployment backs up. */
export type BackupSetup =
  | {
      state: "not-set-up";
      /** The update command that sets backups up. */
      command: string;
      /** Why, when the command alone does not say: the region's opt-in. */
      reason?: string;
    }
  | {
      state: "on" | "off";
      frequency: BackupFrequency | "custom";
      keepDays: number;
      planId: string;
      planArn: string;
      /** When the plan was created, so a new plan's first interval warns about nothing. */
      planCreatedAt: Date | null;
      selectionId: string | null;
      /** The rule as AWS holds it, for a change that keeps its custom schedule. */
      scheduleExpression: string;
    };

const notSetUp = (command: string, reason?: string): BackupSetup => ({
  state: "not-set-up",
  command,
  ...(reason ? { reason } : {}),
});

async function findPlan(
  aws: BackupAws,
): Promise<{ planId: string; planArn: string; createdAt: Date | null } | null> {
  const name = backupNames(aws.target.stackPrefix).plan;
  let token: string | undefined;
  do {
    const page = await send<{
      BackupPlansList?: Array<{
        BackupPlanName?: string;
        BackupPlanId?: string;
        BackupPlanArn?: string;
        CreationDate?: Date;
      }>;
      NextToken?: string;
    }>(aws, new ListBackupPlansCommand({ ...(token ? { NextToken: token } : {}) }));
    const found = page.BackupPlansList?.find((p) => p.BackupPlanName === name && p.BackupPlanId);
    if (found) {
      const planId = found.BackupPlanId!;
      return {
        planId,
        planArn:
          found.BackupPlanArn ??
          `arn:aws:backup:${aws.target.region}:${aws.target.accountId}:backup-plan:${planId}`,
        createdAt: found.CreationDate ?? null,
      };
    }
    token = page.NextToken;
  } while (token);
  return null;
}

async function findSelection(aws: BackupAws, planId: string): Promise<string | null> {
  const name = backupNames(aws.target.stackPrefix).selection;
  let token: string | undefined;
  do {
    const page = await send<{
      BackupSelectionsList?: Array<{ SelectionName?: string; SelectionId?: string }>;
      NextToken?: string;
    }>(
      aws,
      new ListBackupSelectionsCommand({
        BackupPlanId: planId,
        ...(token ? { NextToken: token } : {}),
      }),
    );
    const found = page.BackupSelectionsList?.find((s) => s.SelectionName === name);
    if (found?.SelectionId) return found.SelectionId;
    token = page.NextToken;
  } while (token);
  return null;
}

/**
 * The deployment's backup settings, from the plan alone. A sign-in that may
 * not list plans predates the bootstrap's grants, so backups are "not set up"
 * until the bootstrap update (BACKUP-004).
 */
export async function readBackupSetup(aws: BackupAws): Promise<BackupSetup> {
  let plan: Awaited<ReturnType<typeof findPlan>>;
  try {
    plan = await findPlan(aws);
  } catch (err) {
    if (isAccessDenied(err)) return notSetUp(SET_UP_WITH_BOOTSTRAP);
    throw err;
  }
  if (!plan) return notSetUp(SET_UP_WITH_UPDATE);
  const got = await send<{ BackupPlan?: { Rules?: BackupRule[] } }>(
    aws,
    new GetBackupPlanCommand({ BackupPlanId: plan.planId }),
  );
  const rules = got.BackupPlan?.Rules ?? [];
  const rule = rules.find((r) => r.RuleName === RULE_NAME) ?? rules[0];
  const scheduleExpression = rule?.ScheduleExpression ?? "";
  const selectionId = await findSelection(aws, plan.planId);
  if (!selectionId && !(await markedOff(aws, plan.planArn))) return notSetUp(SET_UP_WITH_UPDATE);
  return {
    state: selectionId ? "on" : "off",
    frequency: frequencyOfSchedule(scheduleExpression),
    keepDays: rule?.Lifecycle?.DeleteAfterDays ?? DEFAULT_BACKUP_SETTINGS.keepDays,
    planId: plan.planId,
    planArn: plan.planArn,
    planCreatedAt: plan.createdAt,
    selectionId,
    scheduleExpression,
  };
}

/** Whether the operator turned scheduled backups off: the plan carries the off mark. */
async function markedOff(aws: BackupAws, planArn: string): Promise<boolean> {
  const tags = await send<{ Tags?: Record<string, string> }>(
    aws,
    new ListTagsCommand({ ResourceArn: planArn }),
  );
  return tags.Tags?.[OFF_TAG] === "off";
}

function ruleInput(vault: string, scheduleExpression: string, keepDays: number): BackupRuleInput {
  return {
    RuleName: RULE_NAME,
    TargetBackupVaultName: vault,
    ScheduleExpression: scheduleExpression,
    ScheduleExpressionTimezone: "Etc/UTC",
    StartWindowMinutes: START_WINDOW_MINUTES,
    CompletionWindowMinutes: COMPLETION_WINDOW_MINUTES,
    Lifecycle: { DeleteAfterDays: keepDays },
    RecoveryPointTags: { [KIND_TAG]: "scheduled" },
  };
}

async function createSelection(aws: BackupAws, planId: string): Promise<string | null> {
  const names = backupNames(aws.target.stackPrefix);
  const created = await send<{ SelectionId?: string }>(
    aws,
    new CreateBackupSelectionCommand({
      BackupPlanId: planId,
      BackupSelection: {
        SelectionName: names.selection,
        IamRoleArn: backupRoleArn(aws.target),
        Resources: ["arn:aws:dsql:*:*:cluster/*"],
        Conditions: {
          StringEquals: [
            {
              ConditionKey: "aws:ResourceTag/starkeep:stackPrefix",
              ConditionValue: aws.target.stackPrefix,
            },
          ],
        },
      },
    }),
  );
  return created.SelectionId ?? null;
}

/**
 * Create the selection, tried again for about 30 seconds while a refusal can
 * be IAM propagation: right after a bootstrap update attaches the sign-in's
 * grants, `iam:PassRole` to the backup role may still be refused, and AWS
 * Backup may not yet assume the new role. The same refusals as
 * `retryOnAccessDenied` (`retry-on-access-denied.ts`), with this module's
 * injected wait.
 */
async function createSelectionPatiently(aws: BackupAws, planId: string): Promise<void> {
  const sleep = aws.sleep ?? realSleep;
  for (const delay of [1000, 2000, 4000, 8000, 15000, null]) {
    try {
      await createSelection(aws, planId);
      return;
    } catch (err) {
      const propagating =
        isAccessDeniedError(err) || errorName(err) === "InvalidParameterValueException";
      if (delay === null || !propagating) throw err;
      await sleep(delay);
    }
  }
}

export interface EnsureBackupsResult {
  /** Whether this call created the plan, and so set backups up for the first time. */
  created: boolean;
  setup: BackupSetup;
}

/**
 * Set backups up, create-if-missing (plan D8): the vault, then the plan with
 * the default settings and its selection. An existing plan stays as it is,
 * "off" included. A sign-in without the grants, or a region where the
 * account has AWS Backup off for DSQL, leaves backups "not set up"; the
 * install and the update go on either way.
 */
export async function ensureBackups(aws: BackupAws): Promise<EnsureBackupsResult> {
  const names = backupNames(aws.target.stackPrefix);
  try {
    const settings = await send<{ ResourceTypeOptInPreference?: Record<string, boolean> }>(
      aws,
      new DescribeRegionSettingsCommand({}),
    );
    if (settings.ResourceTypeOptInPreference?.DSQL === false) {
      return {
        created: false,
        setup: notSetUp(SET_UP_WITH_UPDATE, regionOffLine(aws.target.region)),
      };
    }
    try {
      await send(
        aws,
        new CreateBackupVaultCommand({
          BackupVaultName: names.vault,
          BackupVaultTags: { [PLAN_TAG]: aws.target.stackPrefix, "starkeep:managed": "true" },
        }),
      );
    } catch (err) {
      if (errorName(err) !== "AlreadyExistsException") throw err;
    }
    const existing = await findPlan(aws);
    if (existing) {
      const setup = await readBackupSetup(aws);
      if (setup.state !== "not-set-up") return { created: false, setup };
      // A setup that stopped between the plan and its selection.
      await createSelectionPatiently(aws, existing.planId);
      return { created: true, setup: await readBackupSetup(aws) };
    }
    const plan = await send<{ BackupPlanId?: string }>(
      aws,
      new CreateBackupPlanCommand({
        BackupPlan: {
          BackupPlanName: names.plan,
          Rules: [
            ruleInput(
              names.vault,
              scheduleExpressionOf(DEFAULT_BACKUP_SETTINGS.frequency),
              DEFAULT_BACKUP_SETTINGS.keepDays,
            ),
          ],
        },
        BackupPlanTags: { [PLAN_TAG]: aws.target.stackPrefix, "starkeep:managed": "true" },
      }),
    );
    if (!plan.BackupPlanId) throw new Error("AWS Backup created the plan but returned no id.");
    await createSelectionPatiently(aws, plan.BackupPlanId);
  } catch (err) {
    if (isAccessDenied(err)) return { created: false, setup: notSetUp(SET_UP_WITH_BOOTSTRAP) };
    throw err;
  }
  return { created: true, setup: await readBackupSetup(aws) };
}

function requireSetUp(
  setup: BackupSetup,
): asserts setup is Exclude<BackupSetup, { state: "not-set-up" }> {
  if (setup.state === "not-set-up") {
    throw new OperationError("BACKUPS_NOT_SET_UP", setup.reason ?? notSetUpLine(setup.command));
  }
}

/**
 * Change the frequency, the time kept, or both (BACKUP-009). Either one alone
 * keeps the other. A schedule someone changed in the AWS console stays as it
 * is under a change of the time kept alone. Backups already taken keep their
 * expiry (BACKUP-010). The change works whether the schedule is on or off.
 */
export async function changeBackupSettings(
  aws: BackupAws,
  change: { frequency?: BackupFrequency; keepDays?: number },
): Promise<BackupSetup> {
  const setup = await readBackupSetup(aws);
  requireSetUp(setup);
  const keepDays = change.keepDays ?? setup.keepDays;
  const frequency = change.frequency ?? setup.frequency;
  if (frequency !== "custom") {
    const refusal = settingsRefusal({ frequency, keepDays } satisfies BackupSettings);
    if (refusal) throw new OperationError("INVALID_INPUT", refusal);
  } else {
    const refusal = settingsRefusal({ frequency: "daily", keepDays });
    if (refusal) throw new OperationError("INVALID_INPUT", refusal);
  }
  const expression =
    frequency === "custom" ? setup.scheduleExpression : scheduleExpressionOf(frequency);
  const names = backupNames(aws.target.stackPrefix);
  await send(
    aws,
    new UpdateBackupPlanCommand({
      BackupPlanId: setup.planId,
      BackupPlan: {
        BackupPlanName: names.plan,
        Rules: [ruleInput(names.vault, expression, keepDays)],
      },
    }),
  );
  return readBackupSetup(aws);
}

/**
 * Turn scheduled backups on or off (BACKUP-012, BACKUP-013). Off marks the
 * plan off and deletes the selection only; the plan keeps the settings for
 * the next "on", and backups on demand still work (BACKUP-014).
 */
export async function setScheduledBackups(aws: BackupAws, on: boolean): Promise<BackupSetup> {
  const setup = await readBackupSetup(aws);
  requireSetUp(setup);
  // The order keeps a half-done change readable: "on" while the selection
  // exists, whatever the mark says; "off" only once the mark is set.
  if (on) {
    if (!setup.selectionId) await createSelectionPatiently(aws, setup.planId);
    await send(
      aws,
      new UntagResourceCommand({ ResourceArn: setup.planArn, TagKeyList: [OFF_TAG] }),
    );
  } else {
    await send(
      aws,
      new TagResourceCommand({ ResourceArn: setup.planArn, Tags: { [OFF_TAG]: "off" } }),
    );
    if (setup.selectionId) {
      await send(
        aws,
        new DeleteBackupSelectionCommand({
          BackupPlanId: setup.planId,
          SelectionId: setup.selectionId,
        }),
      );
    }
  }
  return readBackupSetup(aws);
}

// ── The state: jobs, kept backups and the warning ───────────────────────────

/** A backup job of the cloud database. */
export interface BackupJobView {
  id: string;
  state: string;
  createdAt: Date;
  finishedAt: Date | null;
  /** AWS's reason for a failed job. */
  reason: string | null;
  /** Whether the schedule started the job. */
  scheduled: boolean;
}

export type BackupKind =
  | { kind: "scheduled" }
  | { kind: "on-demand" }
  | { kind: "before-upgrade"; upgradeId: string };

/** A backup the vault keeps. */
export interface KeptBackup {
  /** The recovery point's ARN, which the restore steps name. */
  id: string;
  /** The cluster the backup holds. The vault outlives a cluster that is gone. */
  clusterId: string | null;
  takenAt: Date;
  expiresAt: Date | null;
  kind: BackupKind;
}

export type BackupWarning =
  | { kind: "failed"; at: Date; reason: string }
  | { kind: "stale"; since: Date | null };

export interface BackupState {
  setup: BackupSetup;
  running: BackupJobView | null;
  /** The newest job that ended, of any kind. */
  lastJob: BackupJobView | null;
  /** Newest first. */
  kept: KeptBackup[];
  /** The newest successful backup's time. */
  lastSucceededAt: Date | null;
  warning: BackupWarning | null;
}

function jobView(job: BackupJob): BackupJobView {
  return {
    id: job.BackupJobId ?? "",
    state: job.State ?? "",
    createdAt: job.CreationDate ?? new Date(0),
    finishedAt: job.CompletionDate ?? null,
    reason: job.StatusMessage ?? null,
    scheduled: !!job.CreatedBy?.BackupPlanId,
  };
}

/** Every job of the cluster created after `after`, newest first. */
async function listJobs(aws: BackupAws, clusterId: string, after: Date): Promise<BackupJobView[]> {
  const jobs: BackupJobView[] = [];
  let token: string | undefined;
  do {
    const page = await send<{ BackupJobs?: BackupJob[]; NextToken?: string }>(
      aws,
      new ListBackupJobsCommand({
        ByResourceArn: clusterArn(aws.target, clusterId),
        ByCreatedAfter: after,
        ...(token ? { NextToken: token } : {}),
      }),
    );
    jobs.push(...(page.BackupJobs ?? []).map(jobView));
    token = page.NextToken;
  } while (token);
  return jobs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

async function kindOf(aws: BackupAws, point: RecoveryPointByBackupVault): Promise<BackupKind> {
  if (point.CreatedBy?.BackupPlanId) return { kind: "scheduled" };
  const tags = await send<{ Tags?: Record<string, string> }>(
    aws,
    new ListTagsCommand({ ResourceArn: point.RecoveryPointArn }),
  );
  const kind = tags.Tags?.[KIND_TAG];
  if (kind === "before-upgrade") {
    return { kind: "before-upgrade", upgradeId: tags.Tags?.[UPGRADE_TAG] ?? "unknown" };
  }
  if (kind === "scheduled") return { kind: "scheduled" };
  return { kind: "on-demand" };
}

/**
 * The backups the vault keeps, newest first. With `kinds`, each one's kind:
 * a backup the schedule took says so in its listing, and only the others
 * need a tag read (plan D6).
 */
export async function listKeptBackups(
  aws: BackupAws,
  options: { kinds: boolean },
): Promise<KeptBackup[]> {
  const points: RecoveryPointByBackupVault[] = [];
  let token: string | undefined;
  try {
    do {
      const page = await send<{
        RecoveryPoints?: RecoveryPointByBackupVault[];
        NextToken?: string;
      }>(
        aws,
        new ListRecoveryPointsByBackupVaultCommand({
          BackupVaultName: backupNames(aws.target.stackPrefix).vault,
          ...(token ? { NextToken: token } : {}),
        }),
      );
      points.push(...(page.RecoveryPoints ?? []));
      token = page.NextToken;
    } while (token);
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  const kept: KeptBackup[] = [];
  for (const point of points) {
    if (point.Status !== "COMPLETED" || !point.RecoveryPointArn) continue;
    kept.push({
      id: point.RecoveryPointArn,
      clusterId: point.ResourceArn?.split(":cluster/")[1] ?? null,
      takenAt: point.CreationDate ?? new Date(0),
      expiresAt: point.CalculatedLifecycle?.DeleteAt ?? null,
      kind: options.kinds
        ? await kindOf(aws, point)
        : point.CreatedBy?.BackupPlanId
          ? { kind: "scheduled" }
          : { kind: "on-demand" },
    });
  }
  return kept.sort((a, b) => b.takenAt.getTime() - a.takenAt.getTime());
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Everything `starkeep cloud backup` shows (R14, R16). The warning, only
 * while the schedule is on: the newest finished backup, of any kind, failed;
 * or no backup succeeded for twice the interval. A later success clears the
 * first, and a plan younger than twice the interval gets no "no backup"
 * warning. "Off" never warns.
 */
export async function readBackupState(
  aws: BackupAws,
  options: { kinds?: boolean } = {},
): Promise<BackupState> {
  const setup = await readBackupSetup(aws);
  const empty: BackupState = {
    setup,
    running: null,
    lastJob: null,
    kept: [],
    lastSucceededAt: null,
    warning: null,
  };
  if (setup.state === "not-set-up") return empty;
  const now = (aws.now ?? (() => new Date()))();
  const interval =
    setup.frequency === "custom" ? DAY_MS : intervalMsOf(setup.frequency as BackupFrequency);
  const kept = await listKeptBackups(aws, { kinds: options.kinds === true });
  const jobs = aws.target.clusterId
    ? await listJobs(
        aws,
        aws.target.clusterId,
        new Date(now.getTime() - Math.max(2 * interval, 2 * DAY_MS)),
      )
    : [];
  const running = jobs.find((j) => RUNNING_STATES.has(j.state)) ?? null;
  const ended = jobs.filter((j) => !RUNNING_STATES.has(j.state));
  const lastJob = ended[0] ?? null;
  const succeededTimes = [
    ...kept.map((k) => k.takenAt.getTime()),
    ...ended.filter((j) => j.state === "COMPLETED").map((j) => j.createdAt.getTime()),
  ];
  const lastSucceededAt = succeededTimes.length > 0 ? new Date(Math.max(...succeededTimes)) : null;

  // "Off" is the operator's choice and never warns. The newest finished
  // backup, of any kind, decides the failure warning, so a later success
  // clears it (review decision U5).
  let warning: BackupWarning | null = null;
  if (setup.state === "on" && lastJob && FAILED_STATES.has(lastJob.state)) {
    warning = {
      kind: "failed",
      at: lastJob.finishedAt ?? lastJob.createdAt,
      reason: lastJob.reason ?? lastJob.state.toLowerCase(),
    };
  } else if (setup.state === "on") {
    const since = now.getTime() - 2 * interval;
    const planIsOld = !setup.planCreatedAt || setup.planCreatedAt.getTime() < since;
    const stale = !lastSucceededAt || lastSucceededAt.getTime() < since;
    if (planIsOld && stale && !running) warning = { kind: "stale", since: lastSucceededAt };
  }
  return { setup, running, lastJob, kept, lastSucceededAt, warning };
}

// ── A backup on demand ──────────────────────────────────────────────────────

/** What a backup on demand is for (plan D5). */
export type BackUpInput = { kind: "on-demand" } | { kind: "before-upgrade"; upgradeId: string };

export interface BackUpResult {
  /** The recovery point's ARN. */
  backupId: string;
  /** ISO time the backup finished. */
  finishedAt: string;
  /** ISO time the backup expires. */
  expiresAt: string;
}

/**
 * Back up the cloud database now and wait for the backup to finish (R8 to
 * R11). The backup keeps the saved time kept, whether the schedule is on or
 * off (R7). A running backup of the same cluster makes AWS queue this one
 * (probe 10), so the call only says why it takes longer (R9). The call keeps
 * no state here: a closed terminal leaves the job running in AWS. A failed
 * job leaves no backup, so the caller cleans up nothing.
 *
 * Errors: `BACKUPS_NOT_SET_UP` with the command that sets them up, and
 * `BACKUP_FAILED` with AWS's reason.
 */
export async function backUpCloudDatabase(
  aws: BackupAws,
  input: BackUpInput,
  emit: Emit,
): Promise<BackUpResult> {
  const setup = await readBackupSetup(aws);
  requireSetUp(setup);
  const clusterId = aws.target.clusterId;
  if (!clusterId) {
    throw new OperationError(
      "REFUSED",
      "The cloud has no database to back up. Install the cloud data server first.",
    );
  }
  if (input.kind === "before-upgrade" && setup.state === "off") {
    emit({ type: "progress", message: OFF_BEFORE_UPGRADE_LINE });
  }
  const now = (aws.now ?? (() => new Date()))();
  const recent = await listJobs(aws, clusterId, new Date(now.getTime() - 2 * DAY_MS));
  if (recent.some((j) => RUNNING_STATES.has(j.state))) {
    emit({ type: "progress", message: WAITING_LINE });
  }
  const names = backupNames(aws.target.stackPrefix);
  let jobId: string;
  try {
    const started = await send<{ BackupJobId?: string }>(
      aws,
      new StartBackupJobCommand({
        BackupVaultName: names.vault,
        ResourceArn: clusterArn(aws.target, clusterId),
        IamRoleArn: backupRoleArn(aws.target),
        StartWindowMinutes: START_WINDOW_MINUTES,
        CompleteWindowMinutes: COMPLETION_WINDOW_MINUTES,
        Lifecycle: { DeleteAfterDays: setup.keepDays },
        RecoveryPointTags: {
          [KIND_TAG]: input.kind,
          ...(input.kind === "before-upgrade" ? { [UPGRADE_TAG]: input.upgradeId } : {}),
        },
      }),
    );
    if (!started.BackupJobId) throw new Error("AWS Backup started the backup but returned no id.");
    jobId = started.BackupJobId;
  } catch (err) {
    if (err instanceof OperationError) throw err;
    throw new OperationError(
      "BACKUP_FAILED",
      failedLine(err instanceof Error ? err.message : String(err)),
      { cause: err },
    );
  }
  emit({ type: "progress", message: BACKING_UP_LINE });

  const sleep = aws.sleep ?? realSleep;
  let lastPercent: string | undefined;
  for (;;) {
    const job = await send<{
      State?: string;
      PercentDone?: string;
      StatusMessage?: string;
      RecoveryPointArn?: string;
      CompletionDate?: Date;
    }>(aws, new DescribeBackupJobCommand({ BackupJobId: jobId }));
    const state = job.State ?? "";
    if (state === "COMPLETED") {
      if (!job.RecoveryPointArn) {
        throw new OperationError("BACKUP_FAILED", failedLine("AWS named no backup for the job"));
      }
      const point = await send<{
        CompletionDate?: Date;
        CreationDate?: Date;
        CalculatedLifecycle?: { DeleteAt?: Date };
      }>(
        aws,
        new DescribeRecoveryPointCommand({
          BackupVaultName: names.vault,
          RecoveryPointArn: job.RecoveryPointArn,
        }),
      );
      const finishedAt = point.CompletionDate ?? job.CompletionDate ?? now;
      const expiresAt =
        point.CalculatedLifecycle?.DeleteAt ??
        new Date(finishedAt.getTime() + setup.keepDays * DAY_MS);
      return {
        backupId: job.RecoveryPointArn,
        finishedAt: finishedAt.toISOString(),
        expiresAt: expiresAt.toISOString(),
      };
    }
    if (FAILED_STATES.has(state)) {
      throw new OperationError(
        "BACKUP_FAILED",
        failedLine(job.StatusMessage ?? `the backup ended ${state.toLowerCase()}`),
      );
    }
    if (state === "RUNNING" && job.PercentDone && job.PercentDone !== lastPercent) {
      lastPercent = job.PercentDone;
      emit({ type: "progress", message: `  ${Number(job.PercentDone).toFixed(0)}% done` });
    }
    await sleep(POLL_MS);
  }
}
