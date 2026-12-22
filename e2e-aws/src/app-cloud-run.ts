/**
 * A cloud run for an app's own browser suite, apart from the journey.
 *
 * The journey proves the platform. An app's own suite proves the app: it
 * walks the app's page in the cloud, the way its local suite walks it on a
 * computer. This module gives that suite a cloud to walk:
 *
 * - `prepare` brings the test stack up to date, installs the cloud data
 *   server, Drive and the app, and creates a user for this run alone. It signs that
 *   user in to the app in a real browser, creates a `read` and a `readwrite`
 *   delegation token for the app's MCP route, and writes what the suite needs
 *   to a JSON file ({@link AppCloudRun}).
 * - `install` does the first half of `prepare` alone, for checks by hand: it
 *   brings the stack up to date and installs the cloud data server, Drive and
 *   the app, and prints the app's address and the file that holds the test
 *   admin's sign-in. It creates no user, opens no browser, holds the prefix's
 *   run lock only while it works, and never tears down.
 * - `install --emulators` is the preparation of a test cloud for Android
 *   emulators: `install` with the cloud data server's build for emulators
 *   (`emulator-cloud/`) in place of the ordinary one. Before its first change
 *   it also refuses a stack whose database has deletion protection, which
 *   every live cloud has. The next ordinary update of the stack ends the
 *   acceptance of emulators.
 * - `finish` takes the run's outcome. A passing run deletes the run's user
 *   and tears the stack down as `STARKEEP_AWS_TEARDOWN` says. A failing run
 *   leaves everything up for debugging, as the journey does.
 *
 * A Playwright suite cannot import this package: Playwright refuses to load
 * twice in one process, and the suite's runner has already loaded the app's
 * own copy. So the suite runs this file as a child process, through core's
 * `tsx`, and reads the JSON file:
 *
 * ```bash
 * pnpm --dir <core>/e2e-aws exec tsx src/app-cloud-run.ts prepare \
 *   --app-dir <app> --out <file> --signed-in-control "Sign out" --holder-pid <suite pid>
 * pnpm --dir <core>/e2e-aws exec tsx src/app-cloud-run.ts finish --out <file> --passed --holder-pid <suite pid>
 * pnpm --dir <core>/e2e-aws exec tsx src/app-cloud-run.ts install --app-dir <app> [--emulators]
 * ```
 *
 * The run's user is new each time, so a stack kept up between runs shows the
 * suite an empty library. Every user's records, labels, metadata and app rows
 * are their own (`docs/data-roles-and-permissions.md`, "Both classes belong to
 * one user"), so nothing an earlier run left behind can change a count.
 *
 * Like the journey, the run is inert unless `STARKEEP_AWS_TESTS=1`: `prepare`
 * then writes `{ "enabled": false }` and makes no AWS call.
 *
 * Each command refuses a stack that is not a disposable test stack
 * (`disposable-stack.ts`) before its first AWS call and before it touches the
 * prefix's run state, and exits with status 1.
 *
 * The run holds the prefix's run lock from `prepare` to `finish`, as the
 * journey holds it for its whole run, so no journey or other app cloud run
 * redeploys or tears down the stack under the browser suite. The lock names
 * the suite's own process, which `prepare --holder-pid` gives, because each
 * command runs in a short-lived child. `prepare` keeps the lock for that
 * process when it succeeds and gives it back when it fails. Only a `prepare`
 * that holds the lock replaces the run file, so a refused `prepare` leaves
 * another suite's run file as it found it. `finish` works
 * under that lock, and gives it back, only when its own `--holder-pid` names
 * the holder the run file records; any other finish, such as one by hand,
 * holds the lock under its own process while it works. A suite that crashes
 * between the two leaves a lock whose process has ended, which the next run
 * takes over. Without `--holder-pid`, each command holds the lock only while
 * it works.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  AdminAddUserToGroupCommand,
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
} from "@aws-sdk/client-cognito-identity-provider";
import { regionFromUserPoolId } from "@starkeep/admin-installer";
import { signInTestAdmin } from "./admin-user.js";
import { ensureBootstrapStack, stackConfigFrom } from "./bootstrap-stack.js";
import { chromium, signInWithBrowser, watchPageProblems } from "./browser.js";
import { createDelegationToken } from "./delegation-steps.js";
import { refusalMessage, refuseUnlessDisposable, whyNotDisposable } from "./disposable-stack.js";
import { emulatorsFile, readEmulatorCloudRecord } from "./emulator-cloud/index.js";
import { AWS_TESTS_ENABLED, REGION, STACK_PREFIX, TEARDOWN } from "./env.js";
import { runEmulatorInstall, runInstallCli, runTeardownScript } from "./installers.js";
import { liveDeployments } from "./region.js";
import {
  acquireRunLock,
  legacyRunStateNotice,
  readConfig,
  releaseRunLock,
  runPaths,
  writeConfig,
  type RunPaths,
  type TestStackConfig,
} from "./run-state.js";
import { stackDatabase } from "./stack-database.js";

/**
 * Run `work` while process `pid` holds the prefix. `checkout` names the run in
 * the lock, so a refused run can say which checkout holds the prefix.
 * `refused`, when given, ends the error of a run that could not take the lock.
 * The lock goes back when `work` fails, and when it succeeds unless `keep`.
 */
