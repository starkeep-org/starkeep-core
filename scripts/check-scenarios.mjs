#!/usr/bin/env node
// Copied from amkoller/skills commit a6ca66d, skills/write-scenarios/scripts/check-scenarios.mjs. Replace the copy whole; never edit it here.
// Checks a scenario folder against the write-scenarios standard.
// Usage: node check-scenarios.mjs [folder] [--root <dir>] [--questions] [--feature-questions <dir>] [--defects] [--fixed-names] [--no-test-paths] [--no-test-names]
// Needs Node 18 or later and no packages. Exits 1 when it finds an error.

import { readFileSync, readdirSync, existsSync, realpathSync } from 'node:fs';
import { join, relative, resolve, basename, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STANDARD_VERSION = '3';

const DEFECT_ID = '([A-Z][A-Z0-9]*-?\\d+)';
const SPECIAL_FILES = new Set(['README.md', 'questions.md', 'defects.md', 'run-log.md']);
const ORDER = ['Intent', 'Reviewed', 'Suboptimal', 'Review', 'Out of scope', 'Test', 'Result', 'Fails with', 'Defect', 'Coverage', 'Note'];
const REPEATABLE = new Set(['Reviewed', 'Review', 'Test', 'Fails with', 'Defect', 'Note']);

// A cited test name is checked only in a JavaScript or TypeScript file. Each part of the name,
// split at " › " or, as Vitest joins them, at " > ", must appear in the file as a whole string literal, such as 'part', "part" or
// `part`, after adjacent literals joined with + are merged, or as a describe title taken from a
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
const COMMIT = '([0-9a-f]{7,40})';
const TIER = '([A-Za-z0-9][A-Za-z0-9_-]*)';
const PASSING = new RegExp(`^passing since ${DATE} \\(${TIER}, ${COMMIT}\\)$`);
const FAILING = new RegExp(`^failing since ${DATE} \\(${TIER}, ${COMMIT}\\): (.+)$`);
const EXPECTED = new RegExp(`^fails as expected, ${DEFECT_ID}$`);
const DEFECT_LINE = new RegExp(`^${DEFECT_ID}(?:\\. (\\S.*))?$`);
const QUESTION_ID = /^[A-Z][A-Z0-9]*-?\d+$/;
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
    else if (entry.name.endsWith('.md') && !SPECIAL_FILES.has(entry.name)) files.push(path);
  }
  return files.sort();
}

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
  const project = { files: new Map(), tags: new Set(), tiers: new Set(), kinds: new Set(), lines: new Set() };
  if (!existsSync(full)) {
    errors.push({ file: path, line: 1, code: 'readme-missing', message: 'The folder has no README.md.' });
    return null;
  }
  const text = readFileSync(full, 'utf8');
  const version = text.match(/^Standard version:\s*(\S+)/m);
  if (!version) {
    errors.push({ file: path, line: 1, code: 'readme-version', message: 'README.md has no "Standard version:" line.' });
  } else if (version[1] !== STANDARD_VERSION) {
    errors.push({ file: path, line: 1, code: 'readme-version', message: `README.md follows standard version ${version[1]}; the checker checks version ${STANDARD_VERSION}.` });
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
  for (const [cell = ''] of need('Review kinds')) for (const kind of codeSpans(cell).slice(0, 1)) project.kinds.add(kind);
  for (const [cell = ''] of need('Project lines')) {
    const span = codeSpans(cell)[0];
    const label = span && span.match(/^#?\s*([A-Z][A-Za-z ]*?):/);
    if (label) project.lines.add(label[1]);
  }
  return project;
}

export function readQuestions(folder, errors) {
  const full = join(folder, 'questions.md');
  const path = rel(full);
  const questions = new Map(); // ID -> 'open' | 'answered'
  if (!existsSync(full)) return null;
  let section = null;
  readFileSync(full, 'utf8').split('\n').forEach((line, i) => {
    const h2 = line.match(/^##\s+(.*)$/);
    if (h2) {
      section = /^answered/i.test(h2[1].trim()) ? 'answered' : /^open/i.test(h2[1].trim()) ? 'open' : null;
      return;
    }
    const h3 = line.match(/^###\s+([A-Z][A-Z0-9]*-?\d+)\.\s/);
    if (!h3) return;
    if (questions.has(h3[1])) {
      errors.push({ file: path, line: i + 1, code: 'question-duplicate', message: `Question ${h3[1]} appears twice.` });
    }
    if (!section) {
      errors.push({ file: path, line: i + 1, code: 'question-section', message: `Question ${h3[1]} sits outside "## Open" and "## Answered".` });
    }
    questions.set(h3[1], section);
  });
  return questions;
}

// Reads the open and answered questions of every <dir>/<feature>/owner-questions.md, a feature
// pipeline's question file: "## Needs an answer" and "## Proceeding on a recommendation" hold open
// questions, and "## Answered" holds answered ones.
export function readFeatureQuestions(dir) {
  const questions = new Map(); // ID -> 'open' | 'answered'
  if (!dir || !existsSync(dir)) return questions;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = join(dir, entry.name, 'owner-questions.md');
    if (!existsSync(full)) continue;
    let section = null;
    for (const line of readFileSync(full, 'utf8').split('\n')) {
      const h2 = line.match(/^##\s+(.*)$/);
      if (h2) {
        const title = h2[1].trim();
        section = /^answered/i.test(title) ? 'answered' : /^(needs an answer|proceeding)/i.test(title) ? 'open' : null;
        continue;
      }
      const h3 = line.match(/^###\s+([A-Z][A-Z0-9]*-?\d+)\.\s/);
      if (h3 && section && !questions.has(h3[1])) questions.set(h3[1], section);
    }
  }
  return questions;
}

// With requireObserved, each defect entry also needs an "Observed:" line with text, between
// its heading and the next heading.
export function readDefects(folder, errors, requireObserved = false) {
  const full = join(folder, 'defects.md');
  const path = rel(full);
  const defects = new Set();
  if (!existsSync(full)) return null;
  let entry = null;
  const closeEntry = () => {
    if (requireObserved && entry && !entry.observed) {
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
      return;
    }
    if (defects.has(h3[1])) {
      errors.push({ file: path, line: i + 1, code: 'defect-duplicate', message: `Defect ${h3[1]} appears twice.` });
    }
    defects.add(h3[1]);
    entry = { id: h3[1], line: i + 1, observed: false };
  });
  closeEntry();
  return defects;
}

function checkScenario(s, ctx) {
  const { project, errors, file, options, questions, defects } = ctx;
  const err = (line, code, message) => errors.push({ file, line, code, message });
  const lines = s.metadata;
  const first = (label) => lines.find((m) => m.label === label);
  const all = (label) => lines.filter((m) => m.label === label);

  // Order and repetition.
  let lastRank = -1;
  const seen = new Set();
  for (const m of lines) {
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
  let unclear = false;
  if (!intent) {
    err(s.line, 'intent-missing', `[${s.id ?? '?'}] has no "# Intent:" line.`);
  } else if (intent.value === 'confirmed') {
    // nothing more
  } else {
    const match = intent.value.match(/^unclear (.+)$/);
    const ids = match ? match[1].split(',').map((x) => x.trim()) : [];
    if (!match || ids.some((id) => !QUESTION_ID.test(id))) {
      err(intent.line, 'intent-syntax', 'The intent line reads "confirmed" or "unclear <question IDs>".');
    } else {
      unclear = true;
      if (options.questions) {
        for (const id of ids) {
          const state = questions ? questions.get(id) : undefined;
          const where = options.featureQuestions ? "questions.md or a feature's owner-questions.md" : 'questions.md';
          if (!questions) err(intent.line, 'question-unresolved', `Question ${id} cannot resolve: the folder has no questions.md.`);
          else if (state === undefined) err(intent.line, 'question-unresolved', `Question ${id} is not in ${where}.`);
          else if (state === 'answered') err(intent.line, 'question-answered', `Question ${id} is answered; update the scenario to the answer.`);
        }
      }
    }
  }

  for (const m of all('Reviewed')) {
    const match = m.value.match(new RegExp(`^([A-Za-z0-9][A-Za-z0-9-]*), ${DATE}$`));
    if (!match || !validDate(match[2])) err(m.line, 'reviewed-syntax', 'The review line reads "<kind>, <YYYY-MM-DD>".');
    else if (project && !project.kinds.has(match[1])) err(m.line, 'reviewed-kind', `The README lists no review kind "${match[1]}".`);
    if (unclear) err(m.line, 'reviewed-unclear', 'An unclear scenario carries no review line.');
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

  // Tests and results.
  const tests = all('Test');
  const testKeys = new Set();
  for (const m of tests) {
    const match = m.value.match(/^(\S+) › "(.+)"$/);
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
      // The test line escapes a quote inside the name as \", as the standard's examples do.
      const name = match[2].replace(/\\(["\\])/g, '$1');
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
  const result = first('Result');
  if (tests.length > 0 && !result) err(s.line, 'result-missing', `[${s.id ?? '?'}] has test lines but no "# Result:" line.`);
  if (result) {
    const v = result.value;
    const pass = v.match(PASSING);
    const fail = v.match(FAILING);
    if (v === 'no test yet') {
      if (tests.length > 0) err(result.line, 'result-no-test', '"no test yet" contradicts the test lines.');
    } else if (v === 'not run yet' || pass || fail) {
      if (tests.length === 0) err(result.line, 'result-without-test', 'A result mark other than "no test yet" needs a test line.');
      const mark = pass || fail;
      if (mark) {
        if (!validDate(mark[1])) err(result.line, 'result-syntax', `${mark[1]} is not a valid date.`);
        if (project && !project.tiers.has(mark[2])) err(result.line, 'result-tier', `The README lists no test tier "${mark[2]}".`);
      }
      if (fail && fail[4].startsWith('fails as expected') && !EXPECTED.test(fail[4])) {
        err(result.line, 'result-syntax', 'An expected failure reads "fails as expected, <defect ID>".');
      }
    } else {
      err(result.line, 'result-syntax', 'Unknown result mark; see section "Result marks" of the standard.');
    }
  }
  for (const m of all('Fails with')) {
    if (!/^.+: .+$/.test(m.value)) err(m.line, 'fails-with-syntax', 'The line reads "<test>: <failure>".');
    if (tests.length === 0) err(m.line, 'fails-with-without-test', 'A "# Fails with:" line needs a test line.');
  }
  const defectIds = new Set();
  for (const m of all('Defect')) {
    const match = m.value.match(DEFECT_LINE);
    if (!match) {
      err(m.line, 'defect-syntax', 'The defect line reads "<defect ID>" or "<defect ID>. <what the actor gets today instead>".');
      continue;
    }
    if (defectIds.has(match[1])) err(m.line, 'defect-repeat', `The scenario names defect ${match[1]} twice.`);
    defectIds.add(match[1]);
    if (options.defects) {
      if (!defects) err(m.line, 'defect-unresolved', `Defect ${match[1]} cannot resolve: the folder has no defects.md.`);
      else if (!defects.has(match[1])) err(m.line, 'defect-unresolved', `Defect ${match[1]} is not in defects.md.`);
    }
  }
  const expected = result && (result.value.match(FAILING)?.[4] ?? '').match(EXPECTED);
  if (expected && !defectIds.has(expected[1])) {
    err(result.line, 'defect-missing', `The mark names defect ${expected[1]}, and no "# Defect: ${expected[1]}" line does.`);
  }
  const coverage = first('Coverage');
  if (coverage) {
    if (!/^partial\. \S/.test(coverage.value)) err(coverage.line, 'coverage-syntax', 'The coverage line reads "partial. <what no test asserts>".');
    if (tests.length === 0) err(coverage.line, 'coverage-without-test', 'A coverage line needs a test line.');
  }

  if (project) for (const tag of s.tags) if (!project.tags.has(tag.name)) err(tag.line, 'tag-unknown', `The README lists no tag ${tag.name}.`);
}

export function checkFile(path, ctx) {
  const { errors, project, ids, options } = ctx;
  const file = rel(path);
  const err = (line, code, message) => errors.push({ file, line, code, message });
  const name = relative(ctx.folder, path);
  const prefixes = project ? project.files.get(name) ?? project.files.get(basename(path)) : null;
  if (project && !prefixes) err(1, 'file-unlisted', `The README's files table does not list ${name}.`);

  const lines = readFileSync(path, 'utf8').split('\n');
  let fence = null; // { marker, gherkin }
  let pendingTags = [];
  let current = null;
  let state = 'outside'; // 'outside' | 'metadata' | 'steps'
  let count = 0;

  const finish = () => {
    if (current) checkScenario(current, { ...ctx, file });
    current = null;
  };

  lines.forEach((text, index) => {
    const n = index + 1;
    const fenceMatch = text.match(FENCE);
    if (fence) {
      if (fenceMatch && fenceMatch[1][0] === fence.marker[0] && fenceMatch[1].length >= fence.marker.length && !fenceMatch[2]) {
        finish();
        fence = null;
        state = 'outside';
        pendingTags = [];
        return;
      }
      if (!fence.gherkin) return;
    } else {
      if (fenceMatch) {
        fence = { marker: fenceMatch[1], gherkin: fenceMatch[2].toLowerCase() === 'gherkin' };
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
      current = { line: n, id: id ? `${id[1]}-${id[2]}` : null, tags: pendingTags, metadata: [] };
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
      if (label && (ORDER.includes(label) || (project && project.lines.has(label)))) {
        err(n, 'line-placement', `"# ${label}:" sits outside a scenario's metadata; metadata lines go between the Scenario line and the first step.`);
      }
      return;
    }
    if (/^\s*(Feature|Background|Rule|Examples|Scenarios):/.test(text)) {
      if (/^\s*(Feature|Background|Rule):/.test(text)) { finish(); state = 'outside'; }
      else state = 'steps';
      pendingTags = [];
      return;
    }
    if (state === 'metadata') state = 'steps';
  });
  finish();
  if (fence) err(lines.length, 'block-open', 'A code block is never closed.');
  return count;
}

export function checkFolder(folder, options = {}) {
  const opts = { root: process.cwd(), questions: false, defects: false, fixedNames: false, testPaths: true, testNames: true, ...options };
  titleCache.clear();
  const errors = [];
  const project = readProject(folder, errors);
  let questions = readQuestions(folder, errors);
  if (opts.featureQuestions) {
    // questions.md wins when an ID appears in both places.
    const merged = readFeatureQuestions(opts.featureQuestions);
    for (const [id, state] of questions ?? []) merged.set(id, state);
    if (questions || merged.size > 0) questions = merged;
  }
  const defects = readDefects(folder, errors, opts.defects);
  const ids = new Map();
  const files = listMarkdown(folder);
  let scenarios = 0;
  for (const path of files) {
    scenarios += checkFile(path, { folder, errors, project, ids, questions, defects, options: opts });
  }
  return { errors, files: files.length, scenarios };
}

function main(argv) {
  const args = argv.slice(2);
  const options = { root: process.cwd(), questions: false, featureQuestions: null, defects: false, fixedNames: false, testPaths: true, testNames: true };
  let folder = 'scenarios';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--root') options.root = resolve(args[++i]);
    else if (a === '--questions') options.questions = true;
    else if (a === '--feature-questions') options.featureQuestions = resolve(args[++i]);
    else if (a === '--defects') options.defects = true;
    else if (a === '--no-test-paths') options.testPaths = false;
    else if (a === '--fixed-names') options.fixedNames = true;
    else if (a === '--no-test-names') options.testNames = false;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node check-scenarios.mjs [folder] [--root <dir>] [--questions] [--feature-questions <dir>] [--defects] [--fixed-names] [--no-test-paths] [--no-test-names]');
      return 0;
    } else folder = a;
  }
  if (options.fixedNames && !(options.testPaths && options.testNames)) {
    console.error('--fixed-names needs the test-name check, so it runs without --no-test-names and --no-test-paths.');
    return 2;
  }
  if (!existsSync(folder)) {
    console.error(`No folder ${folder}.`);
    return 2;
  }
  const { errors, files, scenarios } = checkFolder(resolve(folder), options);
  errors.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  for (const e of errors) console.log(`${e.file}:${e.line}: ${e.message} [${e.code}]`);
  console.log(`${scenarios} scenarios in ${files} files; ${errors.length} errors.`);
  return errors.length > 0 ? 1 : 0;
}

// Users link the skill folder, so compare resolved paths: the module URL never names the link.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = main(process.argv);
}
