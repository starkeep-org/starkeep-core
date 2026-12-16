/**
 * Put a disposable test stack on release 1's layout for the upgrade suite
 * (`common-data-upgrade.test.ts`), without release 1's whole journey:
 *
 * ```bash
 * STARKEEP_AWS_TESTS=1 STARKEEP_AWS_RELEASE_1_DIR=<release 1 checkout> \
 *   pnpm --filter @starkeep/e2e-aws release-1-stack
 * ```
 *
 * Release 1's own code brings up the bootstrap stack and installs the cloud
 * data server and Drive. The test admin's sign-in code is release 1's too
 * (`admin-user.ts` has not changed since). The command then runs the upgrade
 * suite's first-step checks (`release-1-layout.ts`) and says whether the stack
 * is ready. It refuses a stack that is not disposable, holds the prefix's run
 * lock while it works, and never tears down, so it reruns safely.
 *
 * A bootstrap stack that reports a version ends the command before any
 * install, because only a release after release 1 writes one. On a stack whose
 * saved configuration names a cloud, the checks run first, and a cloud on a
 * later layout ends the command before any install too. The installs run
 * without `--allow-backward`, so release 1's own backward-deploy guard also
 * refuses a later cloud data server under release 1's bootstrap stack.
 */
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { signInTestAdmin } from "./admin-user.js";
import {
  readBootstrapVersion,
  stackConfigFrom,
  type EnsureBootstrapStackResult,
} from "./bootstrap-stack.js";
import { refuseUnlessDisposable } from "./disposable-stack.js";
import { AWS_TESTS_ENABLED, REGION, RELEASE_1_DIR, STACK_PREFIX } from "./env.js";
import { runInstallCli } from "./installers.js";
import { probeApp } from "./probe-app.js";
import {
  awsRelease1LayoutReads,
  release1Checkout,
  release1LayoutProblems,
  type Release1LayoutReads,
} from "./release-1-layout.js";
import {
  acquireRunLock,
  readConfig,
  releaseRunLock,
  runPaths,
  writeConfig,
  type RunPaths,
} from "./run-state.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** Release 1's own `ensureBootstrapStack`, from its checkout. */
type EnsureBootstrapStack = (options: {
  stackPrefix: string;
  region: string;
}) => Promise<EnsureBootstrapStackResult>;

/** The calls that reach AWS or another checkout, so a unit test passes fakes. */
export interface Release1StackDeps {
  readonly readBootstrapVersion: typeof readBootstrapVersion;
  readonly loadRelease1Bootstrap: (release1: string) => Promise<EnsureBootstrapStack>;
  readonly signInTestAdmin: typeof signInTestAdmin;
  readonly runInstallCli: typeof runInstallCli;
  readonly layoutReads: (paths: RunPaths, region: string, prefix: string) => Release1LayoutReads;
}

const AWS_DEPS: Release1StackDeps = {
  readBootstrapVersion,
  loadRelease1Bootstrap: async (release1) => {
    const url = pathToFileURL(join(release1, "e2e-aws", "src", "bootstrap-stack.ts")).href;
    const module = (await import(url)) as { ensureBootstrapStack: EnsureBootstrapStack };
    return module.ensureBootstrapStack;
  },
  signInTestAdmin,
  runInstallCli,
  layoutReads: awsRelease1LayoutReads,
};

export interface Release1StackOptions {
  /** `STARKEEP_AWS_TESTS=1`. */
  readonly enabled: boolean;
  readonly prefix: string;
  readonly region: string;
  /** `STARKEEP_AWS_RELEASE_1_DIR`. */
  readonly release1Dir: string | undefined;
  /** The prefix's run state. Defaults to `runPaths(prefix)`. */
  readonly paths?: RunPaths;
  readonly deps?: Release1StackDeps;
}

/** Prepare the stack and answer the exit status: 0 when it is ready for the upgrade suite. */
export async function prepareRelease1Stack(options: Release1StackOptions): Promise<number> {
  const { prefix, region } = options;
  if (!options.enabled) {
    console.log("[release-1-stack] STARKEEP_AWS_TESTS is not 1; the cloud run is skipped.");
    return 1;
  }
  const release1 = release1Checkout(options.release1Dir, REPO_ROOT);
  refuseUnlessDisposable(prefix);
  const deps = options.deps ?? AWS_DEPS;
  const paths = options.paths ?? runPaths(prefix);

  const takeover = acquireRunLock(paths, REPO_ROOT);
  if (takeover) console.log(takeover);
  try {
    const checks = () => release1LayoutProblems(deps.layoutReads(paths, region, prefix));
    const refuse = (problems: readonly string[]) => {
      console.log(
        [
          `[release-1-stack] ${prefix} holds a cloud that is not on release 1's layout, so the preparation installs nothing:`,
          ...problems.map((p) => `  ${p}`),
          "Tear the stack down first. Preview the teardown, then run it without --dry-run:",
          `  STARKEEP_DIR=${paths.dataDir} scripts/teardown-bootstrap.sh --dry-run --prefix ${prefix} --region ${region}`,
        ].join("\n"),
      );
      return 1;
    };
    // Release 1's template reports no version, so a version shows a later
    // release's bootstrap stack. Release 1's ensureBootstrapStack would rewrite
    // it before release 1's backward-deploy guard could refuse anything, which
    // matters when the saved configuration that names the cloud was lost. The
    // read needs no other output, so a stack whose create failed half way goes
    // on to release 1's ensureBootstrapStack, which names its state and the
    // teardown.
    const version = await deps.readBootstrapVersion({ stackPrefix: prefix, region });
    if (version !== undefined) {
      return refuse([
        `${prefix}'s bootstrap stack reports version ${version}, and release 1's template reports none.`,
      ]);
    }
    if (readConfig(paths)?.apiGatewayUrl) {
      const problems = await checks();
      if (problems.length) return refuse(problems);
    }

    const ensureBootstrapStack = await deps.loadRelease1Bootstrap(release1);
    const { outputs, created } = await ensureBootstrapStack({ stackPrefix: prefix, region });
    console.log(
      `[release-1-stack] release 1's bootstrap stack ${created ? "created" : "verified"}`,
    );
    const probeDir = join(release1, "test-apps", probeApp.appId);
    writeConfig(paths, stackConfigFrom(readConfig(paths), prefix, outputs, probeDir));
    const { session } = await deps.signInTestAdmin(paths, readConfig(paths)!);

    const fromRelease1 = { checkout: release1, allowBackward: false };
    await deps.runInstallCli(
      "cli-install-cloud-data-server",
      ["--ephemeral"],
      paths,
      session,
      fromRelease1,
    );
    await deps.runInstallCli("cli-install-drive", [], paths, session, fromRelease1);

    const problems = await checks();
    if (problems.length) {
      console.log(
        [
          `[release-1-stack] ${prefix} is still not on release 1's layout after the installs; the stack stays up:`,
          ...problems.map((p) => `  ${p}`),
        ].join("\n"),
      );
      return 1;
    }
    console.log(
      `[release-1-stack] ${prefix} is on release 1's layout and ready for the upgrade suite.`,
    );
    return 0;
  } finally {
    releaseRunLock(paths);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  prepareRelease1Stack({
    enabled: AWS_TESTS_ENABLED,
    prefix: STACK_PREFIX,
    region: REGION,
    release1Dir: RELEASE_1_DIR,
  }).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
      process.exitCode = 1;
    },
  );
}