async function holdingPrefix<T>(
  paths: RunPaths,
  hold: { readonly checkout: string; readonly pid: number; readonly keep?: boolean },
  work: () => Promise<T>,
  refused?: string,
): Promise<T> {
  let takeover: string | undefined;
  try {
    takeover = acquireRunLock(paths, hold.checkout, { pid: hold.pid });
  } catch (err) {
    if (refused === undefined || !(err instanceof Error)) throw err;
    throw new Error(`${err.message} ${refused}`, { cause: err });
  }
  if (takeover) console.log(takeover);
  let done = false;
  try {
    const result = await work();
    done = true;
    return result;
  } finally {
    if (!done || !hold.keep) releaseRunLock(paths, { pid: hold.pid });
  }
}

/** What `prepare` writes for the suite, and `finish` reads back. */
export type AppCloudRun =
  | { readonly enabled: false }
  | {
      readonly enabled: true;
      readonly appId: string;
      /** The app's root on the CloudFront distribution, ending in a slash. */
      readonly appUrl: string;
      /** The deployment's execute-api URL, where the consent pages answer. */
      readonly gatewayUrl: string;
      /** Playwright storage state holding the run user's session cookies. */
      readonly storageState: string;
      /** The run's own user. `finish` deletes it after a passing run. */
      readonly user: { readonly email: string; readonly password: string };
      /** Delegation tokens for the app's delegated routes, one per mode. */
      readonly delegationTokens: { readonly read: string; readonly readwrite: string };
      /** The run-state base directory a caller passed, so `finish` tears down the same stack. */
      readonly runStateDir?: string;
      readonly userPoolId: string;
      /** The process that holds the prefix's run lock until `finish`, when `prepare` got one. */
      readonly holderPid?: number;
    };

export interface PrepareAppCloudRunOptions {
  /** The app's source directory, which holds its `starkeep.manifest.json`. */
  readonly appDir: string;
  /** Where to write the {@link AppCloudRun}. The storage state goes beside it. */
  readonly out: string;
  /**
   * Accessible name of a control the app shows only to a signed-in user, as
   * for {@link signInWithBrowser}.
   */
  readonly signedInControl: string;
  /**
   * The run-state base directory, as for `runPaths`. Defaults to the
   * prefix's folder outside every checkout, which the journey and the
   * custom-domain suite use too, so a stack one of them kept up serves this
   * run.
   */
  readonly runStateDir?: string;
  /**
   * The suite's own process, such as the Playwright runner that runs both
   * commands. The prefix's run lock names it from `prepare` to `finish`.
   * Without it, `prepare` holds the lock only while it works.
   */
  readonly holderPid?: number;
}

