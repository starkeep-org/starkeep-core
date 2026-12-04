#!/usr/bin/env node
// Writes the scenarios' result marks from test reports, by section "Result marks" of
// scenarios/README.md.
//
//   node scripts/scenario-marks.mjs <tier>                       run the tier, then write marks
//   node scripts/scenario-marks.mjs <tier> --reports <path>...   write marks from saved reports
//
// Options:
//   --commit <sha>             the commit the tests ran on; defaults to HEAD
//   --inconclusive "<reason>"  log the run and change no mark
//   --dry-run                  print the changes and write nothing
//   --root <dir>               the repository root; defaults to this checkout
//
// The tool keeps the latest state of every cited test in scenarios/test-states.json, so a
// scenario whose tests span tiers gets one mark from all of them. It lists every
// "# Test:" line whose file ran but whose test did not, which catches a renamed test or a
// mistyped name.

import { execSync, spawnSync } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
  appendFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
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

const VITEST_ARGS = (tier) => [
  "--",
  "--reporter=default",
  "--reporter=json",
  `--outputFile.json=${REPORT_DIR}/${tier}.json`,
];
const TIERS = {
  unit: {
    command: ["pnpm", "turbo", "run", "test", "--continue", "--concurrency=2"],
    runner: "vitest",
  },
  integration: {
    command: ["pnpm", "turbo", "run", "test:integration", "--continue", "--concurrency=2"],
    runner: "vitest",
  },
  e2e: {
    command: ["pnpm", "turbo", "run", "test:e2e", "--continue", "--env-mode=loose"],
    runner: "playwright",
    env: { STARKEEP_E2E_CLIENTS_PREBUILT: "1" },
  },
  // The example app keeps its own workspace, outside turbo's.
  "example-app-e2e": {
    command: ["pnpm", "--dir", "example-app", "run", "test:e2e"],
    runner: "playwright",
    reporterArgs: ["--reporter=list,json"],
  },
  // The same spec against a deployed cloud, for the tests the local run skips.
  "example-app-e2e-cloud": {
    command: ["pnpm", "--dir", "example-app", "run", "test:e2e:cloud"],
    runner: "playwright",
    reporterArgs: ["--reporter=list,json"],
  },
  aws: { command: ["pnpm", "turbo", "run", "test:aws", "--continue"], runner: "vitest" },
  "aws-custom-domain": {
    command: ["pnpm", "turbo", "run", "test:aws:custom-domain", "--continue"],
    runner: "vitest",
  },
};

// ---------- reports ----------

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

