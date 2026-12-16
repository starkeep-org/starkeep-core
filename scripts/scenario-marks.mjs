#!/usr/bin/env node
// Writes the scenarios' result marks from test reports, by section "Result marks" of
// scenarios/README.md, and logs every run in scenarios/run-log.md.
//
//   scenario-marks <tier> [--filter <package>]... [--workers <n>] [-- <runner args>]
//       run the tier, then write marks
//   scenario-marks <tier> --reports <path>... [--command "<command>"] [--commit <sha>]
//       write marks from saved reports
//   scenario-marks <tier> --inconclusive "<reason>" [--reports <path>...] [--command "<command>"] [--commit <sha>]
//       log a run and change no mark
//   scenario-marks <tier> --markers-off [--filter <package>]... [-- <test files>]
//       run the tier with the expected-failure markers turned off, compare each known
//       failure with its scenario's "# Fails with:" lines, and change no mark
//   scenario-marks merge-driver <base> <ours> <theirs> <path> [<labels: base ours theirs>]
//       git's merge driver for test-states.json and the scenarios' result lines
//   scenario-marks install-merge-driver
//       register the merge driver in this clone's git config
//
// Options:
//   --filter <package>   run only this package's tests (turbo tiers and browser); repeatable
//   --workers <n>        Vitest's worker limit; defaults to VITEST_MAX_WORKERS
//   -- <runner args>     passed to the test runner, such as -t "<pattern>" or test files
//   --command "<cmd>"    the command that wrote --reports, or that an --inconclusive row ran
//   --commit <sha>       the commit that wrote --reports, or that an --inconclusive row ran
//   --markers-off        run without the expected-failure markers; refuses cloud tiers,
//                        saved reports, --inconclusive and test-name patterns
//   --dry-run            print the changes and write nothing
//   --root <dir>         the repository root; defaults to this checkout
//
// Each run writes a record, .scenario-reports/<tier>.run.json, with the commit and the
// command at the run's start. --reports of that run's own reports, and --inconclusive with
// neither reports nor --command, take the commit and the command from the record, so the
// row names the run that happened even after HEAD moved. Other saved reports need
// --command, and an inconclusive hand run with no reports needs --command and --commit.
//
// The tool keeps the latest state of every cited test in scenarios/test-states.json, so a
// scenario whose tests span tiers gets one mark from all of them. It lists every
// "# Test:" line whose file ran but whose test did not, which catches a renamed test or a
// mistyped name. Lines that the branch added or changed since its merge base with main come
// first, each with the runner's name for a test that differs only in its separators, and
// fail the run; lines inherited from main follow and leave the status alone.
//
// A test that runs as an expected failure, such as Vitest's `it.fails` or Playwright's
// `test.fail()`, and fails gets the mark "fails as expected, <defect>", with the defect from
// the scenario's first "# Defect:" line. Vitest reports such a test as passed with no flag,
// so the tool adds vitest-marker-reporter.mjs to its runs, which writes the marker into the
// report. For a report of a hand run, the tool reads the marker from the test file's source,
// at the reported location or else by the test's title. An expected failure that passes
// fails the run, and gets a plain failing mark, so a fixed defect shows.
//
// Exit status, with the verdict on the last line:
//   0     a conclusive run with only expected results
//   1     a conclusive run with a failing test, a marked test that passed, a runner exit
//         of 1 with no failing test, a test file that failed to load or failed after its
//         tests ran, or a test line of this branch without a result
//   2     a stop before any test runs: a refused argument, or a failed build
//   3     an inconclusive run: a part wrote no report or one the tool cannot read, the
//         command exited above 1, a signal stopped a test worker, or a runner stopped
//         before its end
//   130   SIGINT stopped the tool, which stopped its runner first and logged the run
//   143   SIGTERM did the same
// --dry-run keeps the status and writes nothing. --inconclusive exits 0.

import { execSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  appendFileSync,
  realpathSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// --root points the tool at another checkout, such as a test's temporary folder.
const rootFlag = process.argv.indexOf("--root");
const ROOT =
  rootFlag > 0
    ? resolve(process.argv[rootFlag + 1])
    : resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCENARIOS = join(ROOT, "scenarios");
const STATES = join(SCENARIOS, "test-states.json");
const RUN_LOG = join(SCENARIOS, "run-log.md");
const REPORT_DIR = ".scenario-reports";
// %S, %X and %Y are git's conflict-marker labels for the base, the current side and the
// other side.
const DRIVER = "node scripts/scenario-marks.mjs merge-driver %O %A %B %P %S %X %Y";

// `turbo` tiers take --filter and pass runner arguments after "--". `cloud` tiers name
// their stack in the logged command.
const TIERS = {
  unit: {
    command: ["pnpm", "turbo", "run", "test", "--continue", "--concurrency=2"],
    runner: "vitest",
    turbo: true,
  },
  integration: {
    command: ["pnpm", "turbo", "run", "test:integration", "--continue", "--concurrency=2"],
    runner: "vitest",
    turbo: true,
  },
  e2e: {
    command: ["pnpm", "turbo", "run", "test:e2e", "--continue", "--env-mode=loose"],
    runner: "playwright",
    turbo: true,
    env: { STARKEEP_E2E_CLIENTS_PREBUILT: "1" },
  },
  // The example app keeps its own workspace, outside turbo's.
  "example-app-unit": {
    command: ["pnpm", "--dir", "example-app", "run", "test"],
    runner: "vitest",
  },
  "example-app-e2e": {
    command: ["pnpm", "--dir", "example-app", "run", "test:e2e"],
    runner: "playwright",
  },
  // The same spec against a deployed cloud, for the tests the local run skips.
  "example-app-e2e-cloud": {
    command: ["pnpm", "--dir", "example-app", "run", "test:e2e:cloud"],
    runner: "playwright",
    cloud: true,
    // The harness finds its .env files from the example app's own workspace root.
    envDir: "example-app",
  },
  aws: {
    command: ["pnpm", "turbo", "run", "test:aws", "--continue"],
    runner: "vitest",
    turbo: true,
    cloud: true,
  },
  "aws-custom-domain": {
    command: ["pnpm", "turbo", "run", "test:aws:custom-domain", "--continue"],
    runner: "vitest",
    turbo: true,
    cloud: true,
  },
  // Every package's `test:browser` script, one Vitest or Playwright part at a time, because
  // turbo would hand reporter arguments to the script's last part only.
  browser: { command: null, runner: "parts", turbo: true },
};

// ---------- commands ----------

function shellQuote(word) {
  return /^[A-Za-z0-9_\-./=:@%+,]+$/.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}
const shellJoin = (words) => words.map(shellQuote).join(" ");

function readDotenv(path) {
  const values = {};
  if (!existsSync(path)) return values;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    const quoted = m[2].match(/^(['"])(.*?)\1/);
    // As dotenv reads it: a quoted value ends at its closing quote, and an unquoted value
    // at a comment.
    values[m[1]] = quoted ? quoted[2] : m[2].replace(/\s*#.*$/, "");
  }
  return values;
}

// The stack a cloud tier runs against, as the harness resolves it: an exported variable
// wins over .env.local, which wins over .env. The harness reads the files in
// STARKEEP_ENV_DIR, or else in the workspace root above the test's folder.
function cloudPrefix(spec) {
  const dir = process.env.STARKEEP_ENV_DIR
    ? resolve(process.env.STARKEEP_ENV_DIR)
    : join(ROOT, spec.envDir ?? "");
  const local = readDotenv(join(dir, ".env.local"));
  const base = readDotenv(join(dir, ".env"));
  const get = (key) => process.env[key] ?? local[key] ?? base[key];
  const parts = [];
  if (get("STARKEEP_AWS_TESTS")) parts.push(`STARKEEP_AWS_TESTS=${get("STARKEEP_AWS_TESTS")}`);
  parts.push(`STARKEEP_AWS_STACK_PREFIX=${get("STARKEEP_AWS_STACK_PREFIX") ?? "sktest"}`);
  if (get("STARKEEP_AWS_E2E_REGION"))
    parts.push(`STARKEEP_AWS_E2E_REGION=${get("STARKEEP_AWS_E2E_REGION")}`);
  parts.push(`STARKEEP_AWS_TEARDOWN=${get("STARKEEP_AWS_TEARDOWN") ?? "all"}`);
  return parts.map(shellQuote).join(" ");
}

function workerArgs(runner, args) {
  const workers = args.workers ?? (runner === "vitest" ? process.env.VITEST_MAX_WORKERS : null);
  if (!workers) return [];
  return runner === "vitest" ? [`--maxWorkers=${workers}`] : [`--workers=${workers}`];
}

// Playwright's --reporter option replaces the config's reporters, such as the example
// app's cloud finish reporter, which deletes the run's user and releases the prefix's run
// lock. So the tool passes none, and names the report file in PLAYWRIGHT_JSON_OUTPUT_FILE
// instead; every Playwright config adds the JSON reporter while that variable is set.
const PLAYWRIGHT_REPORTER = [];
const script = (name) => fileURLToPath(new URL(`./${name}`, import.meta.url));
// Vitest's JSON report names no expected-failure marker, so the second reporter adds it. A
// run without markers adds a third, which turns `it.fails` off through a setup file.
const vitestReporters = (markersOff) => [
  "--reporter=default",
  `--reporter=${script("vitest-marker-reporter.mjs")}`,
  ...(markersOff ? [`--reporter=${script("vitest-markers-off-reporter.mjs")}`] : []),
  "--reporter=json",
];

// A run without markers writes its reports under their own names, so that neither
// --reports nor --inconclusive takes them for the tier's run.
const reportName = (tier, args) => (args.markersOff ? `${tier}-markers-off` : tier);

// Returns the steps to run, each { argv, env, report }, and the command to log.
function plan(tier, args) {
  const spec = TIERS[tier];
  const reportDir = join(ROOT, REPORT_DIR);
  if (spec.runner === "parts") return browserPlan(args, reportDir);
  const name = reportName(tier, args);
  const filters = args.filters.map((f) => `--filter=${f}`);
  const extra = [...workerArgs(spec.runner, args), ...args.passthrough];
  const sep = spec.turbo ? ["--"] : [];
  const reporter =
    spec.runner === "vitest"
      ? [...vitestReporters(args.markersOff), `--outputFile.json=${REPORT_DIR}/${name}.json`]
      : PLAYWRIGHT_REPORTER;
  const env = { ...spec.env };
  if (spec.runner === "playwright")
    env.PLAYWRIGHT_JSON_OUTPUT_FILE = join(reportDir, `${name}.json`);
  const logged = [...spec.command, ...filters, ...(extra.length ? [...sep, ...extra] : [])];
  return {
    steps: [{ argv: [...spec.command, ...filters, ...sep, ...reporter, ...extra], env }],
    command: `${spec.cloud ? `${cloudPrefix(spec)} ` : ""}${shellJoin(logged)}`,
    // Vitest writes one report per package, each in the package's own folder.
    findReports: () => findReports(ROOT, `${name}.json`),
    // The marker reporter writes a status file beside each Vitest report, which sits in its
    // package's folder.
    statusFiles: () =>
      findReports(ROOT, `${name}.json${STATUS_SUFFIX}`).map((file) => ({
        file,
        where: relative(ROOT, dirname(dirname(file))) || ".",
      })),
    clear: () => {
      for (const old of findReports(ROOT, `${name}.json`)) rmSync(old);
      for (const old of findReports(ROOT, `${name}.json${STATUS_SUFFIX}`)) rmSync(old);
    },
  };
}

function workspacePackages() {
  const file = join(ROOT, "pnpm-workspace.yaml");
  if (!existsSync(file)) return [];
  const globs = [...readFileSync(file, "utf8").matchAll(/^\s*-\s*["']?([^"'\n]+?)["']?\s*$/gm)].map(
    (m) => m[1],
  );
  const dirs = globs.flatMap((g) => {
    if (!g.endsWith("/*")) return [join(ROOT, g)];
    const parent = join(ROOT, g.slice(0, -2));
    if (!existsSync(parent)) return [];
    return readdirSync(parent, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(parent, e.name));
  });
  return dirs
    .filter((d) => existsSync(join(d, "package.json")))
    .map((d) => JSON.parse(readFileSync(join(d, "package.json"), "utf8")));
}

// The runner options a browser part passes on, each with whether it takes a value. A test
// name pattern (-t) and test files go to every part; -t becomes --grep for Playwright.
const RUNNER_OPTIONS = {
  vitest: { "--project": true, "--bail": true, "--retry": true, "--testTimeout": true },
  playwright: {
    "--project": true,
    "--retries": true,
    "--timeout": true,
    "--repeat-each": true,
    "--max-failures": true,
    "--grep-invert": true,
    "--headed": false,
    "-x": false,
  },
};
const PATTERN_OPTIONS = ["-t", "--testNamePattern"];

// Splits runner arguments into a name pattern, files and options.
function runnerTokens(argv) {
  const takesValue = (name) =>
    PATTERN_OPTIONS.includes(name) || Object.values(RUNNER_OPTIONS).some((o) => o[name]);
  const tokens = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("-")) {
      tokens.push({ kind: "file", words: [a] });
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    const value = eq > 0 ? a.slice(eq + 1) : takesValue(name) ? argv[++i] : undefined;
    if (PATTERN_OPTIONS.includes(name)) tokens.push({ kind: "pattern", value });
    else tokens.push({ kind: "option", name, words: value === undefined ? [a] : [name, value] });
  }
  return tokens;
}

function partArgs(runner, tokens, part, pkg) {
  return tokens.flatMap((t) => {
    if (t.kind === "file") return t.words;
    if (t.kind === "pattern") return [runner === "vitest" ? "-t" : "--grep", t.value];
    if (t.name in RUNNER_OPTIONS[runner]) return t.words;
    throw new Error(
      `The browser tier passes ${runner} only -t "<pattern>", test files and ${Object.keys(RUNNER_OPTIONS[runner]).join(", ")}, so it cannot pass ${t.name} to "${part}" of ${pkg}.`,
    );
  });
}

function browserPlan(args, reportDir) {
  const all = workspacePackages().filter((p) => p.scripts?.["test:browser"]);
  for (const f of args.filters)
    if (!all.some((p) => p.name === f))
      throw new Error(`No package named ${f} has a test:browser script.`);
  const packages = args.filters.length ? all.filter((p) => args.filters.includes(p.name)) : all;
  if (packages.length === 0) throw new Error("No package has a test:browser script.");
  const tokens = runnerTokens(args.passthrough);
  // The browser configs pick their engines from STARKEEP_BROWSERS, so each test part's
  // logged command names it whenever it is set. A config reads an empty value as no engine,
  // not as the default.
  const engines =
    process.env.STARKEEP_BROWSERS === undefined
      ? ""
      : `STARKEEP_BROWSERS=${shellQuote(process.env.STARKEEP_BROWSERS)} `;
  const build = ["pnpm", "turbo", "run", "build", ...packages.map((p) => `--filter=${p.name}`)];
  const steps = [{ argv: build, env: {}, build: true }];
  const logged = [shellJoin(build)];
  for (const p of packages) {
    for (const part of p.scripts["test:browser"].split("&&").map((s) => s.trim())) {
      const words = part.split(/\s+/);
      const runner =
        words[0] === "vitest"
          ? "vitest"
          : words[0] === "playwright" && words[1] === "test"
            ? "playwright"
            : null;
      if (!runner)
        throw new Error(
          `The test:browser script of ${p.name} runs "${part}", which is neither vitest nor playwright test.`,
        );
      const report = join(reportDir, `${reportName("browser", args)}-${steps.length}.json`);
      const base = ["pnpm", "--filter", p.name, "exec", ...words];
      const extra = [...workerArgs(runner, args), ...partArgs(runner, tokens, part, p.name)];
      const reporter =
        runner === "vitest"
          ? [...vitestReporters(args.markersOff), `--outputFile.json=${report}`]
          : PLAYWRIGHT_REPORTER;
      steps.push({
        argv: [...base, ...reporter, ...extra],
        logged: `${engines}${shellJoin([...base, ...extra])}`,
        env: runner === "playwright" ? { PLAYWRIGHT_JSON_OUTPUT_FILE: report } : {},
        report,
        runner,
      });
      logged.push(steps[steps.length - 1].logged);
    }
  }
  return {
    steps,
    command: logged.join("; "),
    findReports: () => steps.filter((s) => s.report && existsSync(s.report)).map((s) => s.report),
    statusFiles: () =>
      steps
        .filter((s) => s.runner === "vitest" && existsSync(`${s.report}${STATUS_SUFFIX}`))
        .map((s) => ({ file: `${s.report}${STATUS_SUFFIX}`, where: s.logged })),
    clear: () => {
      if (!existsSync(reportDir)) return;
      for (const f of readdirSync(reportDir))
        if (new RegExp(`^${reportName("browser", args)}-\\d+\\.json(\\.status\\.json)?$`).test(f))
          rmSync(join(reportDir, f));
    },
  };
}

// Runs one step and resolves with its exit status, or with the signal that stopped it. An
// asynchronous spawn keeps the tool's own signal handlers running while the step runs.
function runStep(step) {
  return new Promise((done) => {
    const child = spawn(step.argv[0], step.argv.slice(1), {
      cwd: step.cwd ?? ROOT,
      env: { ...process.env, ...step.env },
      stdio: "inherit",
    });
    child.on("error", (error) => {
      console.error(error.message);
      done({ code: 2, signal: null });
    });
    child.on("exit", (code, signal) => done({ code, signal }));
  });
}

// ---------- stopping a run ----------

// The signal that stopped the tool during the run phase, and the promise of the stop.
const stop = { signal: null, done: null, active: false };

// Every descendant of the process `pid`, children first.
function descendants(pid) {
  const ps = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
  const children = new Map();
  for (const line of (ps.stdout ?? "").split("\n")) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (!child || child === ps.pid) continue;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(child);
  }
  const found = [];
  for (const queue = [pid]; queue.length; ) {
    const next = children.get(queue.shift()) ?? [];
    found.push(...next);
    queue.push(...next);
  }
  return found;
}

// Sends `signal` to `pid`, and says whether the process was there to get it.
const signalPid = (pid, signal) => {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
};
const alive = (pid) => signalPid(pid, 0);

// Stops the runner: sends the tool's signal to every descendant, waits for them up to the
// grace period, then kills the ones that remain. A runner in the terminal's foreground group
// gets a Ctrl-C from the terminal too; the tool's own signal reaches a runner that the
// terminal did not signal, such as one under `kill`.
async function stopRunner(signal) {
  const grace = Number(process.env.SCENARIO_MARKS_STOP_GRACE_MS ?? 10_000);
  const first = descendants(process.pid);
  for (const pid of first) signalPid(pid, signal);
  const until = Date.now() + grace;
  while (Date.now() < until && first.some(alive)) await new Promise((r) => setTimeout(r, 50));
  for (const pid of new Set([...first, ...descendants(process.pid)])) signalPid(pid, "SIGKILL");
}

function onSignal(signal) {
  // A signal after the run phase changes nothing: the writes that follow take milliseconds.
  if (!stop.active || stop.signal) return;
  stop.signal = signal;
  console.log(`Stopping the runner (${signal}).`);
  stop.done = stopRunner(signal);
}

function installSignalHandlers() {
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, onSignal);
}

const SIGNAL_EXIT = { SIGINT: 130, SIGTERM: 143 };

async function runPlan(p) {
  p.clear();
  let status = 0;
  const silent = [];
  const signals = [];
  stop.active = true;
  for (const step of p.steps) {
    if (stop.signal) break;
    console.log(`$ ${shellJoin(step.argv)}`);
    const { code: exit, signal } = await runStep(step);
    if (stop.signal) break;
    // A child that a signal stopped, such as a Gradle part, shows the signal here. pnpm turns
    // its own child's death by a signal into exit 1, so the reports' status files show those.
    if (signal) signals.push(`${step.logged ?? p.command} was stopped by ${signal}`);
    if (step.build && exit !== 0)
      throw new Error(`The build ${signal ? `was stopped by ${signal}` : `exited ${exit}`}.`);
    // Exit 1 means failing tests; anything higher means the run itself broke.
    if (!signal) status = Math.max(status, exit);
    // A part that wrote no report ran no test the tool can count.
    if (step.report && !existsSync(step.report)) silent.push(step.logged);
  }
  stop.active = false;
  if (stop.signal) {
    await stop.done;
    return { stopped: stop.signal };
  }
  return { reports: p.findReports(), statusFiles: p.statusFiles(), status, silent, signals };
}

// ---------- run records ----------

const recordPath = (tier) => join(ROOT, REPORT_DIR, `${tier}.run.json`);

function readRecord(tier) {
  const path = recordPath(tier);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null;
}

function writeRecord(tier, record) {
  mkdirSync(join(ROOT, REPORT_DIR), { recursive: true });
  writeFileSync(recordPath(tier), `${JSON.stringify(record, null, 2)}\n`);
}

// ---------- reports ----------

// The marker reporter's status file beside a Vitest report: { startedAt, endedAt, reason,
// signals }. A file without `endedAt` names a run that stopped before its end.
const STATUS_SUFFIX = ".status.json";

// Why a Vitest run's status file makes the run inconclusive, or null. `where` names the run:
// its package, or the part that wrote the report.
function statusCause({ file, where }) {
  let status;
  try {
    status = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return `the Vitest run of ${where} left a status file the tool cannot read`;
  }
  if (!status.endedAt) return `the Vitest run of ${where} stopped before its end`;
  if (status.signals?.length)
    return `a signal (${status.signals.join(", ")}) stopped a test worker of ${where}`;
  // A run that --bail cancelled after a failing test ends "interrupted" too, and it is a
  // conclusive red run: its tests that ran have their results, and the rest are skipped.
  if (status.reason === "interrupted" && !status.bail)
    return `the Vitest run of ${where} was interrupted`;
  return null;
}

function findReports(dir, name, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === REPORT_DIR) {
        const file = join(path, name);
        if (existsSync(file)) found.push(file);
      } else findReports(path, name, found);
    }
  }
  return found;
}