/** Bring up the stack, install the app, and sign a fresh user in to it. */
export async function prepareAppCloudRun(options: PrepareAppCloudRunOptions): Promise<AppCloudRun> {
  const out = resolve(options.out);
  if (!AWS_TESTS_ENABLED) {
    const off: AppCloudRun = { enabled: false };
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(off));
    console.log("[app-cloud-run] STARKEEP_AWS_TESTS is not 1; the cloud run is skipped.");
    return off;
  }
  refuseUnlessDisposable(STACK_PREFIX);

  const appDir = resolve(options.appDir);
  const appId = manifestId(appDir);
  const runStateDir = options.runStateDir === undefined ? undefined : resolve(options.runStateDir);
  const paths = runPaths(STACK_PREFIX, runStateDir);
  if (runStateDir === undefined) {
    const notice = legacyRunStateNotice(STACK_PREFIX);
    if (notice) console.log(notice);
  }
  const holderPid = options.holderPid;
  return holdingPrefix(
    paths,
    { checkout: appDir, pid: holderPid ?? process.pid, keep: holderPid !== undefined },
    () => prepareHoldingPrefix(options, { out, appDir, appId, runStateDir, paths }),
  );
}

async function prepareHoldingPrefix(
  options: PrepareAppCloudRunOptions,
  run: {
    readonly out: string;
    readonly appDir: string;
    readonly appId: string;
    readonly runStateDir: string | undefined;
    readonly paths: RunPaths;
  },
): Promise<AppCloudRun> {
  const { out, appDir, appId, runStateDir, paths } = run;
  // The run file sits at a fixed path, so another suite's run may own it.
  // Only a prepare that holds the prefix replaces it; a refused one leaves it.
  mkdirSync(dirname(out), { recursive: true });
  rmSync(out, { force: true });
  const config = await installOnStack(paths, appDir, appId);
  if (!config.apiGatewayUrl) {
    throw new Error(`${paths.configPath} has no apiGatewayUrl after the install`);
  }

  const user = await createRunUser(config.userPoolId, appId);
  const appUrl = appAddress(config, appId);
  const gatewayUrl = config.apiGatewayUrl.replace(/\/+$/, "");
  const storageState = join(dirname(out), "storage-state.json");

  const browser = await chromium.launch();
  try {
    const context = await browser.newContext();
    const page = await context.newPage();
    const problems = watchPageProblems(page);
    await signInWithBrowser({
      page,
      appUrl,
      email: user.email,
      password: user.password,
      signedInControl: options.signedInControl,
      problemReport: problems,
    });
    await context.storageState({ path: storageState });
    // Each consent rides the managed login session the sign-in left.
    const token = (mode: "read" | "readwrite") =>
      createDelegationToken(page, {
        gatewayUrl,
        appId,
        client: `${appId}-suite-${mode}`,
        mode,
        ...user,
      });
    const delegationTokens = { read: await token("read"), readwrite: await token("readwrite") };

    const run: AppCloudRun = {
      enabled: true,
      appId,
      appUrl,
      gatewayUrl,
      storageState,
      user,
      delegationTokens,
      ...(runStateDir === undefined ? {} : { runStateDir }),
      userPoolId: config.userPoolId,
      ...(options.holderPid === undefined ? {} : { holderPid: options.holderPid }),
    };
    // The file holds a password and session cookies for the disposable test
    // stack only, as `admin.json` does.
    writeFileSync(out, JSON.stringify(run, null, 2), { mode: 0o600 });
    console.log(`[app-cloud-run] ${appId} is ready at ${appUrl} for ${user.email}`);
    return run;
  } finally {
    await browser.close();
  }
}

/**
 * Bring the test stack up to date, sign the test admin in, and install the
 * cloud data server, Drive and the app, under the prefix's run lock. Both
 * `prepare` and `install` start here. Returns the configuration the installs
 * left.
 */
