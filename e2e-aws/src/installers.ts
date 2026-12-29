/**
 * Drives the real admin-installer CLIs as child processes — the same
 * commands an operator runs. The runner signs the admin in through Cognito
 * itself and hands the resulting temporary AWS credentials to the CLIs via
 * `--non-interactive`, which is how admin-web passes them too. A person's
 * sign-in happens on the managed login page; the runner uses the admin
 * password flow instead (`password-sign-in.ts`), then the same identity-pool
 * exchange.
 *
 * STARKEEP_DIR is always the run-state dir — the single root for this "machine":
 * the CLIs read and rewrite `$STARKEEP_DIR/config.json` and read the local
 * registry `$STARKEEP_DIR/data.db`, and must never touch ~/.starkeep. The booted
 * LDS shares the same dir (see journey.test.ts), so config.json and data.db
 * co-locate exactly as they do under ~/.starkeep in production.
 */

import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getIdentityPoolCredentials,
  regionFromUserPoolId,
  type IdentityPoolCredentials,
} from "@starkeep/admin-installer";
import { passwordSignIn } from "./password-sign-in.js";
import {
  readConfig,
  type AdminCredentials,
  type RunPaths,
  type TestStackConfig,
} from "./run-state.js";
import { HMAC_CACHE_TTL_MS, REGION, STACK_PREFIX } from "./env.js";
import { CliFailure, runCliProcess, type CliProcessOptions } from "./cli-process.js";

export { CliFailure, CliTimeout, stopLiveCliProcesses } from "./cli-process.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const INSTALLER_FOLDER = "packages/admin-installer";
const INSTALLER_DIR = resolve(REPO_ROOT, INSTALLER_FOLDER);

export interface AdminSession {
  accessToken: string;
  idToken: string;
  // The refresh token from the same Cognito sign-in. The install CLIs only
  // need the idToken-derived AWS creds; kept for callers that refresh.
  refreshToken: string;
  awsCredentials: IdentityPoolCredentials;
  region: string;
}

/** Admin sign-in on the admin client → Identity Pool: the §11 admin-auth leg. */
export async function signInAdmin(
  config: TestStackConfig,
  admin: AdminCredentials,
): Promise<AdminSession> {
  const { accessToken, idToken, refreshToken } = await passwordSignIn(
    config,
    config.userPoolClientId,
    admin,
  );
  const awsCredentials = await getIdentityPoolCredentials(config, idToken);
  return {
    accessToken,
    idToken,
    refreshToken,
    awsCredentials,
    region: regionFromUserPoolId(config.userPoolId),
  };
}

/** The installer CLIs that refuse a deploy that drops commits the cloud runs. */
const GUARDED = new Set(["cli-install-cloud-data-server", "cli-install-app"]);

/**
 * `--allow-backward` for a guarded installer. The backward-deploy guard keeps
 * a live deployment from losing commits. The test stack under
 * STARKEEP_AWS_STACK_PREFIX is throwaway by contract, and a branch that ran
 * here and then landed by rebase leaves it on commits `main` holds only in
 * reworked form, which would block every later run.
 */
export function guardArgs(script: string): string[] {
  return GUARDED.has(script) ? ["--allow-backward"] : [];
}

export type InstallerScript =
  | "cli-install-cloud-data-server"
  | "cli-install-drive"
  | "cli-install-app"
  | "cli-uninstall-app"
  | "cli-uninstall-cloud-data-server"
  | "cli-delete-app-data"
  | "cli-set-app-address";

const MINUTE = 60_000;

/**
 * How long each installer CLI may run. The journey's steps allow 30 minutes,
 * so a hung call fails with its own output well before its step does. The
 * cloud data server's first install creates the DSQL cluster and takes the
 * longest. A caller whose steps allow more, such as the custom-domain suite,
 * passes its own limit.
 */
export const INSTALLER_TIMEOUT_MS: Readonly<Record<InstallerScript, number>> = {
  "cli-install-cloud-data-server": 25 * MINUTE,
  "cli-install-app": 20 * MINUTE,
  "cli-uninstall-app": 20 * MINUTE,
  "cli-uninstall-cloud-data-server": 50 * MINUTE,
  "cli-set-app-address": 20 * MINUTE,
  "cli-install-drive": 15 * MINUTE,
  "cli-delete-app-data": 10 * MINUTE,
};

