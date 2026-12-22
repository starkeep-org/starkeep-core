/**
 * Tier-3 env contract. The suite is inert unless STARKEEP_AWS_TESTS=1 —
 * `pnpm test:aws` without it reports a skipped suite, never touches AWS.
 *
 *   STARKEEP_AWS_TESTS=1            enable (required)
 *   STARKEEP_AWS_STACK_PREFIX       dedicated test prefix (default "sktest").
 *                                   Every cloud suite and command refuses a
 *                                   prefix that does not start with "sktest",
 *                                   or that a configuration on this computer
 *                                   names, before its first AWS call
 *                                   (disposable-stack.ts).
 *   STARKEEP_AWS_E2E_REGION         the region of the test stack (required,
 *                                   no default; see region.ts). A region that
 *                                   a live deployment uses prints a warning
 *                                   and the run goes on.
 *   STARKEEP_AWS_APP_DIR            the app to run the journey against, as an
 *                                   absolute or repo-relative path to its
 *                                   source directory. Unset selects the Probe
 *                                   fixture in `test-apps/`, which is what core
 *                                   ships and needs no other checkout. A path
 *                                   that holds no manifest fails the run rather
 *                                   than skipping it — asking for an app and
 *                                   silently getting a different one is the
 *                                   failure this option exists to prevent.
 *   STARKEEP_AWS_RELEASE_1_DIR      a checkout of release 1, installed and
 *                                   built, for the upgrade suite
 *                                   (common-data-upgrade.test.ts). Unset skips
 *                                   that suite.
 *   STARKEEP_AWS_FULL_DATABASE=1    run the suite that upgrades a database with
 *                                   no schema left (full-database.test.ts), on a
 *                                   stack that holds 0002_common_data alone.
 *   STARKEEP_AWS_TEARDOWN           what to tear down after a SUCCESSFUL run:
 *                                   "all" (default) → teardown-bootstrap.sh,
 *                                   "apps" → teardown-cloud-data-server.sh,
 *                                   "none" → keep everything up. Any other
 *                                   value counts as "none", with a warning
 *                                   (teardown-setting.ts). A run with any
 *                                   failed step never tears down, regardless of
 *                                   this value, so the stack is left for
 *                                   debugging.
 *
 * The repository's .env and .env.local are loaded first, so the region can
 * live there. An exported variable wins over both.
 */
import "@starkeep/app-client/load-env";
import { liveDeployments, testRegion } from "./region.js";
import { parseTeardownSetting, type TeardownMode } from "./teardown-setting.js";

export const AWS_TESTS_ENABLED = process.env.STARKEEP_AWS_TESTS === "1";

/**
 * Broker HMAC secret-cache lifetime baked into the cloud-data-server Lambda at
 * install (forwarded by the pulumi program when set). The suite installs and
 * uninstalls apps and then immediately makes signed cloud calls, so it sets
 * this to "0" (no caching) to avoid the broker serving a rotated/revoked
 * secret out of its default 5-min cache. Real installs leave it unset.
 */
export const HMAC_CACHE_TTL_MS = process.env.HMAC_CACHE_TTL_MS ?? "0";
export const STACK_PREFIX = process.env.STARKEEP_AWS_STACK_PREFIX ?? "sktest";

/**
 * Checked whenever STARKEEP_AWS_TESTS=1 is set. A run without it needs no
 * region, so it neither throws nor warns. The check runs at import, so a suite
 * that skips for its own reason, such as the custom-domain suite without a
 * zone, still requires the region.
 */
function resolveRegion(): string {
  const requested = process.env.STARKEEP_AWS_E2E_REGION;
  if (!AWS_TESTS_ENABLED) return requested?.trim() ?? "";
  const { region, warning } = testRegion(requested, liveDeployments());
  // Straight to stderr: vitest hides console output from passing and skipped
  // tests, and this warning must show on a green run.
  if (warning) process.stderr.write(`\n${warning}\n\n`);
  return region;
}
export const REGION = resolveRegion();
export type { TeardownMode } from "./teardown-setting.js";

/**
 * Post-run teardown, applied only when the journey fully passes. Defaults to
 * "all" so a green run leaves nothing behind — the test stack is disposable and
 * stale cloud resources cost money and confuse the next run. Set "none" to keep
 * the stack up (e.g. to iterate against a warm stack); "apps" tears down the
 * cloud-data-server + app plane but keeps the bootstrap layer.
 */
function resolveTeardown(): TeardownMode {
  const { mode, warning } = parseTeardownSetting(process.env.STARKEEP_AWS_TEARDOWN);
  // Straight to stderr, as the region's warning, so it shows on a green run.
  if (warning && AWS_TESTS_ENABLED) process.stderr.write(`\n${warning}\n\n`);
  return mode;
}
export const TEARDOWN: TeardownMode = resolveTeardown();

/**
 * The app directory the journey runs against, or undefined for core's fixture.
 *
 * Configured rather than detected. A suite that probed for a sibling checkout
 * would run different coverage on two machines and say so nowhere; naming the
 * app makes the choice deliberate, reproducible and visible in the command that
 * started the run.
 */
export const APP_DIR = process.env.STARKEEP_AWS_APP_DIR;

/** The checkout of release 1 that fills the test stack before the upgrade suite upgrades it. */
export const RELEASE_1_DIR = process.env.STARKEEP_AWS_RELEASE_1_DIR;

/** Continue the upgrade suite that stopped on this stack, without its passed steps. */
export const UPGRADE_CONTINUE = process.env.STARKEEP_AWS_UPGRADE_CONTINUE === "1";

/** Fill the test stack's database with schemas, and upgrade it. */
export const FULL_DATABASE = process.env.STARKEEP_AWS_FULL_DATABASE === "1";

/** Prepare the test stack for Android emulators, and check the preparation and its end. */
export const EMULATOR_CLOUD = process.env.STARKEEP_AWS_EMULATOR_CLOUD === "1";