async function installOnStack(
  paths: RunPaths,
  appDir: string,
  appId: string,
  options: { readonly emulators?: boolean } = {},
): Promise<TestStackConfig> {
  const { outputs, created } = await ensureBootstrapStack({
    stackPrefix: STACK_PREFIX,
    region: REGION,
  });
  console.log(`[app-cloud-run] bootstrap stack ${created ? "created" : "verified"}`);
  writeConfig(paths, stackConfigFrom(readConfig(paths), STACK_PREFIX, outputs, appDir));
  const { session } = await signInTestAdmin(paths, readConfig(paths)!);

  // --ephemeral, as in the journey: the test stack is torn down, so the
  // install skips the production data-protection settings.
  if (options.emulators) {
    // The build for emulators, with --ephemeral's disposable infrastructure.
    await runEmulatorInstall(paths, session);
  } else {
    await runInstallCli("cli-install-cloud-data-server", ["--ephemeral"], paths, session);
  }
  // Drive next, as admin-web's setup wizard installs it. The cloud data server
  // reaches the platform's own tables (delegations, public shares, the app
  // registry) as Drive, so the consent pages answer 503 without it.
  await runInstallCli("cli-install-drive", [], paths, session);
  await runInstallCli("cli-install-app", [appId], paths, session);
  const config = readConfig(paths)!;
  if (!config.publicBaseUrl) {
    throw new Error(`${paths.configPath} has no publicBaseUrl after the install`);
  }
  return config;
}

/** The app's root on the CloudFront distribution, ending in a slash. */
function appAddress(config: TestStackConfig, appId: string): string {
  return `${config.publicBaseUrl!.replace(/\/+$/, "")}/apps/${appId}/`;
}

export interface InstallAppOnStackOptions {
  /** The app's source directory, which holds its `starkeep.manifest.json`. */
  readonly appDir: string;
  /** The run-state base directory, as for `runPaths`. */
  readonly runStateDir?: string;
  /** Prepare the test cloud for Android emulators (`emulator-cloud/`). */
  readonly emulators?: boolean;
}

/** What `install` left on the stack, for a check by hand. */
export interface InstalledApp {
  readonly appId: string;
  /** The app's root on the CloudFront distribution, ending in a slash. */
  readonly appUrl: string;
  /** The file that holds the test admin's sign-in, a member of `starkeep-users` too. */
  readonly adminPath: string;
  /** With `emulators`: the cloud's address, where an emulator signs in. */
  readonly emulatorCloudUrl?: string;
}

/**
 * Install the app on the test stack for checks by hand, without a test run.
 * The command creates no user, opens no browser and never tears down. It holds
 * the prefix's run lock only while it works, so a journey or another cloud run
 * can take the prefix once it ends. Without `STARKEEP_AWS_TESTS=1` it makes no
 * AWS call and answers undefined.
 */
export async function installAppOnStack(
  options: InstallAppOnStackOptions,
): Promise<InstalledApp | undefined> {
  if (!AWS_TESTS_ENABLED) {
    console.log("[app-cloud-run] STARKEEP_AWS_TESTS is not 1; the cloud run is skipped.");
    return undefined;
  }
  refuseUnlessDisposable(STACK_PREFIX);
  if (options.emulators) {
    // A live cloud with an `sktest` prefix that no configuration here names
    // passes the check above; its database's deletion protection refuses it.
    const reason = whyNotDisposable(
      STACK_PREFIX,
      liveDeployments(),
      await stackDatabase(STACK_PREFIX, REGION),
    );
    if (reason) throw new Error(refusalMessage(reason));
  }

  const appDir = resolve(options.appDir);
  const appId = manifestId(appDir);
  const runStateDir = options.runStateDir === undefined ? undefined : resolve(options.runStateDir);
  const paths = runPaths(STACK_PREFIX, runStateDir);
  if (runStateDir === undefined) {
    const notice = legacyRunStateNotice(STACK_PREFIX);
    if (notice) console.log(notice);
  }
  return holdingPrefix(paths, { checkout: appDir, pid: process.pid }, async () => {
    const config = await installOnStack(paths, appDir, appId, {
      ...(options.emulators ? { emulators: true } : {}),
    });
    const appUrl = appAddress(config, appId);
    console.log(`[app-cloud-run] ${appId} is installed at ${appUrl}`);
    console.log(
      `[app-cloud-run] the test admin's sign-in, which can use apps, is in ${paths.adminPath}`,
    );
    if (!options.emulators) return { appId, appUrl, adminPath: paths.adminPath };
    const emulatorCloudUrl = readEmulatorCloudRecord(paths).publicBaseUrl;
    console.log(
      `[app-cloud-run] ${STACK_PREFIX} accepts Android emulators at ${emulatorCloudUrl} ` +
        `(${emulatorsFile(paths)}). The next ordinary update of the stack, such as a journey ` +
        "or `app-cloud-run.ts install` without --emulators, ends the acceptance.",
    );
    return { appId, appUrl, adminPath: paths.adminPath, emulatorCloudUrl };
  });
}