/**
 * How long a teardown script may run. A healthy teardown can take most of an
 * hour: `teardown-cloud-data-server.sh` waits up to 25 minutes for one
 * CloudFront distribution to settle and retries its delete for 3 more, and
 * `teardown-bootstrap.sh` also deletes the cloud apps, a DSQL cluster and a
 * CloudFormation stack. A teardown stopped midway leaves a half-deleted stack,
 * so the limit only catches a teardown that hangs.
 */
export const TEARDOWN_TIMEOUT_MS = 75 * MINUTE;

/**
 * The timeout of a hook or step that runs a teardown: the teardown's limit,
 * the stop's grace period, and the local data server's stop before it.
 */
export const TEARDOWN_HOOK_TIMEOUT_MS = 90 * MINUTE;

/**
 * The operator's update of the platform and the bootstrap stack, through
 * `update-platform.ts`. `options` watch the call or stop it.
 */
export function updatePlatform(
  paths: RunPaths,
  config: TestStackConfig,
  options: Pick<CliProcessOptions, "onOutput" | "stopAtLine"> = {},
): Promise<string> {
  return runCliProcess("pnpm", ["tsx", "src/update-platform.ts"], {
    label: "starkeep update --platform --bootstrap",
    timeoutMs: 70 * 60_000,
    stoppedNote: pulumiLockNote(config.pulumiStateBucket),
    cwd: join(REPO_ROOT, "e2e-aws"),
    env: { ...process.env, STARKEEP_DIR: paths.dataDir },
    ...options,
  });
}

/**
 * What a stopped installer call leaves behind. Each installer runs Pulumi
 * through its Automation API, and a stop ends the update before Pulumi
 * releases the stack's lock: a local probe with a file backend on 2026-12-08
 * found the lock left after a SIGTERM to the call's group. The next install
 * then fails with "the stack is currently locked". The teardown scripts
 * delete every lock under `.pulumi/locks/` the same way.
 */
export function pulumiLockNote(stateBucket: string | undefined, region: string = REGION): string {
  const clear = stateBucket
    ? `aws s3 rm --recursive s3://${stateBucket}/.pulumi/locks/ --region ${region}`
    : "delete the objects under .pulumi/locks/ in the prefix's Pulumi state bucket";
  return (
    "A Pulumi update stopped midway leaves its stack locked, so the next install fails with " +
    `"the stack is currently locked". Once no run uses the prefix, clear the lock: ${clear}. ` +
    "A teardown clears it too."
  );
}

/**
 * Run one installer CLI and resolve with everything it printed, which also
 * streams to this process as it arrives. A non-zero exit rejects with a
 * {@link CliFailure} carrying the same output, so a step can assert on the
 * message a refusal printed. A call past its limit rejects with a
 * `CliTimeout`, after the harness stopped the call's whole process group.
 */
export async function runInstallCli(
  script: InstallerScript,
  args: string[],
  paths: RunPaths,
  session: AdminSession,
  options: {
    readonly timeoutMs?: number;
    /** The checkout whose installer runs. Defaults to this one. */
    readonly checkout?: string;
    /**
     * Pass `--allow-backward` to a guarded installer (`guardArgs`). Defaults to
     * true. The release 1 preparation passes false, so release 1's own guard
     * refuses to deploy over a cloud that runs later commits.
     */
    readonly allowBackward?: boolean;
  } = {},
): Promise<string> {
  const pnpmArgs = [
    "tsx",
    `scripts/${script}.ts`,
    ...args,
    ...(options.allowBackward === false ? [] : guardArgs(script)),
    "--non-interactive",
  ];
  const label = `${script} ${args.join(" ")}`.trim();
  console.log(`\n[e2e-aws] pnpm ${pnpmArgs.join(" ")}`);

  return runCliProcess("pnpm", pnpmArgs, {
    label,
    timeoutMs: options.timeoutMs ?? INSTALLER_TIMEOUT_MS[script],
    stoppedNote: pulumiLockNote(readConfig(paths)?.pulumiStateBucket),
    cwd: options.checkout ? join(options.checkout, INSTALLER_FOLDER) : INSTALLER_DIR,
    env: installerEnv(paths, session),
  });
}

/**
 * The environment of an installer's process: the run-state folder as
 * STARKEEP_DIR, the test admin's credentials, and the test stack's settings.
 */
