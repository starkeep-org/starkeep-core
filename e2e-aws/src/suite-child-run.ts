/**
 * Test support: run one cloud suite file in a child Vitest process against a
 * simulated target, so a unit test proves what the real suite does before its
 * first AWS call.
 *
 * The child runs under the suite's own config (`vitest.config.ts`, so its
 * `bail: 1` holds) and an isolated environment:
 *
 * - `HOME`, `STARKEEP_E2E_STATE_DIR` and `STARKEEP_ENV_DIR` name temporary
 *   folders, so neither the operator's `~/.starkeep`, nor their run state,
 *   nor their `.env.local` can change the case.
 * - Fake static credentials and `AWS_ENDPOINT_URL` send every AWS client to a
 *   recording server on loopback, which records each request and answers it
 *   with an error that no client retries.
 * - No other `STARKEEP_*`, `AWS_*` or `VITEST*` variable passes through.
 *
 * A run that reaches the recording server went past every check before its
 * first AWS call. The run stops there: the support kills the child's process
 * group, so no case waits for an SDK's retries.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** A prefix that `refuseUnlessDisposable` accepts, with no configuration that names it. */
export const DISPOSABLE_PREFIX = "sktestunit";
/** An `sktest` prefix that a configuration on the computer names. */
export const CONFIGURED_PREFIX = "sktestlive";

export interface SuiteChildRun {
  /** The package folder whose `vitest.config.ts` runs the suite. */
  readonly packageDir: string;
  /** The suite file, relative to `packageDir`. */
  readonly file: string;
  /** `STARKEEP_AWS_STACK_PREFIX` for the child. */
  readonly prefix: string;
  /**
   * Where a configuration names {@link CONFIGURED_PREFIX} as a deployment:
   * `~/.starkeep/config.json` under the child's `HOME`, or the folder that
   * the child's `STARKEEP_DIR` names.
   */
  readonly configuredIn?: "home" | "starkeep-dir";
  /** Further variables for the child, such as `STARKEEP_AWS_TEARDOWN`. */
  readonly env?: Readonly<Record<string, string>>;
}

export interface SuiteChildResult {
  /** The child's exit status, or null when the support killed it. */
  readonly exitCode: number | null;
  /** The child's standard output and error, without colour. */
  readonly output: string;
  /** Each request the recording server got, as `<method> <path> <target>`. */
  readonly requests: readonly string[];
  /** Whether the run-state root holds a folder for the prefix. */
  readonly stateFolder: boolean;
  /** The path of `~/.starkeep/config.json` or `<STARKEEP_DIR>/config.json` that names the prefix. */
  readonly configPath?: string;
}

/**
 * How long a child may run before the support stops it. A child on a CI
 * runner ends in about 5 s, so the limit leaves room for a slow runner and
 * still stops a hung child, whose test then fails on its exit code.
 */
const CHILD_LIMIT_MS = 120_000;

/**
 * The timeout for a test that starts suite child runs. It outlasts the child
 * limit, so a hung child fails the test with the child's output rather than
 * with a bare timeout. Each such test passes it, because Vitest's default of
 * 5 s is too short for a few children on a CI runner.
 */
export const SUITE_CHILD_TEST_TIMEOUT_MS = CHILD_LIMIT_MS + 30_000;

function vitestEntry(packageDir: string): string {
  const require = createRequire(join(packageDir, "package.json"));
  return join(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
}

/** The parent's environment without any variable that could aim the child elsewhere. */
function cleanEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^(STARKEEP_|AWS_|VITEST)/.test(key)) continue;
    if (key === "NODE_OPTIONS" || key === "TEST" || key === "NODE_ENV") continue;
    env[key] = value;
  }
  return env;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("the recording server has no port");
  return address.port;
}

