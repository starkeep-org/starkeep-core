/**
 * The tier-3 harness, for an app repository that wants the same cloud journey
 * run against its own application.
 *
 * Consume it the way `starkeep-apps` consumes `@starkeep/e2e` at tier 2: link
 * this package, describe the app as a `JourneyApp`, and call
 * `defineCloudJourney` from a `.test.ts` file. Without `runStateDir`, the run
 * keeps its state at `<runStateRoot()>/<prefix>`, outside every checkout; pass
 * `runStateDir` to keep it under `<runStateDir>/.run/<prefix>` instead.
 */

export { defineCloudJourney, type CloudJourneyOptions } from "./journey.js";
export {
  type JourneyApp,
  type JourneyContext,
  type JourneyLabelKeys,
  type JourneyAppTable,
  type JourneyJwtRoute,
  type JourneyBrowserSurface,
  type JourneyCommonDataFile,
} from "./journey-app.js";
export { AWS_TESTS_ENABLED, STACK_PREFIX, REGION, TEARDOWN, APP_DIR } from "./env.js";
export { refuseUnlessDisposable } from "./disposable-stack.js";
export { trackRunOutcome, type RunOutcome } from "./failure-record.js";
export {
  runPaths,
  runStateRoot,
  readConfig,
  writeConfig,
  type RunPaths,
  type TestStackConfig,
  type AdminCredentials,
} from "./run-state.js";
export {
  type AdminSession,
  type InstallerScript,
  CliFailure,
  CliTimeout,
  runInstallCli,
  runTeardownScript,
  stopLiveCliProcesses,
  TEARDOWN_HOOK_TIMEOUT_MS,
  signInAdmin,
} from "./installers.js";
export { runCliProcess, type CliProcessOptions } from "./cli-process.js";
/**
 * A disposable test cloud prepared for Android emulators
 * (`app-cloud-run.ts install --emulators`), a member for one run, and the lock
 * that keeps other runs off the prefix, for a phone app's device suite.
 */
export {
  emulatorCloud,
  preparationCommand,
  type EmulatorCloudRecord,
} from "./emulator-cloud/index.js";
export { createRunUser, deleteRunUser } from "./app-cloud-run.js";
export { acquireRunLock, releaseRunLock } from "./run-state.js";
/**
 * The steps every cloud run starts with, for a suite that runs apart from the
 * journey against the same kept-up stack: bring the bootstrap stack up to date,
 * seed the CLI-facing config, and sign the test admin in.
 */
export {
  ensureBootstrapStack,
  stackConfigFrom,
  E2E_DEPLOYMENT_NAME,
  type BootstrapOutputs,
} from "./bootstrap-stack.js";
export { ensureAdminUser, signInTestAdmin } from "./admin-user.js";
export { cloudAppTokens, sessionCookieHeader, type CloudAppTokens } from "./cloud-app-session.js";
export { probeApp } from "./probe-app.js";
/** The consent pages, opened as a person does. */
export { createDelegationToken, openConsentPage } from "./delegation-steps.js";
/** An MCP client that signs in with OAuth, for a suite that moves the consent pages. */
export {
  CLIENT_DOCUMENT_PATH,
  callMcpTool,
  connectMcpClient,
  defineOAuthSteps,
  renewMcpClient,
  revokeMcpClient,
  type McpClientOptions,
  type MemoryProvider,
} from "./oauth-steps.js";
/**
 * The browser side. Imported from here rather than from `@playwright/test`
 * directly: Playwright refuses to be loaded twice in one process, and a
 * consumer resolving its own copy while the harness resolves core's is exactly
 * that.
 */
export {
  chromium,
  watchPageProblems,
  signInWithBrowser,
  type Browser,
  type Page,
  type BrowserSignInOptions,
} from "./browser.js";