function installerEnv(paths: RunPaths, session: AdminSession): NodeJS.ProcessEnv {
  return {
    ...process.env,
    STARKEEP_DIR: paths.dataDir,
    AWS_ACCESS_KEY_ID: session.awsCredentials.accessKeyId,
    AWS_SECRET_ACCESS_KEY: session.awsCredentials.secretAccessKey,
    AWS_SESSION_TOKEN: session.awsCredentials.sessionToken,
    AWS_REGION: session.region,
    // Note: ephemerality is signalled by the explicit `--ephemeral` CLI
    // flag on the cloud-data-server install (see journey.test.ts), NOT an
    // env var — an env var would leak through admin-web's inherited
    // process.env on real installs. Don't reintroduce one here.
    //
    // Baked into the broker Lambda by the cloud-data-server install (the
    // pulumi program forwards it); shortens the HMAC secret cache so signed
    // calls right after an install/uninstall aren't served a stale secret.
    HMAC_CACHE_TTL_MS,
    // Six-minute notice tickets (STA-353): the computer renews every three
    // to five minutes, so the notice steps watch a renewal within the run.
    // The program forwards it only when the installer's process sets it.
    STARKEEP_PUSH_TICKET_SECONDS: "360",
  };
}

/**
 * Deploy the cloud data server's build for emulators to the test stack
 * (`emulator-cloud/install.ts`), as the test admin, in a child process of its
 * own. Only `app-cloud-run.ts install --emulators` calls it, after the stack
 * passed every check of a disposable test stack.
 */
export function runEmulatorInstall(paths: RunPaths, session: AdminSession): Promise<string> {
  console.log("\n[e2e-aws] pnpm tsx src/emulator-cloud/install.ts");
  return runCliProcess("pnpm", ["tsx", "src/emulator-cloud/install.ts"], {
    label: "install-cloud-data-server for emulators",
    timeoutMs: INSTALLER_TIMEOUT_MS["cli-install-cloud-data-server"],
    stoppedNote: pulumiLockNote(readConfig(paths)?.pulumiStateBucket),
    cwd: join(REPO_ROOT, "e2e-aws"),
    env: installerEnv(paths, session),
  });
}

/**
 * Run one of the repository's teardown scripts against the test stack, as the
 * operator would, with this run's state dir as STARKEEP_DIR. The script prints
 * the resolved resource list before it deletes anything, so the log records it.
 */
export async function runTeardownScript(
  script: "teardown-cloud-apps.sh" | "teardown-cloud-data-server.sh" | "teardown-bootstrap.sh",
  paths: RunPaths,
  options: { readonly timeoutMs?: number } = {},
): Promise<void> {
  // A test deployment leaves no backup behind (STA-309, CLOUD-SETUP-248);
  // the bootstrap teardown deletes them only on request.
  const deleteBackups = script === "teardown-bootstrap.sh" ? ["--delete-backups"] : [];
  try {
    await runCliProcess(
      "bash",
      [
        join(REPO_ROOT, "scripts", script),
        "--yes",
        ...deleteBackups,
        "--prefix",
        STACK_PREFIX,
        "--region",
        REGION,
      ],
      {
        label: script,
        timeoutMs: options.timeoutMs ?? TEARDOWN_TIMEOUT_MS,
        env: { ...process.env, STARKEEP_DIR: paths.dataDir, AWS_REGION: REGION },
      },
    );
  } catch (err) {
    if (!(err instanceof CliFailure)) throw err;
    // The stack is left partly torn down. Name the command that finishes it
    // safely, with this run's STARKEEP_DIR, so nobody has to rebuild it.
    throw new Error(
      `${err.message}\n` +
        "To finish by hand, preview the teardown, then run it without --dry-run: " +
        `STARKEEP_DIR=${paths.dataDir} scripts/${script} --dry-run ${deleteBackups.join(" ")} --prefix ${STACK_PREFIX} --region ${REGION}`.replace(
          "  ",
          " ",
        ),
      { cause: err },
    );
  }
}

/**
 * "Sign in to sync": the person signs in on the device client, and the local
 * data server takes the session, binds its library to the token's user and
 * starts sync. admin-web hands the server a code from the managed login page;
 * the runner signs in with the password flow and hands it the refresh token,
 * which the server proves by refreshing it at the pool. Resolves with the
 * daemon's sign-in state.
 */
export async function signInThisMachine(
  ldsUrl: string,
  config: TestStackConfig,
  admin: AdminCredentials,
): Promise<{ state: string; userId?: string | null }> {
  const { refreshToken } = await passwordSignIn(config, config.deviceUserPoolClientId, admin);
  const res = await fetch(`${ldsUrl}/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refreshToken }),
  });
  if (!res.ok) throw new Error(`sign-in failed: ${res.status} ${await res.text()}`);
  const status = await fetch(`${ldsUrl}/auth/status`);
  return (await status.json()) as { state: string; userId?: string | null };
}