/**
 * After the suite: on a pass, delete the run's user and tear down as
 * `STARKEEP_AWS_TEARDOWN` says; on a failure, leave everything up.
 */
export async function finishAppCloudRun(options: {
  readonly out: string;
  readonly passed: boolean;
  /**
   * The suite's own process, as `prepare` got it. Only a finish whose holder
   * matches the run file's works under that holder's lock and gives it back.
   */
  readonly holderPid?: number;
}): Promise<void> {
  const out = resolve(options.out);
  if (!existsSync(out)) {
    console.log(
      "[app-cloud-run] prepare wrote no run file, so it failed or never ran; leaving the stack as it is.",
    );
    return;
  }
  const run = JSON.parse(readFileSync(out, "utf-8")) as AppCloudRun;
  if (!run.enabled) return;
  // A failed finish gives a lock back, so it refuses as a passed one does.
  refuseUnlessDisposable(STACK_PREFIX);
  const paths: RunPaths = runPaths(STACK_PREFIX, run.runStateDir);
  // The run file sits at a fixed path, so it may record another suite's
  // holder, or one that has ended. A finish holds under its own process then.
  const holder = run.holderPid === options.holderPid ? run.holderPid : undefined;
  const pid = holder ?? process.pid;

  if (!options.passed) {
    // The suite ends here, so its hold on the prefix ends too.
    if (holder !== undefined) releaseRunLock(paths, { pid: holder });
    if (
      options.holderPid !== undefined &&
      run.holderPid !== undefined &&
      run.holderPid !== options.holderPid
    ) {
      // This suite's prepare was refused or wrote nothing, and the file is another run's.
      console.log(
        `[app-cloud-run] the suite failed; ${out} is another run's (holder pid ${run.holderPid}), ` +
          "so this suite's prepare wrote none. Leaving that run's file, user and stack as they are.",
      );
      return;
    }
    console.log(
      `[app-cloud-run] the suite failed; leaving the stack and ${run.user.email} up for debugging ` +
        `(password in ${out}). To tear down by hand, preview the teardown, then run it without --dry-run: ` +
        `STARKEEP_DIR=${paths.dataDir} scripts/teardown-bootstrap.sh --dry-run --prefix ${STACK_PREFIX} --region ${REGION}`,
    );
    return;
  }

  // A refused finish deletes nothing, and the run file stays for a later finish.
  const refused =
    `Finish deleted nothing: ${run.user.email} and the stack stay up. Once that run ends, ` +
    `run app-cloud-run.ts finish --out ${out} --passed again.`;
  await holdingPrefix(
    paths,
    { checkout: out, pid },
    async () => {
      await deleteRunUser(run.userPoolId, run.user.email);
      rmSync(run.storageState, { force: true });
      if (TEARDOWN === "none") {
        console.log("[app-cloud-run] STARKEEP_AWS_TEARDOWN=none; leaving the stack up");
        return;
      }
      await runTeardownScript(
        TEARDOWN === "apps" ? "teardown-cloud-data-server.sh" : "teardown-bootstrap.sh",
        paths,
      );
    },
    refused,
  );
}