// Whether a Vitest test that the report shows as passed runs as an expected failure
// (`it.fails`), which Vitest reports as passed with no flag. The tool's own runs carry the
// marker in `meta`. In a hand run's report, the test file's source shows it, so a marker in
// another file that defines the test stays unseen. With a location, the call there
// names `fails` last, as in `it.fails(` or `test.fails(`; without one, a `.fails(` call in
// the file takes the test's title as a string literal. A location that names neither such a
// call nor a plain test of that title comes from an older version of the file, so it throws.
function vitestExpectsFailure(file, result, sources) {
  const recorded = result.meta?.expectedFailure;
  if (recorded !== undefined) return recorded;
  if (!sources.has(file))
    sources.set(file, existsSync(file) ? readFileSync(file, "utf8").split("\n") : []);
  const lines = sources.get(file);
  if (!lines.some((l) => /\.fails\b/.test(l))) return false;
  const title = result.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const call = (name) => `${name}\\s*\\(\\s*(["'\`])${title}\\1`;
  const marked = new RegExp(`\\.${call("fails")}`).test(lines.join("\n"));
  const at = result.location;
  if (!at) return marked;
  const here = lines
    .slice(at.line - 1)
    .join("\n")
    .slice(at.column - 1);
  if (here.startsWith("fails")) return true;
  if (marked && !new RegExp(`^${call("\\w+")}`).test(here))
    throw new Error(
      `${relative(ROOT, file)} changed since the run, so "${result.title}" is no longer where the report places it. Run the tier again.`,
    );
  return false;
}