// Returns Map<"path › name", { status: 'pass' | 'fail' | 'skip', message }> and the files that ran.
export function readReports(paths) {
  const results = new Map();
  const files = new Set();
  const set = (path, name, status, message = "") => {
    const key = `${path} › ${name}`;
    const before = results.get(key);
    // A test reported twice (two projects, a retry) fails if any report fails it.
    if (before && (before.status === "fail" || status === "skip")) return;
    results.set(key, { status, message });
  };
  for (const p of paths) {
    const data = JSON.parse(readFileSync(p, "utf8"));
    if (data.testResults) {
      for (const file of data.testResults) {
        const path = relative(ROOT, file.name);
        files.add(path);
        for (const a of file.assertionResults) {
          const status = a.status === "passed" ? "pass" : a.status === "failed" ? "fail" : "skip";
          set(
            path,
            [...a.ancestorTitles, a.title].join(" > "),
            status,
            (a.failureMessages ?? [])[0],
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
          const error = runs.flatMap((t) => t.results ?? []).flatMap((r) => r.errors ?? [])[0];
          set(path, [...next, spec.title].join(" › "), status, error?.message);
        }
        for (const child of suite.suites ?? []) walk(child, next);
      };
      for (const suite of data.suites) walk(suite, []);
    } else {
      throw new Error(`${p} is neither a Vitest nor a Playwright JSON report.`);
    }
  }
  return { results, files };
}

// ---------- scenario files ----------

const SCENARIO = /^\s*Scenario( Outline| Template)?:\s*\[([A-Z0-9-]+)\]/;
const META = /^(\s*)#\s*(Test|Result):\s*(.*)$/;

function scenarioFiles() {
  return readdirSync(SCENARIOS)
    .filter(
      (f) =>
        f.endsWith(".md") && !["README.md", "questions.md", "defects.md", "run-log.md"].includes(f),
    )
    .map((f) => join(SCENARIOS, f));
}

// Yields { file, lines, id, tests: [{ ref, line }], result: { value, line } | null } per scenario.
function* scenarios() {
  for (const file of scenarioFiles()) {
    const lines = readFileSync(file, "utf8").split("\n");
    let current = null;
    for (let i = 0; i < lines.length; i++) {
      const s = lines[i].match(SCENARIO);
      if (s) {
        if (current) yield current;
        current = { file, lines, id: s[2], tests: [], result: null };
        continue;
      }
      if (!current) continue;
      const m = lines[i].match(META);
      if (m && m[2] === "Test")
        current.tests.push({ ref: m[3].replace(/^(\S+) › "(.*)"$/, "$1 › $2"), line: i });
      else if (m && m[2] === "Result") current.result = { value: m[3], line: i, indent: m[1] };
      else if (/^\s*```/.test(lines[i]) || (lines[i].trim() && !/^\s*#/.test(lines[i]))) {
        yield current;
        current = null;
      }
    }
    if (current) yield current;
  }
}

function stateOfMark(value) {
  if (!value) return null;
  if (value.startsWith("passing since")) return "passing";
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

// ---------- main ----------

function parseArgs(argv) {
  const args = { tier: null, reports: [], commit: null, inconclusive: null, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--reports")
      while (argv[i + 1] && !argv[i + 1].startsWith("--")) args.reports.push(resolve(argv[++i]));
    else if (a === "--commit") args.commit = argv[++i];
    else if (a === "--inconclusive") args.inconclusive = argv[++i];
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--root") i++;
    else if (a === "--help" || a === "-h") args.help = true;
    else if (!args.tier) args.tier = a;
    else throw new Error(`Unknown argument ${a}.`);
  }
  return args;
}

function runTier(tier) {
  const spec = TIERS[tier];
  for (const old of findReports(ROOT, `${tier}.json`)) rmSync(old);
  const command =
    spec.runner === "vitest"
      ? [...spec.command, ...VITEST_ARGS(tier)]
      : [...spec.command, ...(spec.reporterArgs ?? ["--", "--reporter=list,json"])];
  const env = { ...process.env, ...spec.env };
  if (spec.runner === "playwright")
    env.PLAYWRIGHT_JSON_OUTPUT_FILE = join(ROOT, REPORT_DIR, `${tier}.json`);
  console.log(`$ ${command.join(" ")}`);
  const run = spawnSync(command[0], command.slice(1), { cwd: ROOT, env, stdio: "inherit" });
  return {
    reports: findReports(ROOT, `${tier}.json`),
    status: run.status,
    command: spec.command.join(" "),
  };
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.tier) {
    console.log(
      readFileSync(fileURLToPath(import.meta.url), "utf8")
        .split("\n")
        .slice(1, 18)
        .map((l) => l.replace(/^\/\/ ?/, ""))
        .join("\n"),
    );
    return args.help ? 0 : 2;
  }
  if (!TIERS[args.tier])
    throw new Error(`Unknown tier ${args.tier}; the tiers are ${Object.keys(TIERS).join(", ")}.`);

  const commit =
    args.commit ?? execSync("git rev-parse --short HEAD", { cwd: ROOT }).toString().trim();
  if (!args.commit) {
    const dirty = execSync("git status --porcelain", { cwd: ROOT })
      .toString()
      .split("\n")
      .filter((l) => l.trim() && !l.slice(3).startsWith("scenarios/"));
    if (dirty.length)
      console.warn(
        `Warning: the working tree has changes outside scenarios/, so the tests did not run on ${commit} alone.`,
      );
  }

  let reports = args.reports;
  // Saved reports come from the tier's own command, run by hand or by CI.
  let command = TIERS[args.tier].command.join(" ");
  let runStatus = 0;
  if (reports.length === 0 && !args.inconclusive) {
    const run = runTier(args.tier);
    reports = run.reports;
    command = run.command;
    runStatus = run.status;
    if (reports.length === 0) throw new Error("The run wrote no report.");
  } else if (reports.length) {
    for (const p of reports)
      if (!existsSync(p) || !statSync(p).isFile()) throw new Error(`No report at ${p}.`);
  }

  const { results, files } = reports.length
    ? readReports(reports)
    : { results: new Map(), files: new Set() };
  const counts = { pass: 0, fail: 0, skip: 0 };
  for (const r of results.values()) counts[r.status]++;
  // The local date, as the person who ran the tests reads it.
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const summary = `${counts.pass}/${counts.fail}/${counts.skip}`;
  const log = (conclusive) => {
    const row = `| ${today} | ${commit} | ${args.tier} | \`${command}\` | ${conclusive} | ${summary} |\n`;
    if (!args.dryRun) appendFileSync(RUN_LOG, row);
  };

  if (args.inconclusive) {
    log(`no: ${args.inconclusive}`);
    console.log("Logged an inconclusive run; no mark changed.");
    return 0;
  }

  // Keep a state for each cited test, and change it only when the test's state changes, so
  // the date, tier and commit name the run that first showed the state.
  const all = [...scenarios()];
  const cited = new Set(all.flatMap((s) => s.tests.map((t) => t.ref)));
  const states = existsSync(STATES) ? JSON.parse(readFileSync(STATES, "utf8")) : {};
  for (const key of Object.keys(states)) if (!cited.has(key)) delete states[key];
  for (const [key, r] of results) {
    if (r.status === "skip" || !cited.has(key)) continue;
    const status = r.status === "pass" ? "passing" : "failing";
    if (states[key]?.status === status) continue;
    states[key] = {
      status,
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
        unmatched.push(`${relative(ROOT, s.file)}:${t.line + 1}: [${s.id}] no result for ${t.ref}`);
    }
    // A scenario counts only when this run reported at least one of its tests.
    if (!s.tests.some((t) => results.has(t.ref) && results.get(t.ref).status !== "skip")) continue;
    const known = s.tests.map((t, i) => ({ i: i + 1, state: states[t.ref] }));
    const failing = known.filter((k) => k.state?.status === "failing");
    const state = failing.length
      ? "failing"
      : known.every((k) => k.state?.status === "passing")
        ? "passing"
        : "not run yet";
    const current = s.result?.value ?? null;
    if (stateOfMark(current) === state) continue;
    if (state === "not run yet") continue;
    let mark;
    if (state === "passing") mark = `passing since ${today} (${args.tier}, ${commit})`;
    else {
      const first = failing[0];
      const which =
        failing.length === 1
          ? `test ${first.i} fails`
          : `tests ${failing.map((f) => f.i).join(", ")} fail`;
      const why = first.state.message ? `: ${first.state.message}` : "";
      // The failure may come from an earlier run of another tier.
      const { date, tier, commit: since } = first.state;
      mark = `failing since ${date} (${tier}, ${since}): ${which}${why}`;
    }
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
  for (const u of unmatched.reverse()) console.log(u);
  console.log(
    `${changes.length} marks changed; ${unmatched.length} test lines without a result in files that ran; run ${summary} passed/failed/skipped.`,
  );
  if (!args.dryRun) {
    for (const [file, lines] of touched) writeFileSync(file, lines.join("\n"));
    const sorted = Object.fromEntries(
      Object.keys(states)
        .sort()
        .map((k) => [k, states[k]]),
    );
    writeFileSync(STATES, `${JSON.stringify(sorted, null, 2)}\n`);
  }
  log(runStatus === 0 || runStatus === 1 ? "yes" : `no: the command exited ${runStatus}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