function manifestId(appDir: string): string {
  const manifestPath = join(appDir, "starkeep.manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(
      `${appDir} holds no starkeep.manifest.json. Pass the app's own source directory.`,
    );
  }
  const id = (JSON.parse(readFileSync(manifestPath, "utf-8")) as { id?: unknown }).id;
  if (typeof id !== "string" || !id) throw new Error(`${manifestPath} declares no id`);
  return id;
}

/**
 * A member of `starkeep-users` for this run alone. Created with the
 * operator's ambient credentials, as the journey creates its members.
 */
export async function createRunUser(
  userPoolId: string,
  appId: string,
): Promise<{ email: string; password: string }> {
  const cognito = new CognitoIdentityProviderClient({ region: regionFromUserPoolId(userPoolId) });
  const email = `tier3-${appId}-${randomBytes(4).toString("hex")}@starkeep.test`;
  const password = `Tier3-${randomBytes(12).toString("base64url")}!a1`;
  await cognito.send(
    new AdminCreateUserCommand({
      UserPoolId: userPoolId,
      Username: email,
      MessageAction: "SUPPRESS",
      UserAttributes: [
        { Name: "email", Value: email },
        { Name: "email_verified", Value: "true" },
      ],
    }),
  );
  await cognito.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: userPoolId,
      Username: email,
      Password: password,
      Permanent: true,
    }),
  );
  await cognito.send(
    new AdminAddUserToGroupCommand({
      UserPoolId: userPoolId,
      Username: email,
      GroupName: "starkeep-users",
    }),
  );
  return { email, password };
}

export async function deleteRunUser(userPoolId: string, email: string): Promise<void> {
  const cognito = new CognitoIdentityProviderClient({ region: regionFromUserPoolId(userPoolId) });
  try {
    await cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: email }));
  } catch (err) {
    if ((err as { name?: string }).name !== "UserNotFoundException") throw err;
  }
}

function holderPid(value: string): number {
  const pid = Number(value);
  if (!Number.isInteger(pid) || pid <= 0)
    throw new Error(`--holder-pid needs a process id, not ${value}`);
  return pid;
}

async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      "app-dir": { type: "string" },
      out: { type: "string" },
      "signed-in-control": { type: "string" },
      "run-state-dir": { type: "string" },
      "holder-pid": { type: "string" },
      emulators: { type: "boolean" },
      passed: { type: "boolean" },
      failed: { type: "boolean" },
    },
  });
  if (command === "install") {
    if (!values["app-dir"]) throw new Error("install needs --app-dir");
    const installed = await installAppOnStack({
      appDir: values["app-dir"],
      ...(values.emulators ? { emulators: true } : {}),
      ...(values["run-state-dir"] ? { runStateDir: values["run-state-dir"] } : {}),
    });
    // A skipped install leaves the requested work undone.
    if (!installed) process.exitCode = 1;
    return;
  }
  if (!values.out) throw new Error("--out is required");
  if (command === "prepare") {
    if (!values["app-dir"] || !values["signed-in-control"]) {
      throw new Error("prepare needs --app-dir and --signed-in-control");
    }
    await prepareAppCloudRun({
      appDir: values["app-dir"],
      out: values.out,
      signedInControl: values["signed-in-control"],
      ...(values["run-state-dir"] ? { runStateDir: values["run-state-dir"] } : {}),
      ...(values["holder-pid"] ? { holderPid: holderPid(values["holder-pid"]) } : {}),
    });
    return;
  }
  if (command === "finish") {
    if (values.passed === values.failed) throw new Error("finish needs --passed or --failed");
    await finishAppCloudRun({
      out: values.out,
      passed: values.passed === true,
      ...(values["holder-pid"] ? { holderPid: holderPid(values["holder-pid"]) } : {}),
    });
    return;
  }
  throw new Error(`Unknown command ${command ?? "(none)"}. Use prepare, install or finish.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err: unknown) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  });
}