// Returns Map<"path › name", { status: 'pass' | 'fail' | 'skip', expected, message }> and
// the files that ran. `expected` marks a pass of a test that runs as an expected failure,
// that is, a test that failed as its marker expects. A file with no results did not run, as
// when a report lists a unit test file of another tier.
export function readReports(paths) {
  const results = new Map();
  const files = new Set();
  // Why Playwright's tests make the run inconclusive: an interrupted test, or a worker that
  // a signal stopped.
  const interrupted = [];
  // Files that failed before any test ran, and files that failed after their tests ran,
  // each { path, message }.
  const loadFailures = [];
  const fileErrors = [];
  const sources = new Map();
  // `detail` holds what a run without markers reads: the runner, whether the test carries
  // a marker, Vitest's `meta`, and Playwright's last attempt and expected status.
  const set = (path, name, status, message = "", expected = false, detail = {}) => {
    const key = `${path} › ${name}`;
    const before = results.get(key);
    // A test reported twice (two projects, a retry) fails if any report fails it.
    if (before && (before.status === "fail" || status === "skip")) return;
    // An expected failure in one report outranks a pass in another.
    const failsAsMarked = status === "pass" && (expected || before?.expected === true);
    results.set(key, { status, expected: failsAsMarked, message, ...detail });
  };
  for (const p of paths) {
    let data;
    try {
      data = JSON.parse(readFileSync(p, "utf8"));
    } catch (error) {
      throw new Error(`the report ${relative(ROOT, p)} cannot be read: ${error.message}`);
    }
    if (data.testResults) {
      for (const file of data.testResults) {
        const path = relative(ROOT, file.name);
        if (file.assertionResults.length) files.add(path);
        // A file that fails to import reports a message and no test.
        if (file.status === "failed" && file.message)
          (file.assertionResults.length ? fileErrors : loadFailures).push({
            path,
            message: file.message,
          });
        for (const a of file.assertionResults) {
          const status = a.status === "passed" ? "pass" : a.status === "failed" ? "fail" : "skip";
          set(
            path,
            [...a.ancestorTitles, a.title].join(" > "),
            status,
            (a.failureMessages ?? [])[0],
            status === "pass" && vitestExpectsFailure(file.name, a, sources),
            { runner: "vitest", marked: a.meta?.expectedFailure === true, meta: a.meta ?? {} },
          );
        }
      }
    } else if (data.suites) {
      const rootDir = data.config.rootDir;
      const walk = (suite, titles) => {
        const isFile = suite.file && suite.title === suite.file;
        const next = suite.title && !isFile ? [...titles, suite.title] : titles;
        for (const spec of suite.specs ?? []) {
          const path = relative(ROOT, join(rootDir, spec.file));
          files.add(path);
          const runs = spec.tests ?? [];
          const statuses = runs.map((t) => t.status);
          const status = statuses.includes("unexpected")
            ? "fail"
            : statuses.length && statuses.every((s) => s === "skipped")
              ? "skip"
              : statuses.includes("expected") || statuses.includes("flaky")
                ? "pass"
                : "skip";
          const attempts = runs.flatMap((t) => t.results ?? []);
          const key = `${path} › ${[...next, spec.title].join(" › ")}`;
          if (attempts.some((r) => r.status === "interrupted"))
            interrupted.push(`Playwright interrupted ${key}`);
          // A worker that a signal stopped fails its test with this error, not `interrupted`.
          for (const e of attempts.flatMap((r) => r.errors ?? [])) {
            const m = e.message?.match(
              /worker process exited unexpectedly \(code=\S+, signal=(SIG[A-Z]+)\)/,
            );
            if (m) interrupted.push(`a signal (${m[1]}) stopped the Playwright worker of ${key}`);
          }
          const error = attempts.flatMap((r) => r.errors ?? [])[0];
          // A `test.fail()` test that fails reports `expected`; one that passes reports
          // `unexpected` with no error, so the tool gives Playwright's own words.
          const failsAsMarked = runs.some(
            (t) => t.expectedStatus === "failed" && ["expected", "flaky"].includes(t.status),
          );
          const passedUnmarked = runs.some(
            (t) => t.expectedStatus === "failed" && t.status === "unexpected",
          );
          const message =
            error?.message ?? (passedUnmarked ? "Expected to fail, but passed." : undefined);
          set(path, [...next, spec.title].join(" › "), status, message, failsAsMarked, {
            runner: "playwright",
            marked: runs.some((t) => t.expectedStatus === "failed"),
            attempt: attempts[attempts.length - 1]?.status,
          });
        }
        for (const child of suite.suites ?? []) walk(child, next);
      };
      for (const suite of data.suites) walk(suite, []);
      // A spec that cannot load stops the whole run before any test, and lands in the
      // report's top-level errors, which name the file in the location or the message.
      for (const e of data.errors ?? []) {
        // A part whose test files match no spec, as when the browser tier passes a Vitest
        // file to both parts, loads nothing and fails nothing.
        if (/^Error: No tests found/.test(e.message ?? "")) continue;
        const named =
          e.location?.file && isAbsolute(e.location.file)
            ? e.location.file
            : e.message?.match(/imported from (\S+)/)?.[1];
        loadFailures.push({
          path: named ? relative(ROOT, named) : "a Playwright spec",
          message: e.message ?? "",
        });
      }
    } else {
      throw new Error(`${p} is neither a Vitest nor a Playwright JSON report.`);
    }
  }
  return { results, files, interrupted, loadFailures, fileErrors };
}

