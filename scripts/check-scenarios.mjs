#!/usr/bin/env node
// Copied from amkoller/skills commit afd7da5f, skills/write-scenarios/scripts/check-scenarios.mjs. Replace the copy whole; never edit it here.
// Checks a scenario folder against the write-scenarios standard.
// Usage: node check-scenarios.mjs [folder] [--root <dir>] [--questions [<file>]] [--feature-questions <dir>] [--defects [<file>]] [--known-reds] [--fails-today] [--diff <base>] [--fixed-names] [--no-test-paths] [--no-test-names]
//        node check-scenarios.mjs --check-copy <file>
// Needs Node 18 or later and no packages; --known-reds, --diff and --check-copy also need git.
// Prints "file:line: message [code]" per error. Exits 1 when it finds an error, and 2 when it
// cannot run the check. For a folder whose README names another version of the standard, or no
// version, it prints only the version error.
//
// --root names the folder that "# Test:" paths start from, by default the current folder.
//
// --questions [<file>] reads the questions file, by default questions.md of the folder; a value
// counts as the file when it ends in .md. Each question names its scenarios by their IDs in
// brackets, such as [SYNC-4], anywhere between its heading and the next heading. Every unclear
// scenario needs an open question that names it, and every open question of the file names only
// scenarios that the folder holds. With --feature-questions <dir>, an open question in
// <dir>/<feature>/owner-questions.md, a feature pipeline's question file, counts too.
//
// --defects [<file>] reads the defects file, by default defects.md of the folder; a value counts as
// the file when it ends in .md. Every entry holds an "Observed:" line, and names on its Scenarios:
// line only scenarios that the folder holds.
//
// --fixed-names reports each part of a cited test name that matches only a title that parameters
// fill in, because the standard requires fixed names. Use it in an upgrade from version 1 of the
// standard, and when a review checks that rule.
//
// --no-test-names skips the check that a JavaScript or TypeScript test file holds each part of a
// cited name, and --no-test-paths skips that check and the check that cited files exist.
//
// --known-reds checks every test.failing, it.fails and test.fail() in the JavaScript and TypeScript
// files that git does not ignore. A comment directly above the marker, on its line or first inside
// its call names a ticket ID such as ABC-12 or #12, or the comment above the marker or on its line
// states the defect in at least three words. With --defects, a comment that names a defect of the
// defects file fails.
//
// --fails-today lists, after the errors, each scenario that cites a test under one of those markers,
// with the test and the text of the marker's comment, and changes no exit status. A cited test
// matches by its file and its own title, without its groups, so two tests of one title in a file
// count as one. Playwright's test.fail() without a title, in a test.describe group outside a test or
// at the top level of a file, marks every test of the group or the file. A test.fail() that takes a
// condition, such as test.fail(browserName === 'webkit'), marks its tests only when the condition
// holds, and the list says "fails today under its marker's condition". The list cannot name a
// scenario that cites a test of a .each table, or one that a shared suite in another file defines.
//
// --diff compares the folder with the merge base of <base> and HEAD: no ID changes, no new
// scenario takes an ID that a removed scenario used, and a commit message names the ID of each
// removed scenario.
//
// --check-copy checks a project's copy of this checker against the skills repository that holds the
// running one: the copy names its skills commit on its first comment line, equals the checker at
// that commit, and equals the running checker when both check one version of the standard.

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, realpathSync } from 'node:fs';
import { join, relative, resolve, basename, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const STANDARD_VERSION = '4';
// The error codes of the rules that version 4 of the standard added, which a folder at an older
// version does not follow.
export const VERSION_4_CODES = new Set(['line-removed', 'question-missing', 'question-scenario', 'defect-scenario']);

const DEFECT_ID = '([A-Z][A-Z0-9]*-?\\d+)';
const SPECIAL_FILES = new Set(['README.md', 'questions.md', 'defects.md', 'run-log.md']);
const ORDER = ['Intent', 'Suboptimal', 'Review', 'Out of scope', 'Test', 'Coverage', 'Note'];
const REPEATABLE = new Set(['Review', 'Test', 'Note']);
// The lines that version 4 of the standard removed, each with the place of its fact.
const REMOVED = {
  Result: "the cited tests' expected-failure markers, the checker's --fails-today and the run log",
  'Fails with': 'the run log',
  Defect: "the defect record's Scenarios: line and the comment of the known-red test",
  Reviewed: "the answered question or the feature's review file, with \"# Intent: confirmed\" on the scenario",
  'Check after merge': "the feature's test plan and the issue that tracks the check",
};

// A cited test name is checked only in a JavaScript or TypeScript file. Each part of the name,
// split at " › " or, as Vitest joins them, at " > ", must appear in the file, or in a file it
// imports by a relative path, as a whole string literal, such as 'part', "part" or `part`,
// after adjacent literals joined with + are merged, or as a describe title taken from a
// name (describe(Sync.name) or describe(Sync)). A literal that opens a call, such as
// test('…') or each(…)('…'), and holds a placeholder (${…}, %s, $name.path or $#) matches any
// text in each placeholder's place, as test.each and loops build their titles. The search never
// pairs quotes across the file, so an apostrophe in a comment or in JSX text changes nothing.
const SCRIPT_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const titleCache = new Map();

function escapeRegex(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Returns a regular expression for a title with placeholders, or null for a plain title.
function placeholderTitle(text) {
  const pieces = [];
  let literal = '';
  let found = false;
  for (let i = 0; i < text.length; ) {
    if (text.startsWith('${', i)) {
      let depth = 0;
      let j = i + 1;
      for (; j < text.length; j++) {
        if (text[j] === '{') depth++;
        else if (text[j] === '}' && --depth === 0) break;
      }
      pieces.push(escapeRegex(literal), '.+');
      literal = '';
      found = true;
      i = j + 1;
      continue;
    }
    const jest = /^(?:%[sdifjoOpP#]|\$#|\$[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/.exec(text.slice(i));
    if (jest) {
      pieces.push(escapeRegex(literal), '.+');
      literal = '';
      found = true;
      i += jest[0].length;
      continue;
    }
    if (text.startsWith('%%', i)) {
      literal += '%';
      i += 2;
      continue;
    }
    literal += text[i];
    i += 1;
  }
  pieces.push(escapeRegex(literal));
  return found ? new RegExp(`^${pieces.join('')}$`, 's') : null;
}

// A part may hold several titles joined with " > ", as Vitest reports them, and a title may itself
// contain " > ". The part passes when its pieces group into consecutive titles that all match.
function matchesJoined(part, matches) {
  const pieces = part.split(' > ');
  const from = new Map();
  const groups = (start) => {
    if (start === pieces.length) return true;
    if (!from.has(start)) {
      let found = false;
      for (let end = start + 1; end <= pieces.length && !found; end++) {
        found = matches(pieces.slice(start, end).join(' > ')) && groups(end);
      }
      from.set(start, found);
    }
    return from.get(start);
  };
  return groups(0);
}

function testTitles(file) {
  if (titleCache.has(file)) return titleCache.get(file);
  // A test file that runs shared behaviour, such as one suite for every storage adapter, takes its
  // titles from the files it imports, so the search covers the file's relative imports as well.
  const read = (path) => {
    try {
      return readFileSync(path, 'utf8');
    } catch {
      return '';
    }
  };
  let source = read(file);
  for (const imported of source.matchAll(/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const base = join(dirname(file), imported[1]).replace(/\.[cm]?js$/, '');
    const candidates = ['', '.ts', '.tsx', '.js', '.mjs', '/index.ts', '/index.js'].map((ext) => base + ext);
    const found = candidates.find((path) => SCRIPT_FILE.test(path) && existsSync(path));
    if (found) source += `\n${read(found)}`;
  }
  // 'a rename ' + 'reaches the other device' reads as one literal.
  const joined = source.replace(/(['"`])\s*\+\s*\1/g, '');
  const patterns = [];
  const callLiterals = [/\(\s*'((?:\\.|[^'\\\n])*)'/g, /\(\s*"((?:\\.|[^"\\\n])*)"/g, /\(\s*`((?:\\.|[^`\\])*)`/g];
  for (const regex of callLiterals) {
    for (const literal of joined.matchAll(regex)) {
      const pattern = placeholderTitle(literal[1].replace(/\\(.)/g, '$1'));
      if (pattern) patterns.push(pattern);
    }
  }
  const literal = (part) => {
    for (const quote of ["'", '"', '`']) {
      const escaped = part.replace(/\\/g, '\\\\').split(quote).join(`\\${quote}`);
      // The unjoined source counts too, because a title can hold a quoted "+" that looks like a join.
      for (const text of [joined, source]) {
        if (text.includes(`${quote}${part}${quote}`) || text.includes(`${quote}${escaped}${quote}`)) return true;
      }
    }
    if (/^[A-Za-z_$][\w$]*$/.test(part)) {
      const name = escapeRegex(part);
      if (new RegExp(`\\b${name}\\.name\\b|\\bdescribe(?:\\.\\w+)*\\(\\s*${name}\\s*[,)]`).test(source)) return true;
    }
    return false;
  };
  const matches = (part) => literal(part) || patterns.some((pattern) => pattern.test(part));
  // A fixed name matches without a placeholder title (section "Metadata lines" of the standard).
  matches.fixed = literal;
  titleCache.set(file, matches);
  return matches;
}

const DATE = '(\\d{4}-\\d{2}-\\d{2})';
const TEST_LINE = /^(\S+) › "(.+)"$/;
// The test line escapes a quote inside the name as \", as the standard's examples do.
const citedName = (match) => match[2].replace(/\\(["\\])/g, '$1');
const SCENARIO = /^\s*(Scenario|Scenario Outline|Scenario Template):\s*(.*)$/;
const TITLE_ID = /^\[([A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*)-(\d+)\]\s+\S/;
const METADATA = /^\s*#\s*([A-Z][A-Za-z ]*?):\s*(.*)$/;
const COMMENT = /^\s*#/;
const FENCE = /^\s*(`{3,}|~{3,})\s*(\S*)/;

function rel(path) {
  return relative(process.cwd(), path) || path;
}

function validDate(text) {
  const time = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text;
}

function listMarkdown(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listMarkdown(path));
    else if (entry.name.endsWith('.md')) files.push(path);
  }
  return files.sort();
}

// Both take a path from the scenario folder. A file of run-log/ may have any name, because a branch
// names it.
const isLog = (path) => /^run-log(?:\/.+)?\.md$/.test(path);
const isArea = (path) => path.endsWith('.md') && !isLog(path) && !SPECIAL_FILES.has(basename(path));

// Returns the rows of the first table under a level-2 heading, as arrays of cell texts.
function tableUnder(text, heading) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim().toLowerCase() === `## ${heading}`.toLowerCase());
  if (start < 0) return null;
  const rows = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (/^##\s/.test(line)) break;
    if (!line.trim().startsWith('|')) {
      if (rows.length > 0) break;
      continue;
    }
    const cells = line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    if (cells.every((c) => /^:?-+:?$/.test(c))) continue;
    rows.push(cells);
  }
  return rows.slice(1); // drop the header row
}

function codeSpans(cell) {
  return [...cell.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

export function readProject(folder, errors) {
  const path = rel(join(folder, 'README.md'));
  const full = join(folder, 'README.md');
  const project = { files: new Map(), tags: new Set(), tiers: new Set(), lines: new Set() };
  if (!existsSync(full)) {
    errors.push({ file: path, line: 1, code: 'readme-missing', message: 'The folder has no README.md.' });
    return null;
  }
  const text = readFileSync(full, 'utf8');
  const version = text.match(/^Standard version:\s*(\S+)/m);
  if (!version) {
    errors.push({ file: path, line: 1, code: 'readme-version', message: 'README.md has no "Standard version:" line.' });
  } else if (/^\d+$/.test(version[1]) && Number(version[1]) > Number(STANDARD_VERSION)) {
    errors.push({
      file: path, line: 1, code: 'readme-version',
      message: `README.md follows standard version ${version[1]}, which is newer than version ${STANDARD_VERSION} that this checker checks. Update the write-scenarios skill, or run the project's copy of the checker.`,
    });
  } else if (version[1] !== STANDARD_VERSION) {
    errors.push({
      file: path, line: 1, code: 'readme-version',
      message: `README.md follows standard version ${version[1]}; the checker checks version ${STANDARD_VERSION}. Upgrade the folder by references/migrate.md of the write-scenarios skill, or run the project's copy of the checker.`,
    });
  }
  const need = (heading) => {
    const rows = tableUnder(text, heading);
    if (rows === null) errors.push({ file: path, line: 1, code: 'readme-section', message: `README.md has no "## ${heading}" section.` });
    return rows ?? [];
  };
  const owners = new Map();
  for (const [fileCell = '', prefixCell = ''] of need('Files')) {
    const name = (fileCell.match(/([\w./-]+\.md)/) || [])[1];
    if (!name) continue;
    const prefixes = new Set(codeSpans(prefixCell).map((p) => p.replace(/-$/, '')));
    project.files.set(name, prefixes);
    for (const prefix of prefixes) {
      if (owners.has(prefix)) {
        errors.push({ file: path, line: 1, code: 'prefix-owner', message: `Prefix ${prefix} belongs to both ${owners.get(prefix)} and ${name}.` });
      }
      owners.set(prefix, name);
    }
  }
  for (const [cell = ''] of need('Tags')) for (const tag of codeSpans(cell)) project.tags.add(tag);
  for (const [cell = ''] of need('Test tiers')) for (const tier of codeSpans(cell).slice(0, 1)) project.tiers.add(tier);
  for (const [cell = ''] of need('Project lines')) {
    const span = codeSpans(cell)[0];
    const label = span && span.match(/^#?\s*([A-Z][A-Za-z ]*?):/);
    if (label) project.lines.add(label[1]);
  }
  return project;
}

// The IDs of scenarios that a question names, such as [SYNC-4] on its Scenarios: line or in the
// title of a Gherkin block.
const NAMED_SCENARIO = /\[([A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-\d+)\]/g;

// Reads the questions of one file: each question's state, the line of its heading and the
// scenarios it names. sectionOf maps a level-2 heading to 'open', 'answered' or null.
function readQuestionFile(full, sectionOf, onQuestion = () => {}) {
  const questions = new Map(); // ID -> { state, line, scenarios }
  let section = null;
  let current = null;
  readFileSync(full, 'utf8').split('\n').forEach((line, i) => {
    if (/^#{1,3}\s/.test(line)) current = null;
    const h2 = line.match(/^##\s+(.*)$/);
    if (h2) {
      section = sectionOf(h2[1].trim());
      return;
    }
    const h3 = line.match(/^###\s+([A-Z][A-Z0-9]*-?\d+)\.\s/);
    if (!h3) {
      if (current) for (const id of line.matchAll(NAMED_SCENARIO)) current.scenarios.add(id[1]);
      return;
    }
    onQuestion(h3[1], i + 1, section, questions);
    if (questions.has(h3[1])) return;
    current = { state: section, line: i + 1, scenarios: new Set() };
    questions.set(h3[1], current);
  });
  return questions;
}

// Reads a questions file, such as questions.md of a scenario folder. Returns null when the file
// does not exist.
export function readQuestions(full, errors) {
  const path = rel(full);
  if (!existsSync(full)) return null;
  const sectionOf = (title) => (/^answered/i.test(title) ? 'answered' : /^open/i.test(title) ? 'open' : null);
  return readQuestionFile(full, sectionOf, (id, line, section, questions) => {
    if (questions.has(id)) errors.push({ file: path, line, code: 'question-duplicate', message: `Question ${id} appears twice.` });
    if (!section) errors.push({ file: path, line, code: 'question-section', message: `Question ${id} sits outside "## Open" and "## Answered".` });
  });
}

// Reads the open and answered questions of every <dir>/<feature>/owner-questions.md, a feature
// pipeline's question file: "## Needs an answer" and "## Proceeding on a recommendation" hold open
// questions, and "## Answered" holds answered ones.
export function readFeatureQuestions(dir) {
  const questions = new Map(); // ID -> { state, line, scenarios }
  if (!dir || !existsSync(dir)) return questions;
  const sectionOf = (title) => (/^answered/i.test(title) ? 'answered' : /^(needs an answer|proceeding)/i.test(title) ? 'open' : null);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = join(dir, entry.name, 'owner-questions.md');
    if (!existsSync(full)) continue;
    for (const [id, question] of readQuestionFile(full, sectionOf)) {
      if (question.state && !questions.has(id)) questions.set(id, question);
    }
  }
  return questions;
}

// Checks the questions against the scenarios: each unclear scenario needs an open question that
// names it, and each open question of the questions file names only scenarios that exist.
function checkQuestions(scenarios, questions, path, featureQuestions, errors) {
  const where = featureQuestions ? `${rel(path)} or a feature's owner-questions.md` : rel(path);
  const all = [...(questions ?? new Map()), ...(featureQuestions ?? new Map())];
  for (const s of scenarios) {
    const intent = s.metadata.find((m) => m.label === 'Intent');
    if (!s.id || intent?.value !== 'unclear') continue;
    if (all.some(([, q]) => q.state === 'open' && q.scenarios.has(s.id))) continue;
    const answered = all.find(([, q]) => q.state === 'answered' && q.scenarios.has(s.id))?.[0];
    let message = questions || featureQuestions
      ? `[${s.id}] is unclear, and no open question in ${where} names it.`
      : `[${s.id}] is unclear, and ${rel(path)} does not exist, so no open question names it.`;
    if (answered) message += ` Question ${answered} names it and is answered; update the scenario to the answer.`;
    errors.push({ file: s.file, line: intent.line, code: 'question-missing', message });
  }
  const ids = new Set(scenarios.map((s) => s.id));
  for (const [id, q] of questions ?? []) {
    if (q.state !== 'open') continue;
    for (const named of q.scenarios) {
      if (!ids.has(named)) {
        errors.push({ file: rel(path), line: q.line, code: 'question-scenario', message: `Open question ${id} names [${named}], which no area file holds.` });
      }
    }
  }
}

// Reads a defects file, such as defects.md of a scenario folder: each entry's ID, the line of its
// heading and the scenarios on its Scenarios: line. Each entry needs an "Observed:" line with text
// between its heading and the next heading. Returns null when the file does not exist.
export function readDefects(full, errors) {
  const path = rel(full);
  const defects = new Map(); // ID -> { line, scenarios }
  if (!existsSync(full)) return null;
  let entry = null;
  const closeEntry = () => {
    if (entry && !entry.observed) {
      errors.push({
        file: path, line: entry.line, code: 'defect-observed',
        message: `Defect ${entry.id} has no "Observed:" line that names the failing test or the recorded run.`,
      });
    }
    entry = null;
  };
  readFileSync(full, 'utf8').split('\n').forEach((line, i) => {
    if (/^#{1,3}\s/.test(line)) closeEntry();
    const h3 = line.match(/^###\s+([A-Z][A-Z0-9]*-?\d+)\.\s/);
    if (!h3) {
      if (entry && /^Observed:\s*\S/.test(line)) entry.observed = true;
      if (entry && /^Scenarios:/.test(line)) for (const id of line.matchAll(NAMED_SCENARIO)) entry.scenarios.add(id[1]);
      return;
    }
    if (defects.has(h3[1])) {
      errors.push({ file: path, line: i + 1, code: 'defect-duplicate', message: `Defect ${h3[1]} appears twice.` });
    }
    entry = { id: h3[1], line: i + 1, observed: false, scenarios: new Set() };
    defects.set(h3[1], entry);
  });
  closeEntry();
  return defects;
}

// Reports each scenario that a defect entry names and no area file holds.
function checkDefects(scenarios, defects, path, errors) {
  const ids = new Set(scenarios.map((s) => s.id));
  for (const [id, entry] of defects ?? []) {
    for (const named of entry.scenarios) {
      if (!ids.has(named)) {
        errors.push({ file: rel(path), line: entry.line, code: 'defect-scenario', message: `Defect ${id} names [${named}], which no area file holds.` });
      }
    }
  }
}

// A problem that stops a check, such as an unknown base. The command line exits 2 on it.
class CannotCheck extends Error {}

function git(dir, args, { optional = false } = {}) {
  const env = { ...process.env };
  // A git hook sets these for its own repository and index.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) delete env[name];
  const run = spawnSync('git', ['-C', dir, '-c', 'core.quotePath=false', ...args], { encoding: 'utf8', env, maxBuffer: 2 ** 30 });
  if (run.status === 0) return run.stdout;
  if (optional && !run.error) return null;
  throw new CannotCheck(`git ${args.join(' ')} failed: ${(run.stderr || run.error?.message || '').trim()}`);
}

const KNOWN_RED = /(?<![\w$.])(?:test|it)(?:\.\w+)*\.(?:failing|fails|fail)\b/g;
const NAMED_ID = new RegExp(`(?<![\\w-])${DEFECT_ID}(?![\\w-])`, 'g');
const COMMENT_LINE = /^\s*(?:\/\/|\/\*|\*)/;
// A ticket ID of a tracker that numbers its issues, such as #12 of GitHub.
const ISSUE_NUMBER = /(?<![\w#])#\d+(?!\w)/;
// Comments, strings, templates with one nested level, and regular expressions. A marker inside one
// marks no test. The lookahead takes a template's text whole, so a missing end costs no retries.
const NOT_CODE = new RegExp([
  /\/\/.*|\/\*[\s\S]*?\*\//,
  /'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"/,
  /`(?=(?<text>(?:\\[\s\S]|\$\{(?:[^`{}]|`(?:\\[\s\S]|[^`\\])*`|\{[^{}]*\})*\}|[^`\\])*))\k<text>`/,
  /(?<=(?:[(,=:[!&|?{};]|=>|return)\s*)\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\//,
].map((part) => part.source).join('|'), 'g');
const CALL_TITLE = /^(?:\.\w+)*\s*\(\s*(['"`])((?:\\.|(?!\1)[\s\S])*)\1/;

// Returns the source of a regular expression for the title that a call takes, or null. The text
// starts after the called name.
function titleAfter(text) {
  const joined = text.replace(/(['"`])\s*\+\s*\1/g, '');
  const match = CALL_TITLE.exec(joined);
  if (!match) return null;
  const title = match[2].replace(/\\(.)/g, '$1');
  return placeholderTitle(title)?.source.slice(1, -1) ?? escapeRegex(title);
}

const indentOf = (line) => line.match(/^\s*/)[0].length;

// Returns the tests that the known-red marker at the given place marks, as { title, scope,
// conditional }: title is the source of a regular expression for the title in the marker's call, or
// for that of the test or test.describe around it. Scope 'test' marks the test of that title.
// Playwright's test.fail() without a title marks every test of its group outside a test (scope
// 'group'), and every test of the file at the top level (scope 'file', with an empty title).
// conditional is true when such a test.fail() takes an argument, a condition or a callback, so it
// marks its tests only when the condition holds. Returns null when it finds no literal title.
function knownRedTitle(lines, index, column) {
  const titleAt = (i, from) => titleAfter([lines[i].slice(from), ...lines.slice(i + 1, i + 60)].join('\n'));
  const own = titleAt(index, column);
  if (own) return { title: own, scope: 'test', conditional: false };
  const marksAll = /(?<![\w$.])test\.fail\s*\($/.test(lines[index].slice(0, column) + (lines[index].slice(column).match(/^\s*\(/)?.[0] ?? ''));
  const conditional = marksAll && /^\s*\(\s*[^\s)]/.test([lines[index].slice(column), ...lines.slice(index + 1, index + 60)].join('\n'));
  let indent = indentOf(lines[index]);
  if (indent === 0) return marksAll ? { title: '', scope: 'file', conditional } : null;
  for (let i = index - 1; i >= 0 && indent > 0; i--) {
    // A line that starts with a closing bracket, such as "}) => {", ends a call that a line above opens.
    if (/^\s*(?:[)}\]]|$)/.test(lines[i]) || indentOf(lines[i]) >= indent) continue;
    const around = /(?<![\w$.])(?:test|it)\b(?=[.(])/.exec(lines[i]);
    if (around) {
      const from = around.index + around[0].length;
      const title = titleAt(i, from);
      const group = marksAll && /^\.describe\b/.test(lines[i].slice(from));
      return title && { title, scope: group ? 'group' : 'test', conditional };
    }
    indent = indentOf(lines[i]);
  }
  return null;
}

// Returns the text of the comments of the marker on a line: outside, the comment directly above it
// and the one at its end; inside, the first one inside its call, which is indented deeper.
function commentText(lines, index, column) {
  let above = index;
  while (above > 0 && COMMENT_LINE.test(lines[above - 1])) above--;
  const inside = (i) => i < lines.length && indentOf(lines[i]) > indentOf(lines[index]);
  let first = index + 1;
  while (inside(first) && !COMMENT_LINE.test(lines[first])) first++;
  let end = first;
  while (inside(end) && COMMENT_LINE.test(lines[end])) end++;
  const onLine = lines[index].slice(column).match(/\/[/*].*/)?.[0] ?? '';
  return { outside: [...lines.slice(above, index), onLine].join('\n'), inside: lines.slice(first, end).join('\n') };
}

// A comment states a defect when it holds at least three words of two or more letters.
const statesDefect = (text) => (text.match(/\p{L}{2,}/gu) ?? []).length >= 3;

// Yields every expected-failure marker in the JavaScript and TypeScript files under the root that
// git does not ignore: its file, the index of its line, the marker, the file's lines and the
// comments of the marker.
function* knownRedMarkers(root) {
  for (const path of git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0')) {
    const full = join(root, path);
    if (!SCRIPT_FILE.test(path) || !existsSync(full)) continue;
    const source = readFileSync(full, 'utf8');
    if (source.search(KNOWN_RED) < 0) continue;
    const lines = source.split('\n');
    const code = source.replace(NOT_CODE, (text) => text.replace(/[^\n]/g, ' ')).split('\n');
    for (const [i, line] of code.entries()) {
      for (const marker of line.matchAll(KNOWN_RED)) yield { full, i, marker, lines, ...commentText(lines, i, marker.index) };
    }
  }
}

function checkKnownReds(scenarios, defects, root, errors) {
  const scenarioIds = new Set(scenarios.map((s) => s.id));
  const isTicket = (id) => id.includes('-') && !scenarioIds.has(id);
  for (const { full, i, marker, outside, inside } of knownRedMarkers(root)) {
    const text = `${outside}\n${inside}`;
    const mentioned = [...new Set(text.match(NAMED_ID))];
    const defectIds = defects ? mentioned.filter((id) => defects.has(id)) : [];
    if (defectIds.length > 0) {
      errors.push({
        file: rel(full), line: i + 1, code: 'known-red-defect-id',
        message: `A comment on ${marker[0]} names ${defectIds.join(' and ')} of the defects file; name the bug's ticket ID or state the defect in plain words instead.`,
      });
      continue;
    }
    const names = mentioned.some(isTicket) || ISSUE_NUMBER.test(text);
    // The first comment inside a test usually describes its setup, so only a comment outside the
    // call can state the defect.
    if (!names && !statesDefect(outside)) {
      errors.push({
        file: rel(full), line: i + 1, code: 'known-red-defect',
        message: `No comment on ${marker[0]} names a ticket ID, and no comment above it or on its line states the defect in at least three words.`,
      });
    }
  }
}

// The text of a comment without its comment marks, on one line.
const plainComment = (text) => text.split('\n')
  .map((line) => line.replace(/^\s*(?:\/\/+|\/\*+|\*+\/?)\s?/, '').replace(/\s*\*+\/\s*$/, '').trim())
  .filter(Boolean).join(' ');

// Returns each scenario of the records that cites a test under an expected-failure marker, as
// { file, line, id, test, comment }: the scenario's file, title line and ID, its test line's value,
// and the text of the marker's comment above it or on its line, or else of the first comment inside
// its call. A scenario that cites several marked tests appears once per test.
export function knownRedScenarios(records, root) {
  const marked = [];
  for (const { full, i, marker, lines, outside, inside } of knownRedMarkers(root)) {
    const marks = knownRedTitle(lines, i, marker.index + marker[0].length);
    if (!marks) continue;
    const cites = { test: `(?:^| > )${marks.title}$`, group: `(?:^| > )${marks.title} > `, file: '' }[marks.scope];
    marked.push({ full, cites: new RegExp(cites, 's'), conditional: marks.conditional, comment: plainComment(outside) || plainComment(inside) });
  }
  const found = [];
  for (const s of records) {
    for (const m of s.metadata) {
      const test = m.label === 'Test' && m.value.match(TEST_LINE);
      if (!test) continue;
      const red = marked.find((r) => join(root, test[1]) === r.full && r.cites.test(citedName(test).replaceAll(' › ', ' > ')));
      if (red) found.push({ file: s.file, line: s.line, id: s.id, test: m.value, conditional: red.conditional, comment: red.comment });
    }
  }
  return found;
}


function checkDiff(scenarios, folder, base, errors) {
  if (git(folder, ['rev-parse', '--is-shallow-repository']).trim() === 'true') {
    throw new CannotCheck('--diff needs the full history, and this clone is shallow. In CI, check out with fetch-depth: 0.');
  }
  const mergeBase = git(folder, ['merge-base', base, 'HEAD'], { optional: true })?.trim();
  if (!mergeBase) throw new CannotCheck(`--diff found no merge base of ${base} and HEAD.`);
  const show = (path) => git(folder, ['show', `${mergeBase}:./${path}`], { optional: true });
  const old = new Map();
  const oldPaths = git(folder, ['ls-tree', '-r', '-z', '--name-only', mergeBase]).split('\0');
  for (const path of oldPaths.filter(isArea)) {
    const found = [];
    const options = { root: folder, testPaths: false };
    checkText(show(path), join(folder, path), { folder, errors: [], project: null, ids: new Map(), options, found });
    for (const s of found) if (s.id) old.set(s.id, s);
  }
  const ids = new Set(scenarios.map((s) => s.id));
  const removed = new Map([...old].filter(([id]) => !ids.has(id)));
  let used = null; // ID -> every title the base's history gave the ID
  const titlesOf = (id) => {
    if (!used) {
      used = new Map();
      for (const line of git(folder, ['log', '-p', '-U0', '--format=', '--no-ext-diff', '--no-color', mergeBase, '--', '.']).split('\n')) {
        const title = line.startsWith('+') && line.slice(1).match(SCENARIO)?.[2].trim();
        const match = title && title.match(TITLE_ID);
        if (match) used.set(`${match[1]}-${match[2]}`, [...(used.get(`${match[1]}-${match[2]}`) ?? []), title]);
      }
    }
    return used.get(id) ?? [];
  };
  for (const s of scenarios) {
    if (!s.id || old.has(s.id)) continue;
    const err = (line, code, message) => errors.push({ file: s.file, line, code, message });
    const same = [...removed.values()].find((o) => o.name === s.name || (s.steps.length > 0 && o.steps.join('\n') === s.steps.join('\n')));
    if (same) {
      removed.delete(same.id);
      err(s.line, 'diff-id-changed', `The scenario's ID changed from ${same.id} to ${s.id}; an ID never changes.`);
    } else if (titlesOf(s.id).length > 0 && !titlesOf(s.id).includes(s.title)) {
      const prefix = s.id.replace(/\d+$/, '');
      const numbers = [...used.keys()].filter((id) => id.replace(/\d+$/, '') === prefix).map((id) => Number(id.slice(prefix.length)));
      err(s.line, 'diff-id-reused', `A removed scenario used ${s.id}; the history never used ${prefix}${Math.max(...numbers) + 1} or higher.`);
    }
  }
  if (removed.size > 0) {
    const messages = git(folder, ['log', '--format=%B', `${mergeBase}..HEAD`]);
    for (const [id, s] of removed) {
      if (new RegExp(`(?<![\\w-])${id}(?!\\w|-\\w)`).test(messages)) continue;
      errors.push({ file: s.file, line: 1, code: 'diff-removed', message: `The change removes [${id}], and no commit message since ${mergeBase.slice(0, 8)} names the ID.` });
    }
  }
}

// Returns the skills commit that a checker copy names on its first comment line, with that line.
function copySource(text) {
  const line = text.split('\n').find((l) => l.startsWith('//')) ?? '';
  return { line, commit: line.match(/\bcommit ([0-9a-f]{7,40})\b/)?.[1] };
}

const COPY_SOURCE = { code: 'copy-source', message: 'The first comment line of a checker copy names the skills commit it came from: "// Copied from amkoller/skills commit <commit>. …".' };

function checkCopy(path) {
  const text = readFileSync(path, 'utf8');
  const { line, commit } = copySource(text);
  if (!commit) return COPY_SOURCE;
  const self = realpathSync(fileURLToPath(import.meta.url));
  if (git(dirname(self), ['cat-file', '-e', `${commit}^{commit}`], { optional: true }) === null) {
    return { code: 'copy-commit', message: `The skills repository holds no commit ${commit}; update the skills install, or replace the copy.` };
  }
  const body = text.replace(`${line}\n`, '');
  if (body !== git(dirname(self), ['show', `${commit}:./${basename(self)}`], { optional: true })) {
    return { code: 'copy-edited', message: `The copy differs from the checker at skills commit ${commit}; replace the copy whole.` };
  }
  const version = body.match(/STANDARD_VERSION = '([^']+)'/)?.[1];
  if (version === STANDARD_VERSION && body !== readFileSync(self, 'utf8')) {
    return { code: 'copy-old', message: `The installed checker is newer than skills commit ${commit} and checks the same version of the standard; replace the copy.` };
  }
  return null;
}

function checkScenario(s, ctx) {
  const { project, errors, file, options } = ctx;
  const err = (line, code, message) => errors.push({ file, line, code, message });
  const lines = s.metadata;
  const first = (label) => lines.find((m) => m.label === label);
  const all = (label) => lines.filter((m) => m.label === label);

  // Order and repetition.
  let lastRank = -1;
  const seen = new Set();
  for (const m of lines) {
    if (Object.hasOwn(REMOVED, m.label)) {
      err(m.line, 'line-removed', `Version ${STANDARD_VERSION} of the standard has no "# ${m.label}:" line; the fact lives in ${REMOVED[m.label]}.`);
      continue;
    }
    const known = ORDER.indexOf(m.label);
    const isProject = known < 0 && project && project.lines.has(m.label);
    if (known < 0 && !isProject) {
      err(m.line, 'line-unknown', `"# ${m.label}:" is not a standard line and the README lists no such project line.`);
      continue;
    }
    const rank = known >= 0 ? known : ORDER.length;
    if (rank < lastRank) err(m.line, 'line-order', `"# ${m.label}:" comes too late; the standard orders the lines ${ORDER.join(', ')}, then project lines.`);
    lastRank = Math.max(lastRank, rank);
    if (known >= 0 && !REPEATABLE.has(m.label) && seen.has(m.label)) err(m.line, 'line-repeat', `"# ${m.label}:" appears twice.`);
    seen.add(m.label);
  }

  // Intent.
  const intent = first('Intent');
  const unclear = /^unclear\b/.test(intent?.value ?? '');
  if (!intent) {
    err(s.line, 'intent-missing', `[${s.id ?? '?'}] has no "# Intent:" line.`);
  } else if (unclear && intent.value !== 'unclear') {
    err(intent.line, 'intent-syntax', 'The intent line reads "confirmed" or "unclear"; the question names the scenario on its Scenarios: line instead.');
  } else if (!unclear && intent.value !== 'confirmed') {
    err(intent.line, 'intent-syntax', 'The intent line reads "confirmed" or "unclear".');
  }

  for (const label of ['Suboptimal', 'Review', 'Note']) {
    for (const m of all(label)) if (!m.value) err(m.line, 'line-empty', `"# ${label}:" needs text.`);
  }
  const suboptimal = first('Suboptimal');
  if (suboptimal && unclear) err(suboptimal.line, 'suboptimal-unclear', 'Only a confirmed scenario can be suboptimal.');
  const outOfScope = first('Out of scope');
  if (outOfScope) {
    const match = outOfScope.value.match(new RegExp(`^${DATE}\\. \\S`));
    if (!match || !validDate(match[1])) err(outOfScope.line, 'out-of-scope-syntax', 'The out-of-scope line reads "<YYYY-MM-DD>. <reason>".');
  }

  // Tests.
  const tests = all('Test');
  const testKeys = new Set();
  for (const m of tests) {
    const match = m.value.match(TEST_LINE);
    if (!match) {
      err(m.line, 'test-syntax', 'The test line reads "<repository path> › "<full test name>"".');
      continue;
    }
    if (testKeys.has(m.value)) err(m.line, 'test-duplicate', 'The scenario cites this test twice.');
    testKeys.add(m.value);
    const testFile = join(options.root, match[1]);
    if (options.testPaths && !existsSync(testFile)) {
      err(m.line, 'test-path', `${match[1]} does not exist under ${rel(options.root)}.`);
    } else if (options.testPaths && options.testNames && SCRIPT_FILE.test(testFile)) {
      const name = citedName(match);
      const matches = testTitles(testFile);
      const missing = name.split(' › ').filter((part) => !matchesJoined(part, matches));
      if (missing.length > 0) {
        err(m.line, 'test-name', `${match[1]} has no test or group named ${missing.map((part) => `"${part}"`).join(', ')}.`);
      } else if (options.fixedNames) {
        const filled = name.split(' › ').filter((part) => !matchesJoined(part, matches.fixed));
        if (filled.length > 0) {
          err(m.line, 'test-name-fixed', `${match[1]} names ${filled.map((part) => `"${part}"`).join(', ')} only through a title that parameters fill in.`);
        }
      }
    }
  }
  const coverage = first('Coverage');
  if (coverage) {
    if (!/^partial\. \S/.test(coverage.value)) err(coverage.line, 'coverage-syntax', 'The coverage line reads "partial. <what no test asserts>".');
    if (tests.length === 0) err(coverage.line, 'coverage-without-test', 'A coverage line needs a test line.');
  }

  if (project) for (const tag of s.tags) if (!project.tags.has(tag.name)) err(tag.line, 'tag-unknown', `The README lists no tag ${tag.name}.`);
}

// Checks the text of one area file, and adds its scenarios to ctx.found.
function checkText(source, path, ctx) {
  const { errors, project, ids, options } = ctx;
  const file = rel(path);
  const err = (line, code, message) => errors.push({ file, line, code, message });
  const name = relative(ctx.folder, path);
  const prefixes = project ? project.files.get(name) ?? project.files.get(basename(path)) : null;
  if (project && !prefixes) err(1, 'file-unlisted', `The README's files table does not list ${name}.`);

  const lines = source.split('\n');
  let fence = null; // { marker, gherkin, line }
  let pendingTags = [];
  let current = null;
  let state = 'outside'; // 'outside' | 'metadata' | 'steps'
  let count = 0;

  const finish = () => {
    if (current) {
      checkScenario(current, { ...ctx, file });
      ctx.found.push(current);
    }
    current = null;
  };

  lines.forEach((text, index) => {
    const n = index + 1;
    const fenceMatch = text.match(FENCE);
    const open = () => ({ marker: fenceMatch[1], gherkin: fenceMatch[2].toLowerCase() === 'gherkin', line: n });
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.marker[0] && fenceMatch[1].length >= fence.marker.length) {
        if (!fenceMatch[2]) {
          finish();
          fence = null;
          state = 'outside';
          pendingTags = [];
          return;
        }
        // A fence with an info string inside a Gherkin block: the block lost its closing fence.
        // Close the old block here and open the new one, so the rest of the file reads as meant.
        if (fence.gherkin) {
          err(n, 'fence-in-block', `A fence opens inside the Gherkin block that opens at line ${fence.line}: the block lacks its closing fence, or a doc string in backticks needs a longer outer fence.`);
          finish();
          fence = open();
          state = 'outside';
          pendingTags = [];
          return;
        }
      }
      if (!fence.gherkin) return;
    } else {
      if (fenceMatch) {
        fence = open();
        return;
      }
      if (SCENARIO.test(text)) err(n, 'scenario-outside-block', 'A scenario sits outside a ```gherkin block.');
      return;
    }

    // Inside a gherkin block.
    const scenario = text.match(SCENARIO);
    if (scenario) {
      finish();
      count++;
      const id = scenario[2].match(TITLE_ID);
      const title = scenario[2].trim();
      const name = title.replace(/^\[[^\]]*\]\s*/, '');
      current = { file, line: n, id: id ? `${id[1]}-${id[2]}` : null, title, name, steps: [], tags: pendingTags, metadata: [] };
      pendingTags = [];
      state = 'metadata';
      if (!id) {
        err(n, 'id-missing', 'The title does not start with an ID in the form [PREFIX-n].');
      } else {
        const key = current.id;
        if (ids.has(key)) err(n, 'id-duplicate', `[${key}] already appears at ${ids.get(key)}.`);
        else ids.set(key, `${file}:${n}`);
        if (prefixes && !prefixes.has(id[1])) err(n, 'id-prefix', `This file does not own prefix ${id[1]}.`);
      }
      return;
    }
    const trimmed = text.trim();
    if (trimmed.startsWith('@')) {
      if (state !== 'outside') { finish(); state = 'outside'; }
      for (const tag of trimmed.split(/\s+/)) if (tag.startsWith('@')) pendingTags.push({ name: tag, line: n });
      return;
    }
    if (trimmed === '') return;
    if (COMMENT.test(text)) {
      const meta = text.match(METADATA);
      if (state === 'metadata') {
        if (meta) current.metadata.push({ label: meta[1], value: meta[2].trim(), line: n });
        else err(n, 'line-syntax', 'A comment between the Scenario line and the first step must be a metadata line "# <Label>: <value>".');
        return;
      }
      const label = meta && meta[1];
      if (label && Object.hasOwn(REMOVED, label)) {
        err(n, 'line-removed', `Version ${STANDARD_VERSION} of the standard has no "# ${label}:" line; the fact lives in ${REMOVED[label]}.`);
      } else if (label && (ORDER.includes(label) || (project && project.lines.has(label)))) {
        err(n, 'line-placement', `"# ${label}:" sits outside a scenario's metadata; metadata lines go between the Scenario line and the first step.`);
      }
      return;
    }
    const step = trimmed.replace(/\s+/g, ' ');
    if (/^\s*(Feature|Background|Rule|Examples|Scenarios):/.test(text)) {
      if (/^\s*(Feature|Background|Rule):/.test(text)) { finish(); state = 'outside'; }
      else state = 'steps';
      current?.steps.push(step);
      pendingTags = [];
      return;
    }
    if (state === 'metadata') state = 'steps';
    current?.steps.push(step);
  });
  finish();
  if (fence) err(lines.length, 'block-open', 'A code block is never closed.');
  return count;
}

export function checkFolder(folder, options = {}) {
  const opts = { root: process.cwd(), questions: false, defects: false, knownReds: false, diff: null, fixedNames: false, testPaths: true, testNames: true, ...options };
  titleCache.clear();
  const errors = [];
  const project = readProject(folder, errors);
  const questionsPath = typeof opts.questions === 'string' ? resolve(opts.questions) : join(folder, 'questions.md');
  if (typeof opts.questions === 'string' && !existsSync(questionsPath)) throw new CannotCheck(`No questions file ${opts.questions}.`);
  const questions = readQuestions(questionsPath, errors);
  const defectsPath = typeof opts.defects === 'string' ? resolve(opts.defects) : join(folder, 'defects.md');
  if (typeof opts.defects === 'string' && !existsSync(defectsPath)) throw new CannotCheck(`No defects file ${opts.defects}.`);
  const defects = opts.defects ? readDefects(defectsPath, errors) : null;
  const ids = new Map();
  const files = listMarkdown(folder).filter((path) => isArea(relative(folder, path)));
  const found = [];
  let scenarios = 0;
  for (const path of files) {
    scenarios += checkText(readFileSync(path, 'utf8'), path, { folder, errors, project, ids, options: opts, found });
  }
  if (opts.questions) {
    const featureQuestions = opts.featureQuestions ? readFeatureQuestions(opts.featureQuestions) : null;
    checkQuestions(found, questions, questionsPath, featureQuestions, errors);
  }
  if (opts.defects) checkDefects(found, defects, defectsPath, errors);
  if (opts.knownReds) checkKnownReds(found, defects, opts.root, errors);
  if (opts.diff) checkDiff(found, folder, opts.diff, errors);
  // records: every scenario's file, title line, ID, title, name, steps, tags and metadata lines.
  return { errors, files: files.length, scenarios, records: found };
}

// The header of this file, without the comment marks.
function help() {
  const lines = readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n');
  const start = lines.findIndex((line) => line.startsWith('// Checks a scenario folder'));
  return lines.slice(start, lines.indexOf('', start)).map((line) => line.replace(/^\/\/ ?/, '')).join('\n');
}

function main(argv) {
  const args = argv.slice(2);
  const options = {};
  let folder = 'scenarios';
  let copy = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      const next = args[++i];
      if (next === undefined || next.startsWith('--')) throw new CannotCheck(`${a} needs a value.`);
      return next;
    };
    if (a === '--root') options.root = resolve(value());
    else if (a === '--questions') options.questions = args[i + 1]?.endsWith('.md') ? args[++i] : true;
    else if (a === '--feature-questions') options.featureQuestions = resolve(value());
    else if (a === '--defects') options.defects = args[i + 1]?.endsWith('.md') ? args[++i] : true;
    else if (a === '--known-reds') options.knownReds = true;
    else if (a === '--fails-today') options.failsToday = true;
    else if (a === '--diff') options.diff = value();
    else if (a === '--check-copy') copy = value();
    else if (a === '--no-test-paths') options.testPaths = false;
    else if (a === '--fixed-names') options.fixedNames = true;
    else if (a === '--no-test-names') options.testNames = false;
    else if (a === '--help' || a === '-h') {
      console.log(help());
      return 0;
    } else if (a.startsWith('-')) {
      throw new CannotCheck(`Unknown option ${a}. A project's checker copy that lacks an option is older than the skill's checker; --help lists the options.`);
    } else folder = a;
  }
  if (copy) {
    if (!existsSync(copy)) throw new CannotCheck(`No file ${copy}.`);
    const error = checkCopy(copy);
    console.log(error ? `${rel(resolve(copy))}:1: ${error.message} [${error.code}]` : `${rel(resolve(copy))} is a current copy of the checker.`);
    return error ? 1 : 0;
  }
  if (options.fixedNames && (options.testPaths === false || options.testNames === false)) {
    throw new CannotCheck('--fixed-names needs the test-name check, so it runs without --no-test-names and --no-test-paths.');
  }
  if (!existsSync(folder)) throw new CannotCheck(`No folder ${folder}.`);
  const result = checkFolder(resolve(folder), options);
  const { files, scenarios, records } = result;
  // A folder at another version follows the rules of that version, which the project's copy of the
  // checker checks, and a folder without a version line follows no version of the standard, so the
  // version error stands alone instead of under errors of this version's rules.
  const versionErrors = result.errors.filter((e) => e.code === 'readme-version');
  const errors = versionErrors.length > 0 ? versionErrors : result.errors;
  const self = realpathSync(fileURLToPath(import.meta.url));
  if (!existsSync(join(dirname(self), '..', 'SKILL.md')) && !copySource(readFileSync(self, 'utf8')).commit) {
    errors.push({ file: rel(self), line: 1, ...COPY_SOURCE });
  }
  errors.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  for (const e of errors) console.log(`${e.file}:${e.line}: ${e.message} [${e.code}]`);
  if (options.failsToday) {
    const failing = knownRedScenarios(records, options.root ?? process.cwd());
    for (const f of failing) {
      const when = f.conditional ? " under its marker's condition" : '';
      console.log(`${f.file}:${f.line}: [${f.id}] fails today${when}: ${f.test}: ${f.comment}`);
    }
    console.log(`${new Set(failing.map((f) => f.id)).size} scenarios fail today.`);
  }
  console.log(`${scenarios} scenarios in ${files} files; ${errors.length} errors.`);
  return errors.length > 0 ? 1 : 0;
}

// Users link the skill folder, so compare resolved paths: the module URL never names the link.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    process.exitCode = main(process.argv);
  } catch (error) {
    if (!(error instanceof CannotCheck)) throw error;
    console.error(error.message);
    process.exitCode = 2;
  }
}