/** Run one suite file in a child Vitest process, and report what it did. */
export async function runSuiteChild(run: SuiteChildRun): Promise<SuiteChildResult> {
  const dir = mkdtempSync(join(tmpdir(), "suite-child-run-"));
  const home = join(dir, "home");
  const stateRoot = join(dir, "state");
  const envDir = join(dir, "env");
  const starkeepDir = join(dir, "starkeep-dir");
  const release1 = join(dir, "release-1");
  for (const folder of [join(home, ".starkeep"), stateRoot, envDir, starkeepDir])
    mkdirSync(folder, { recursive: true });
  mkdirSync(join(release1, "apps", "local-data-server"), { recursive: true });
  writeFileSync(join(release1, "apps", "local-data-server", "server.ts"), "");

  let configPath: string | undefined;
  if (run.configuredIn) {
    configPath = join(
      run.configuredIn === "home" ? join(home, ".starkeep") : starkeepDir,
      "config.json",
    );
    // A user pool in a region the child does not test in, so the region check stays silent.
    writeFileSync(
      configPath,
      JSON.stringify({ stackPrefix: CONFIGURED_PREFIX, userPoolId: "eu-west-1_live" }),
    );
  }

  const requests: string[] = [];
  let onRequest: (() => void) | undefined;
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url} ${req.headers["x-amz-target"] ?? ""}`.trim());
    req.resume();
    res.writeHead(400, { "content-type": "application/x-amz-json-1.1" });
    res.end(
      JSON.stringify({
        __type: "AccessDeniedException",
        message: "The recording endpoint of a unit test answers no request.",
      }),
    );
    onRequest?.();
  });
  const port = await listen(server);

  const env: Record<string, string> = {
    ...cleanEnvironment(),
    HOME: home,
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    STARKEEP_AWS_TESTS: "1",
    STARKEEP_AWS_E2E_REGION: "us-west-2",
    STARKEEP_AWS_STACK_PREFIX: run.prefix,
    STARKEEP_E2E_STATE_DIR: stateRoot,
    STARKEEP_ENV_DIR: envDir,
    STARKEEP_AWS_RELEASE_1_DIR: release1,
    STARKEEP_AWS_FULL_DATABASE: "1",
    STARKEEP_AWS_CUSTOM_DOMAIN_ZONE: "e2e.example.test",
    AWS_ACCESS_KEY_ID: "AKIAUNITTEST",
    AWS_SECRET_ACCESS_KEY: "unit-test-secret",
    AWS_REGION: "us-west-2",
    AWS_ENDPOINT_URL: `http://127.0.0.1:${port}`,
    AWS_CONFIG_FILE: devNull,
    AWS_SHARED_CREDENTIALS_FILE: devNull,
    AWS_EC2_METADATA_DISABLED: "true",
    ...(run.configuredIn === "starkeep-dir" ? { STARKEEP_DIR: starkeepDir } : {}),
    ...run.env,
  };

  const child = spawn(
    process.execPath,
    [vitestEntry(run.packageDir), "run", "--config", "vitest.config.ts", run.file],
    { cwd: run.packageDir, env, detached: true, stdio: ["ignore", "pipe", "pipe"] },
  );
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString()));

  const stopChild = () => {
    try {
      process.kill(-child.pid!, "SIGKILL");
    } catch {
      // The group has ended already.
    }
  };
  onRequest = stopChild;
  if (requests.length) stopChild();
  const limit = setTimeout(() => {
    output += `\n[suite-child-run] the child ran past ${CHILD_LIMIT_MS} ms and was stopped\n`;
    stopChild();
  }, CHILD_LIMIT_MS);

  try {
    const exitCode = await new Promise<number | null>((done) =>
      child.on("close", (code) => done(code)),
    );
    return {
      exitCode,
      output,
      requests: [...requests],
      stateFolder: existsSync(join(stateRoot, run.prefix)),
      ...(configPath ? { configPath } : {}),
    };
  } finally {
    clearTimeout(limit);
    stopChild();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    rmSync(dir, { recursive: true, force: true });
  }
}