// The first line of a failure that says what went wrong, without ANSI codes.
function firstLine(message) {
  return (
    (message ?? "")
      .replace(/\u001b\[[0-9;]*m/g, "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => l && !/^● Test suite failed to run$/.test(l)) ?? ""
  );
}

// ---------- scenario files ----------

const SCENARIO = /^\s*Scenario( Outline| Template)?:\s*\[([A-Z0-9-]+)\]/;
const META = /^(\s*)#\s*(Test|Result):\s*(.*)$/;
const DEFECT = /^\s*#\s*Defect:\s*([A-Z][A-Z0-9]*-?\d+)/;
const FAILS_WITH = /^\s*#\s*Fails with:\s*(.*)$/;

function scenarioFiles() {
  return readdirSync(SCENARIOS)
    .filter(
      (f) =>
        f.endsWith(".md") && !["README.md", "questions.md", "defects.md", "run-log.md"].includes(f),
    )
    .map((f) => join(SCENARIOS, f));
}

// Yields { file, lines, id, tests: [{ ref, line }], result: { value, line } | null, defects,
// failsWith: [text] } per scenario.
function* scenarios() {
  for (const file of scenarioFiles())
    yield* scenariosIn(file, readFileSync(file, "utf8").split("\n"));
}

function* scenariosIn(file, lines) {
  let current = null;
  for (let i = 0; i < lines.length; i++) {
    const s = lines[i].match(SCENARIO);
    if (s) {
      if (current) yield current;
      current = { file, lines, id: s[2], tests: [], result: null, defects: [], failsWith: [] };
      continue;
    }
    if (!current) continue;
    const m = lines[i].match(META);
    if (m && m[2] === "Test")
      current.tests.push({ ref: m[3].replace(/^(\S+) › "(.*)"$/, "$1 › $2"), line: i });
    else if (m && m[2] === "Result") current.result = { value: m[3], line: i, indent: m[1] };
    else if (DEFECT.test(lines[i])) current.defects.push(lines[i].match(DEFECT)[1]);
    else if (FAILS_WITH.test(lines[i])) current.failsWith.push(lines[i].match(FAILS_WITH)[1]);
    else if (/^\s*```/.test(lines[i]) || (lines[i].trim() && !/^\s*#/.test(lines[i]))) {
      yield current;
      current = null;
    }
  }
  if (current) yield current;
}

function stateOfMark(value) {
  if (!value) return null;
  if (value.startsWith("passing since")) return "passing";
  if (/^failing since \S+ \([^)]*\): fails as expected, /.test(value)) return "expected";
  if (value.startsWith("failing since")) return "failing";
  if (value === "not run yet") return "not run yet";
  if (value === "no test yet") return "no test yet";
  return null;
}

function shortMessage(message) {
  const first = (message ?? "").split("\n").find((l) => l.trim()) ?? "";
  const clean = first.replace(/\u001b\[[0-9;]*m/g, "").trim();
  return clean.length > 100 ? `${clean.slice(0, 97)}...` : clean;
}

// ---------- merges ----------

// Picks between two observations { status, date } of one test or one scenario: the same
// state keeps the earlier date, the run that first showed it; different states keep the
// failing one, whatever the dates, so a merge never hides a failure. A dated state wins
// over an undated one. Ties keep `a`, the current side.
export function pickObservation(a, b) {
  const dated = (s) => s && (s.status === "passing" || s.status === "failing") && s.date;
  if (!dated(b)) return "a";
  if (!dated(a)) return "b";
  if (a.status === b.status) return b.date < a.date ? "b" : "a";
  return a.status === "failing" ? "a" : "b";
}

function markObservation(value) {
  const m = value.match(/^(passing|failing) since (\d{4}-\d{2}-\d{2})/);
  return m ? { status: m[1], date: m[2] } : { status: value, date: null };
}

function stable(value) {
  if (value === undefined) return "undefined";
  return JSON.stringify(
    Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, value[k]]),
    ),
  );
}

function sortedJson(states) {
  const sorted = Object.fromEntries(
    Object.keys(states)
      .sort()
      .map((k) => [k, states[k]]),
  );
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

export function mergeStates(base, ours, theirs) {
  const merged = {};
  for (const key of new Set([...Object.keys(base), ...Object.keys(ours), ...Object.keys(theirs)])) {
    const [b, o, t] = [base[key], ours[key], theirs[key]].map((v) => v ?? undefined);
    let value;
    if (stable(o) === stable(t)) value = o;
    else if (stable(b) === stable(o)) value = t;
    else if (stable(b) === stable(t)) value = o;
    else if (o === undefined) value = t;
    else if (t === undefined) value = o;
    else value = pickObservation(o, t) === "a" ? o : t;
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

const RESULT_LINE = /^(\s*)# Result: (.*)$/;

// Resolves each conflict whose sides differ only in `# Result:` lines. Returns the text
// and the number of conflicts left for a person.
export function resolveResultConflicts(text) {
  const lines = text.split("\n");
  const out = [];
  let left = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("<<<<<<<")) {
      out.push(lines[i]);
      continue;
    }
    const start = i;
    const ours = [];
    const theirs = [];
    let section = ours;
    for (i++; i < lines.length && !lines[i].startsWith(">>>>>>>"); i++) {
      if (lines[i].startsWith("|||||||")) section = null;
      else if (lines[i].startsWith("=======")) section = theirs;
      else if (section) section.push(lines[i]);
    }
    let resolved = ours.length === theirs.length ? [] : null;
    for (let k = 0; resolved && k < ours.length; k++) {
      if (ours[k] === theirs[k]) resolved.push(ours[k]);
      else {
        const [a, b] = [ours[k].match(RESULT_LINE), theirs[k].match(RESULT_LINE)];
        if (!a || !b || a[1] !== b[1]) resolved = null;
        else
          resolved.push(
            pickObservation(markObservation(a[2]), markObservation(b[2])) === "a"
              ? ours[k]
              : theirs[k],
          );
      }
    }
    if (resolved) out.push(...resolved);
    else {
      out.push(...lines.slice(start, i + 1));
      left++;
    }
  }
  return { text: out.join("\n"), left };
}

// git before 2.44 leaves %S, %X and %Y unexpanded.
const label = (value, fallback) => (value && !/^%[SXY]$/.test(value) ? value : fallback);

function mergeDriver([basePath, oursPath, theirsPath, path, baseLabel, oursLabel, theirsLabel]) {
  if (!basePath || !oursPath || !theirsPath)
    throw new Error("merge-driver takes <base> <ours> <theirs> <path>.");
  if ((path ?? "").endsWith(".json")) {
    try {
      const [b, o, t] = [basePath, oursPath, theirsPath].map((p) => {
        const text = readFileSync(p, "utf8");
        return text.trim() ? JSON.parse(text) : {};
      });
      writeFileSync(oursPath, sortedJson(mergeStates(b, o, t)));
      return 0;
    } catch {
      // Not mergeable as states, such as a side with conflict markers: merge as text.
    }
  }
  const merged = spawnSync(
    "git",
    [
      "merge-file",
      "-p",
      "-L",
      label(oursLabel, "ours"),
      "-L",
      label(baseLabel, "base"),
      "-L",
      label(theirsLabel, "theirs"),
      oursPath,
      basePath,
      theirsPath,
    ],
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
  );
  // git merge-file exits with the number of conflicts, at most 127, and negative (255 here)
  // on an error such as a binary file. On an error, the file stays as it stands and the
  // non-zero exit leaves the conflict to a person.
  if (merged.status === null || merged.status > 127)
    throw new Error(`git merge-file failed: ${merged.stderr}`);
  const { text, left } = resolveResultConflicts(merged.stdout);
  writeFileSync(oursPath, text);
  return left ? 1 : 0;
}

function inGitWorkTree() {
  return (
    spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
      cwd: ROOT,
      encoding: "utf8",
    }).stdout?.trim() === "true"
  );
}

function installMergeDriver() {
  const set = (key, value) => {
    const r = spawnSync("git", ["config", key, value], { cwd: ROOT, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`git config ${key} failed: ${r.stderr}`);
  };
  set("merge.scenario-marks.name", "scenario test states and result lines");
  set("merge.scenario-marks.driver", DRIVER);
  console.log("Registered the scenario-marks merge driver for every worktree of this clone.");
  return 0;
}

function warnIfDriverMissing() {
  if (!inGitWorkTree()) return;
  const r = spawnSync("git", ["config", "--get", "merge.scenario-marks.driver"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  if (!r.stdout?.trim())
    console.warn(
      "Warning: the merge driver for scenario marks is not installed, so rebases stop on marks. Run `pnpm scenario-marks install-merge-driver` once per clone.",
    );
}

// ---------- rebases ----------

// The main branch, from `<main branch>` in skill-profiles/development-process.md: the local
// branch and every remote's copy of it. Any of them may lag the main the branch sits on.
const MAIN_REFS = ["refs/heads/main", "refs/remotes/*/main"];

// Finds the branch's own marks and states, and whether their commits are still on the
// branch. A rebase gives the branch's commits new IDs, so a mark the branch wrote before
// its rebase names a commit the branch no longer holds. A mark the branch inherited from
// main may name a commit that a rebase merge copied, so only marks and states that differ
// from the branch's merge base with main count as the branch's own. A main ref that lags
// gives an older merge base, which would count main's later marks as the branch's own, so
// the newest merge base wins: the one that descends from every other. One `merge-base
// --all` over every main ref yields the merge bases that no other one descends from, so it
// names the newest alone, and a ref that shares no history adds nothing. When git cannot
// resolve the run's commit or a merge base, as outside a repository or in a shallow clone,
// or when the main refs' merge bases diverge, nothing counts as the branch's own.
const gitSync = (...a) => spawnSync("git", a, { cwd: ROOT, encoding: "utf8" });

// The newest merge base of `head` with every main ref, or null when none resolves.
function mergeBase(head) {
  const refs = gitSync("for-each-ref", "--format=%(refname)^{commit}", ...MAIN_REFS);
  if (refs.status !== 0) return null;
  // A ref that names no commit, such as a tree or a missing object, would fail the whole
  // `merge-base` call, so only the commits the refs name go to it.
  const commits = spawnSync("git", ["cat-file", "--batch-check=%(objectname)"], {
    cwd: ROOT,
    encoding: "utf8",
    input: refs.stdout,
  });
  const mains =
    commits.status === 0 ? commits.stdout.split("\n").filter((l) => /^[0-9a-f]+$/.test(l)) : [];
  if (mains.length === 0) return null;
  const found = gitSync("merge-base", "--all", head, ...mains);
  const bases = found.status === 0 ? found.stdout.split("\n").filter(Boolean) : [];
  return bases.length === 1 ? bases[0] : null;
}

// A file's text at `commit`, or null when the commit does not hold the file.
function fileAt(commit, file) {
  const r = gitSync("show", `${commit}:${relative(ROOT, file).split("\\").join("/")}`);
  return r.status === 0 ? r.stdout : null;
}

function rebaseCheck(head, base = mergeBase(head)) {
  const git = gitSync;
  const none = { onBranch: () => true, ownMark: () => false, ownState: () => false };
  if (!base) return none;
  const atBase = (file) => fileAt(base, file);
  const baseMarks = new Map();
  const baseStates = JSON.parse(atBase(STATES) ?? "{}");
  const known = new Map();
  return {
    onBranch(commit) {
      if (!commit) return true;
      if (!known.has(commit))
        known.set(commit, git("merge-base", "--is-ancestor", commit, head).status === 0);
      return known.get(commit);
    },
    ownMark(s) {
      if (!baseMarks.has(s.file)) {
        const marks = new Map();
        const text = atBase(s.file);
        if (text !== null)
          for (const b of scenariosIn(s.file, text.split("\n"))) marks.set(b.id, b.result?.value);
        baseMarks.set(s.file, marks);
      }
      return baseMarks.get(s.file).get(s.id) !== s.result?.value;
    },
    ownState(key, value) {
      return stable(baseStates[key]) !== stable(value);
    },
  };
}

// ---------- the run without markers ----------

// The runner arguments that select tests by name, which a run without markers refuses,
// because it runs every test of each file it runs.
const SELECTORS = ["-t", "--testNamePattern", "--grep", "-g", "--grep-invert", "--tests"];

// Refuses a run without markers that cannot run every marked test plainly.
function refuseMarkersOff(args, spec) {
  if (spec.cloud)
    throw new Error(
      `A run without markers refuses the ${args.tier} tier, because it runs against a cloud.`,
    );
  if (args.reports.length || args.inconclusive)
    throw new Error(
      "A run without markers runs its tier, so it takes no --reports or --inconclusive.",
    );
  const selector = args.passthrough.find((a) => SELECTORS.includes(a.split("=")[0]));
  if (selector)
    throw new Error(
      `A run without markers runs every test of each file it runs, so it takes no ${selector.split("=")[0]}. Name test files after -- instead.`,
    );
}

// What happened to a test in a run without markers: "timed out", "failing in setup",
// "passing", "failing" or "skipped", with the failure that shows it.
export function classify(result) {
  const text = result.loadFailure ?? result.message ?? "";
  if (
    result.attempt === "timedOut" ||
    /Test timed out in \d+ ?ms|Exceeded timeout of \d+ ?ms for a test/.test(text)
  )
    return { outcome: "timed out", failure: text };
  if (result.loadFailure) return { outcome: "failing in setup", failure: text };
  if (result.meta?.setupError)
    return { outcome: "failing in setup", failure: result.meta.setupError };
  if (/Hook timed out in \d+ ?ms|Exceeded timeout of \d+ ?ms for a hook|_callCircusHook/.test(text))
    return { outcome: "failing in setup", failure: text };
  if (result.runner === "playwright") {
    // A known failure whose body never reached `test.fail()`, such as one under a failing
    // hook, fails with the expected status "passed".
    if (!result.marked && result.status === "fail")
      return { outcome: "failing in setup", failure: text };
    if (result.marked)
      return result.attempt === "passed"
        ? { outcome: "passing", failure: "" }
        : result.attempt === "failed"
          ? { outcome: "failing", failure: text }
          : { outcome: "skipped", failure: "" };
  }
  if (result.status === "pass") return { outcome: "passing", failure: "" };
  if (result.status === "fail") return { outcome: "failing", failure: text };
  return { outcome: "skipped", failure: "" };
}

// A failure as one line: no ANSI codes, no stack frames, single spaces.
function normalizeFailure(text) {
  return (text ?? "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .filter((l) => !/^\s*(at |❯)/.test(l))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

// Whether an actual failure matches a recorded `# Fails with:` failure. Each "…" in the
// recorded text, and a trailing "...", stands for any text, and the recorded parts must
// occur in order anywhere in the actual failure, because recorded lines keep hand-written
// prefixes, such as an assertion's own message, and elide a temporary path in the middle.
export function matchesRecorded(recorded, actual) {
  const parts = normalizeFailure(recorded)
    .replace(/\.\.\.$/, "…")
    .split("…")
    .map((p) => p.trim())
    .filter(Boolean);
  const text = normalizeFailure(actual);
  let at = 0;
  for (const part of parts) {
    const found = text.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return parts.length > 0;
}

// The recorded failures of a scenario's `# Fails with:` lines, by the cited test they name:
// Map<ref, [failure]>. A line names its test by the repository path, the file's base name or
// no file, each followed by the quoted test name.
export function failsWithLines(scenario) {
  const byTest = new Map();
  for (const text of scenario.failsWith) {
    let best = null;
    for (const t of scenario.tests) {
      const [path, ...rest] = t.ref.split(" › ");
      const quoted = `"${rest.join(" › ")}":`;
      for (const prefix of [`${path} › ${quoted}`, `${basename(path)} › ${quoted}`, quoted])
        if (text.startsWith(prefix) && (!best || prefix.length > best.prefix.length))
          best = { ref: t.ref, prefix };
    }
    if (!best) continue;
    if (!byTest.has(best.ref)) byTest.set(best.ref, []);
    byTest.get(best.ref).push(text.slice(best.prefix.length).trim());
  }
  return byTest;
}

// A `# Fails with:` line for an observed failure, cut at 200 characters.
function failsWithLine(key, failure) {
  const [path, ...rest] = key.split(" › ");
  const line = `# Fails with: ${path} › "${rest.join(" › ")}": ${normalizeFailure(failure)}`;
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

// Compares each known failure of a run without markers with its scenarios' recorded
// failures, prints one outcome per known failure and scenario, and returns the failures of
// the run. A known failure is a test the run reports as marked, or a cited test whose stored
// state is an expected failure, among the files that ran or failed to load.
function compareKnownFailures({ results, files, loadFailures, all }) {
  const states = existsSync(STATES) ? JSON.parse(readFileSync(STATES, "utf8")) : {};
  const known = new Map();
  for (const [key, r] of results) if (r.marked) known.set(key, r);
  for (const s of all)
    for (const t of s.tests) {
      if (known.has(t.ref) || !states[t.ref]?.expected) continue;
      const path = t.ref.split(" › ")[0];
      const load = loadFailures.find((f) => f.path === path);
      if (load) known.set(t.ref, { status: "skip", loadFailure: load.message });
      else if (files.has(path) && results.has(t.ref)) known.set(t.ref, results.get(t.ref));
    }
  // `counts` tallies the outcomes, one per known failure and citing scenario; `unconfirmed`
  // holds the known failures with an outcome other than "same".
  const counts = new Map();
  const out = [];
  let rows = 0;
  const unconfirmed = new Set();
  for (const [key, r] of [...known].sort(([a], [b]) => a.localeCompare(b))) {
    const { outcome, failure } = classify(r);
    const citing = all.filter((s) => s.tests.some((t) => t.ref === key));
    for (const s of citing.length ? citing : [null]) {
      const label = s ? `[${s.id}] ${key}` : `${key} (no scenario cites it)`;
      const recorded = s ? (failsWithLines(s).get(key) ?? []) : [];
      let shown = outcome;
      const lines = [];
      if (outcome === "timed out" || outcome === "failing in setup")
        lines.push(`  ${firstLine(failure)}`);
      else if (outcome === "passing") shown = "passing, so the known defect may be fixed";
      else if (outcome === "failing" && recorded.length === 0) {
        shown = "not recorded";
        lines.push(`  ${failsWithLine(key, failure)}`);
      } else if (outcome === "failing") {
        shown = recorded.some((f) => matchesRecorded(f, failure)) ? "same" : "different";
        if (shown === "different") {
          for (const f of recorded) lines.push(`  recorded: ${f}`);
          lines.push(`  actual:   ${normalizeFailure(failure)}`);
        }
      }
      const kind = shown.split(",")[0];
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      rows++;
      if (kind !== "same") unconfirmed.add(key);
      out.push(`${label}: ${shown}`, ...lines);
    }
  }
  const unexpected = [...results].filter(([key, r]) => r.status === "fail" && !known.has(key));
  if (out.length) console.log(["Known failures without their markers:", ...out].join("\n"));
  for (const [key, r] of unexpected)
    console.log(`Unexpected failure: ${key}: ${firstLine(r.message)}`);
  const tally = [...counts].map(([k, n]) => `${n} ${k}`).join(", ");
  const total = known.size;
  const outcomes = rows === total ? "" : `, with ${rows} outcomes for the scenarios that cite them`;
  console.log(
    `${total} known failure${total === 1 ? "" : "s"}${outcomes}${tally ? `: ${tally}` : ""}; ${unexpected.length} unexpected failure${unexpected.length === 1 ? "" : "s"}.`,
  );
  const failures = [];
  if (unconfirmed.size)
    failures.push(
      `${unconfirmed.size} known failure${unconfirmed.size === 1 ? " was" : "s were"} not confirmed`,
    );
  if (unexpected.length)
    failures.push(
      `${unexpected.length} test${unexpected.length === 1 ? "" : "s"} without a marker failed`,
    );
  return failures;
}

// The Vitest tests whose marker stayed on in a run without markers: a marked test whose
// body ran without the setup file's record, which would show a failure as a pass.
function markersStayedOn(results) {
  const files = new Set();
  for (const [key, r] of results)
    if (r.runner === "vitest" && r.marked && !r.meta?.markersOff && r.status !== "skip")
      files.add(key.split(" › ")[0]);
  return [...files].map((f) => `the markers stayed on in ${f}`);
}

// ---------- test lines of this branch ----------

// The test-name patterns among runner arguments: Vitest's and Jest's -t, Playwright's --grep.
const NAME_PATTERNS = ["-t", "--testNamePattern", "--grep", "-g"];
function namePatterns(argv) {
  const found = [];
  for (let i = 0; i < argv.length; i++) {
    const eq = argv[i].indexOf("=");
    const name = eq > 0 ? argv[i].slice(0, eq) : argv[i];
    if (!NAME_PATTERNS.includes(name)) continue;
    found.push(eq > 0 ? argv[i].slice(eq + 1) : argv[++i]);
  }
  return found;
}

// A test's group and test names, without the separators between them.
const nameWords = (name) => name.split(/\s*[›>]\s*/).join(" ");
const sameButSeparators = (a, b) =>
  a.replace(/[›>]/g, ">").replace(/\s+/g, "") === b.replace(/[›>]/g, ">").replace(/\s+/g, "");

// Splits the unmatched test lines into the branch's own and the inherited ones. A line is the
// branch's own when no scenario with its ID at the merge base with main cites the same test,
// as for a line that the branch added, changed or has not committed yet. Each own line gets
// the runner's name for a test in its file whose name differs only in the separators between
// group names. Under a test-name pattern, an own line counts only when the pattern matches
// its names joined with spaces, because Playwright leaves a test that --grep filters out of
// its report.
function branchLines(unmatched, { base, results, patterns }) {
  if (!base) {
    if (unmatched.length)
      console.log("No merge base with main resolves, so every test line counts as inherited.");
    return { own: [], inherited: unmatched };
  }
  const atBase = new Map();
  for (const file of scenarioFiles()) {
    const text = fileAt(base, file);
    if (text === null) continue;
    for (const b of scenariosIn(file, text.split("\n")))
      atBase.set(b.id, new Set(b.tests.map((t) => t.ref)));
  }
  const matches = (name) =>
    patterns.every((p) => {
      try {
        return new RegExp(p).test(nameWords(name));
      } catch {
        return true;
      }
    });
  const own = [];
  const inherited = [];
  for (const u of unmatched) {
    if (atBase.get(u.s.id)?.has(u.t.ref)) {
      inherited.push(u);
      continue;
    }
    const [path, ...rest] = u.t.ref.split(" › ");
    const name = rest.join(" › ");
    if (!matches(name)) continue;
    const reported = [...results.keys()]
      .filter((k) => k.startsWith(`${path} › `))
      .map((k) => k.slice(path.length + 3))
      .find((n) => sameButSeparators(n, name));
    own.push({ ...u, hint: reported === undefined ? null : `${path} › "${reported}"` });
  }
  return { own, inherited };
}

// The commit a passing or failing mark names: "... since <date> (<tier>, <commit>)...".
function commitOfMark(value) {
  return value?.match(/^(?:passing|failing) since \S+ \([^,]+, ([0-9a-f]+)\)/)?.[1] ?? null;
}

// ---------- main ----------

function parseArgs(argv) {
  const args = {
    tier: null,
    positional: [],
    reports: [],
    filters: [],
    passthrough: [],
    workers: null,
    command: null,
    commit: null,
    inconclusive: null,
    dryRun: false,
    markersOff: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") {
      args.passthrough = argv.slice(i + 1);
      break;
    } else if (a === "--reports")
      while (argv[i + 1] && !argv[i + 1].startsWith("--")) args.reports.push(resolve(argv[++i]));
    else if (a === "--filter") args.filters.push(argv[++i]);
    else if (a === "--workers") args.workers = argv[++i];
    else if (a === "--command") args.command = argv[++i];
    else if (a === "--commit") args.commit = argv[++i];
    else if (a === "--inconclusive") args.inconclusive = argv[++i];
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--markers-off") args.markersOff = true;
    else if (a === "--root") i++;
    else if (a === "--help" || a === "-h") args.help = true;
    else if (!args.tier) args.tier = a;
    else if (args.tier === "merge-driver") args.positional.push(a);
    else throw new Error(`Unknown argument ${a}.`);
  }
  return args;
}

function help() {
  const lines = readFileSync(fileURLToPath(import.meta.url), "utf8")
    .split("\n")
    .slice(1);
  const end = lines.findIndex((l) => !l.startsWith("//"));
  return lines
    .slice(0, end)
    .map((l) => l.replace(/^\/\/ ?/, ""))
    .join("\n");
}

const git = (args) => execSync(`git ${args}`, { cwd: ROOT }).toString().trim();

// --dry-run, which main() sets before any row is written.
const options = { dryRun: false };

// The local date, as the person who ran the tests reads it.
function localDate() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

// Appends one row to the run log. Every row of every kind goes through this function, so the
// run log's file and format live in one place.
function appendRunLogRow({ tier, commit, command, conclusive, summary }) {
  const cell = command.replace(/\|/g, "\\|");
  const row = `| ${localDate()} | ${commit} | ${tier} | \`${cell}\` | ${conclusive} | ${summary} |\n`;
  if (!options.dryRun) appendFileSync(RUN_LOG, row);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  options.dryRun = args.dryRun;
  if (args.help || !args.tier) {
    console.log(help());
    return args.help ? 0 : 2;
  }
  if (args.tier === "merge-driver") return mergeDriver(args.positional);
  if (args.tier === "install-merge-driver") return installMergeDriver();
  const spec = TIERS[args.tier];
  if (!spec)
    throw new Error(`Unknown tier ${args.tier}; the tiers are ${Object.keys(TIERS).join(", ")}.`);
  const running = args.reports.length === 0 && !args.inconclusive;
  if (!running && (args.filters.length || args.passthrough.length || args.workers))
    throw new Error("--filter, --workers and runner arguments apply only to a run of the tier.");
  // A run logs the commit it ran on and the command it ran, so the caller names neither.
  if (running && (args.commit || args.command))
    throw new Error("--commit and --command apply only to saved reports and inconclusive runs.");
  if (args.filters.length && !spec.turbo)
    throw new Error(`The ${args.tier} tier takes no --filter.`);
  if (args.markersOff) refuseMarkersOff(args, spec);
  warnIfDriverMissing();
  // A run without markers names itself in every row, and changes no mark.
  const rowCause = (cause) => `no: ${args.markersOff ? "markers off, " : ""}${cause}`;

  let commit = args.commit;
  let command = args.command;
  let reports = args.reports;
  let runStatus = 0;
  let silent = [];
  let signals = [];
  let statusFiles = [];
  let consumeRecord = false;

  if (running) {
    commit = git("rev-parse --short HEAD");
    const dirty = git("status --porcelain")
      .split("\n")
      .filter((l) => l.trim() && !l.slice(3).startsWith("scenarios/"));
    if (dirty.length)
      console.warn(
        `Warning: the working tree has changes outside scenarios/, so the tests did not run on ${commit} alone.`,
      );
    const p = plan(args.tier, args);
    command = p.command;
    const record = { commit, command, startedAt: new Date().toISOString(), reports: [] };
    // A run without markers writes no record, so --reports and --inconclusive never take
    // it for the tier's run.
    const keepRecord = !args.dryRun && !args.markersOff;
    if (keepRecord) writeRecord(args.tier, record);
    installSignalHandlers();
    const run = await runPlan(p);
    if (run.stopped) {
      appendRunLogRow({
        tier: args.tier,
        commit,
        command,
        conclusive: rowCause(`stopped by ${run.stopped}`),
        summary: "0/0/0",
      });
      console.log(
        `Stopped by ${run.stopped}: the run was inconclusive, and no mark${args.markersOff ? ", no test state and no scenario file" : ""} changed.`,
      );
      return SIGNAL_EXIT[run.stopped];
    }
    reports = run.reports;
    runStatus = run.status;
    silent = run.silent;
    signals = run.signals;
    statusFiles = run.statusFiles;
    if (keepRecord)
      writeRecord(args.tier, { ...record, finishedAt: new Date().toISOString(), reports });
    if (reports.length === 0 && TIERS[args.tier].runner === "playwright")
      console.log(
        'A Playwright run writes a report only when its config adds the json reporter while PLAYWRIGHT_JSON_OUTPUT_FILE is set, as scenarios/README.md, section "Tooling", says.',
      );
  } else {
    for (const r of reports)
      if (!existsSync(r) || !statSync(r).isFile()) throw new Error(`No report at ${r}.`);
    const record = readRecord(args.tier);
    // A report is the run's own when the run listed it and nothing wrote it after the run
    // ended, as a hand run to the same path would.
    const own = (r) =>
      record.reports.includes(r) &&
      Boolean(record.finishedAt) &&
      Math.floor(statSync(r).mtimeMs) <= Date.parse(record.finishedAt);
    // The record names the run when the reports are that run's own, or when an
    // inconclusive verdict names neither reports nor a command of its own.
    const fromRecord =
      record && (reports.length ? reports.every(own) : Boolean(args.inconclusive) && !args.command);
    if (fromRecord) {
      commit ??= record.commit;
      command ??= record.command;
      if (reports.length === 0) reports = record.reports.filter((r) => existsSync(r) && own(r));
      consumeRecord = Boolean(args.inconclusive);
      console.log(`Logging the run that started ${record.startedAt} on ${record.commit}.`);
    } else {
      if (!command)
        throw new Error(
          reports.length
            ? 'These reports did not come from the tool\'s last run of the tier. Name the command that wrote them with --command "<command>".'
            : 'No run of the tier is on record. Name the command that ran with --command "<command>".',
        );
      // With no reports, nothing tells which commit a hand run ran on.
      if (!commit && reports.length === 0)
        throw new Error("Name the commit that the run ran on with --commit <sha>.");
      if (!commit) {
        commit = git("rev-parse --short HEAD");
        const headTime = Number(git("log -1 --format=%ct"));
        const oldest = Math.min(...reports.map((r) => Math.floor(statSync(r).mtimeMs / 1000)));
        if (headTime > oldest)
          throw new Error(
            `HEAD (${commit}) is newer than the reports, so the tests ran on an earlier commit. Name it with --commit <sha>.`,
          );
      }
    }
  }

  // Saved reports of the tool's own runs keep their status files beside them.
  if (!running)
    statusFiles = reports
      .filter((r) => existsSync(`${r}${STATUS_SUFFIX}`))
      .map((r) => ({ file: `${r}${STATUS_SUFFIX}`, where: relative(ROOT, r) }));
  // A report that cannot be read, such as half a report that a stopped runner left, makes
  // the tool's own run inconclusive, and a person's inconclusive verdict still logs. Other
  // saved reports that cannot be read are refused.
  let read = {
    results: new Map(),
    files: new Set(),
    interrupted: [],
    loadFailures: [],
    fileErrors: [],
  };
  let unreadable = null;
  try {
    if (reports.length) read = readReports(reports);
  } catch (error) {
    if (!running && !args.inconclusive) throw error;
    unreadable = error.message;
  }
  const { results, files, interrupted, loadFailures, fileErrors } = read;
  const counts = { pass: 0, fail: 0, skip: 0 };
  for (const r of results.values()) counts[r.status]++;
  const today = localDate();
  const summary = `${counts.pass}/${counts.fail}/${counts.skip}`;
  const log = (conclusive) =>
    appendRunLogRow({ tier: args.tier, commit, command, conclusive, summary });

  if (args.inconclusive) {
    log(`no: ${args.inconclusive}`);
    if (consumeRecord && !args.dryRun) rmSync(recordPath(args.tier));
    console.log("Logged an inconclusive run; no mark changed.");
    return 0;
  }

  // An inconclusive run changes no mark, not even for the parts that did report: a mark
  // names a conclusive run.
  const causes = [];
  if (unreadable) causes.push(unreadable);
  if (running && reports.length === 0) causes.push("the run wrote no report");
  else if (silent.length) causes.push(`${silent.join(", ")} wrote no report`);
  if (runStatus > 1) causes.push(`the command exited ${runStatus}`);
  causes.push(...signals);
  causes.push(...statusFiles.map(statusCause).filter(Boolean));
  causes.push(...new Set(interrupted));
  if (args.markersOff) causes.push(...markersStayedOn(results));
  if (causes.length) {
    const cause = causes.join("; ");
    log(rowCause(cause));
    console.log("No mark changed.");
    console.log(`The run was inconclusive: ${cause}.`);
    return 3;
  }

  if (args.markersOff) {
    const failures = compareKnownFailures({ results, files, loadFailures, all: [...scenarios()] });
    for (const f of loadFailures) console.log(`${f.path} failed to load: ${firstLine(f.message)}`);
    if (loadFailures.length)
      failures.push(
        `${loadFailures.length} file${loadFailures.length === 1 ? "" : "s"} failed to load`,
      );
    log(rowCause("no mark changed"));
    console.log(
      failures.length
        ? `The run failed: ${failures.join("; ")}.`
        : "The run passed: every known failure fails for its recorded reason.",
    );
    return failures.length ? 1 : 0;
  }

  // Keep a state for each cited test, and change it only when the test's state changes, so
  // the date, tier and commit name the run that first showed the state. A state or a mark
  // that the branch wrote itself and whose commit its rebase dropped names a run of code the
  // branch no longer has, so this run's result replaces it (scenarios/README.md, "Tooling").
  const base = mergeBase(commit);
  const rebase = rebaseCheck(commit, base);
  const stale = (commitOf) => !rebase.onBranch(commitOf);
  const all = [...scenarios()];
  const cited = new Set(all.flatMap((s) => s.tests.map((t) => t.ref)));
  const states = existsSync(STATES) ? JSON.parse(readFileSync(STATES, "utf8")) : {};
  for (const key of Object.keys(states)) if (!cited.has(key)) delete states[key];
  for (const [key, r] of results) {
    if (r.status === "skip" || !cited.has(key)) continue;
    // An expected failure is a failing state that the test's marker expects.
    const status = r.status === "pass" && !r.expected ? "passing" : "failing";
    const expected = r.expected || undefined;
    const old = states[key];
    if (
      old?.status === status &&
      old?.expected === expected &&
      !(stale(old.commit) && rebase.ownState(key, old))
    )
      continue;
    states[key] = {
      status,
      expected,
      tier: args.tier,
      commit,
      date: today,
      message: r.status === "fail" ? shortMessage(r.message) : undefined,
    };
  }

  const unmatched = [];
  const changes = [];
  const touched = new Map(); // file -> lines
  // Later scenarios first, so a Result line inserted below a scenario's tests moves no line
  // number that an earlier scenario still needs.
  for (const s of [...all].reverse()) {
    if (s.tests.length === 0) continue;
    for (const t of s.tests) {
      const path = t.ref.split(" › ")[0];
      if (files.has(path) && !results.has(t.ref))
        unmatched.push({
          s,
          t,
          text: `${relative(ROOT, s.file)}:${t.line + 1}: [${s.id}] no result for ${t.ref}`,
        });
    }
    // A scenario counts only when this run reported at least one of its tests.
    if (!s.tests.some((t) => results.has(t.ref) && results.get(t.ref).status !== "skip")) continue;
    const known = s.tests.map((t, i) => ({ i: i + 1, state: states[t.ref] }));
    // A failure that no marker expects outranks an expected one.
    const failing = known.filter((k) => k.state?.status === "failing" && !k.state.expected);
    const expected = known.filter((k) => k.state?.status === "failing" && k.state.expected);
    const state = failing.length
      ? "failing"
      : expected.length
        ? "expected"
        : known.every((k) => k.state?.status === "passing")
          ? "passing"
          : "not run yet";
    const current = s.result?.value ?? null;
    // Only a run that reported every cited test may replace a mark that holds its state.
    const reportedAll = s.tests.every(
      (t) => results.has(t.ref) && results.get(t.ref).status !== "skip",
    );
    const replace = reportedAll && stale(commitOfMark(current)) && rebase.ownMark(s);
    // An expected-failure mark is rebuilt from its tests' states every time, so it follows
    // a changed "# Defect:" line.
    if (stateOfMark(current) === state && state !== "expected" && !replace) continue;
    // A test that has not run leaves a passing mark alone, but clears a failure that no
    // cited test shows any more.
    if (state === "not run yet" && !["failing", "expected"].includes(stateOfMark(current)))
      continue;
    let mark;
    if (state === "not run yet") mark = "not run yet";
    else if (state === "passing") mark = `passing since ${today} (${args.tier}, ${commit})`;
    else {
      const fails = state === "failing" ? failing : expected;
      const first = fails[0];
      const which =
        fails.length === 1
          ? `test ${first.i} fails`
          : `tests ${fails.map((f) => f.i).join(", ")} fail`;
      // The failure may come from an earlier run of another tier.
      const { date, tier, commit: since } = first.state;
      let why;
      if (state === "failing")
        why = `${which}${first.state.message ? `: ${first.state.message}` : ""}`;
      else if (s.defects.length) why = `fails as expected, ${s.defects[0]}`;
      // The mark needs a defect; without one, the scenario lacks its "# Defect:" line.
      else why = `${which} as expected, and the scenario names no defect`;
      mark = `failing since ${date} (${tier}, ${since}): ${why}`;
    }
    // A failing mark rebuilt from another tier's state can repeat the current one.
    if (mark === current) continue;
    const lines = touched.get(s.file) ?? s.lines;
    touched.set(s.file, lines);
    if (s.result) lines[s.result.line] = `${s.result.indent}# Result: ${mark}`;
    else {
      const last = s.tests[s.tests.length - 1].line;
      const indent = lines[last].match(/^\s*/)[0];
      lines.splice(last + 1, 0, `${indent}# Result: ${mark}`);
    }
    changes.push(`${relative(ROOT, s.file)}: [${s.id}] ${current ?? "(none)"} -> ${mark}`);
  }

  for (const c of changes.reverse()) console.log(c);
  const lines = branchLines(unmatched.reverse(), {
    base,
    results,
    patterns: running ? namePatterns(args.passthrough) : [],
  });
  if (lines.own.length) {
    console.log("Test lines of this branch without a result:");
    for (const u of lines.own) {
      console.log(u.text);
      if (u.hint) console.log(`  the runner reports: ${u.hint}`);
    }
  }
  if (lines.inherited.length) {
    if (lines.own.length || base) console.log("Test lines from main without a result:");
    for (const u of lines.inherited) console.log(u.text);
  }
  // A file that failed to load ran none of its tests, so its lines are not listed above.
  for (const f of loadFailures) console.log(`${f.path} failed to load: ${firstLine(f.message)}`);
  for (const f of fileErrors)
    console.log(`${f.path} failed after its tests ran: ${firstLine(f.message)}`);
  console.log(
    `${changes.length} marks changed; ${lines.own.length + lines.inherited.length} test lines without a result in files that ran; run ${summary} passed/failed/skipped.`,
  );
  if (!args.dryRun) {
    for (const [file, lines] of touched) writeFileSync(file, lines.join("\n"));
    writeFileSync(STATES, sortedJson(states));
  }
  log("yes");
  // A conclusive run with an unexpected result fails: a failing test without a marker, a
  // marked test that passed (which the runners report as failed), or a runner that exited
  // 1 with no failing test, such as a turbo task that is not a test.
  const failures = [];
  if (counts.fail) failures.push(`${counts.fail} test${counts.fail === 1 ? "" : "s"} failed`);
  const fileCount = (n) => `${n} file${n === 1 ? "" : "s"}`;
  if (loadFailures.length) failures.push(`${fileCount(loadFailures.length)} failed to load`);
  if (fileErrors.length)
    failures.push(`${fileCount(fileErrors.length)} failed after the tests ran`);
  if (lines.own.length)
    failures.push(
      lines.own.length === 1
        ? "1 test line of this branch has no result"
        : `${lines.own.length} test lines of this branch have no result`,
    );
  if (!failures.length && runStatus === 1)
    failures.push("the runner exited 1, though no test in its reports failed");
  console.log(failures.length ? `The run failed: ${failures.join("; ")}.` : "The run passed.");
  return failures.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
