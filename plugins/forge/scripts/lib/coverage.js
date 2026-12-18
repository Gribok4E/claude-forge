'use strict';
const fs = require('node:fs');
const path = require('node:path');
const diff = require('./diff');
const quality = require('./quality');
const store = require('./store');
const { git } = require('./git');

const SCOPES = ['task', 'milestone', 'final'];
const SKIP_DIRS = new Set(['.git', 'node_modules', '.hg', '.svn']);
const MAX_WALK = 50000;
const MAX_REPORT = 64 * 1024 * 1024;
const STALE_SLACK_MS = 2000;
const DECLARATION_ONLY = [
  { glob: '**/*.d.ts', test: () => true },
  { glob: '**/*.cs', test: (text) => /\b(interface|enum)\b/.test(text) && !/\b(class|struct|record)\b/.test(text) },
  { glob: '**/*.{ts,tsx}', test: (text) => !/\b(function|class|const|let|var|return|new)\b|=>/.test(text.replace(/^\s*import\b.*$/gm, '')) },
];

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code, exit: 1 }, extra);
}

function slash(file) {
  return String(file).replace(/\\/g, '/');
}

// #region Reports

function realOrNull(file) {
  try {
    return slash(fs.realpathSync.native(file));
  } catch (err) {
    const loose = otherCase(file);
    return loose === null ? null : realOrNull(loose);
  }
}

/** The one existing path that differs from the file only by letter case, or null. A report written on another system can name a file in another case. */
function otherCase(file) {
  const root = path.parse(file).root;
  let current = root;
  let changed = false;
  for (const part of file.slice(root.length).split(/[\\/]/).filter(Boolean)) {
    let names;
    try {
      names = fs.readdirSync(current);
    } catch (err) {
      return null;
    }
    let real = part;
    if (!names.includes(part)) {
      const same = names.filter((name) => name.toLowerCase() === part.toLowerCase());
      if (same.length !== 1) return null;
      real = same[0];
      changed = true;
    }
    current = path.join(current, real);
  }
  return changed ? current : null;
}

function toRepoPath(realTop, top, file, sources) {
  const name = String(file).replace(/\\/g, path.sep === '\\' ? '\\' : '/');
  const absolute = path.isAbsolute(name) || /^[A-Za-z]:[\\/]/.test(name);
  const tries = absolute ? [name] : [path.join(top, name), ...sources.map((source) => path.join(source, name))];
  for (const candidate of tries) {
    const real = realOrNull(path.resolve(candidate));
    if (real !== null && real.toLowerCase().startsWith(realTop.toLowerCase() + '/')) return real.slice(realTop.length + 1);
  }
  return null;
}

function attr(tag, name) {
  const m = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`).exec(tag);
  return m ? m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"') : null;
}

function readCobertura(text, put) {
  const sources = [];
  const sourceRe = /<source>([^<]*)<\/source>/g;
  let m = sourceRe.exec(text);
  while (m !== null) {
    if (m[1].trim() !== '') sources.push(m[1].trim());
    m = sourceRe.exec(text);
  }
  const tagRe = /<(class|line)\b([^>]*)>/g;
  let current = null;
  m = tagRe.exec(text);
  while (m !== null) {
    if (m[1] === 'class') {
      current = attr(m[2], 'filename');
    } else if (current !== null) {
      const number = Number(attr(m[2], 'number'));
      const hits = Number(attr(m[2], 'hits'));
      if (Number.isInteger(number) && number > 0) put(current, sources, number, Number.isFinite(hits) ? hits : 0);
    }
    m = tagRe.exec(text);
  }
}

function readLcov(text, put) {
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('SF:')) current = line.slice(3).trim();
    else if (line === 'end_of_record') current = null;
    else if (line.startsWith('DA:') && current !== null) {
      const [number, hits] = line.slice(3).split(',');
      if (Number(number) > 0) put(current, [], Number(number), Number(hits) || 0);
    }
  }
}

/** One coverage report (Cobertura or LCOV): readReport(top, file) -> { hits: Map<repo path, Map<line, count>>, outside: [path] }. */
function readReport(top, file) {
  const abs = path.isAbsolute(file) ? file : path.join(top, file);
  if (fs.statSync(abs).size > MAX_REPORT) throw fail('ENOREPORT', `coverage: the report ${slash(file)} is larger than 64 MB.`);
  const text = fs.readFileSync(abs, 'utf8');
  const realTop = realOrNull(top) || slash(path.resolve(top));
  const hits = new Map();
  const outside = [];
  const known = new Map();
  const put = (name, sources, line, count) => {
    const id = name + '\0' + sources.join('\0');
    if (!known.has(id)) known.set(id, toRepoPath(realTop, top, name, sources));
    const rel = known.get(id);
    if (rel === null) {
      if (!outside.includes(name)) outside.push(name);
      return;
    }
    if (!hits.has(rel)) hits.set(rel, new Map());
    const lines = hits.get(rel);
    lines.set(line, Math.max(lines.get(line) || 0, count));
  };
  if (text.trimStart().startsWith('<')) readCobertura(text, put);
  else readLcov(text, put);
  return { hits, outside };
}

function walk(top, visit) {
  const stack = [''];
  let seen = 0;
  while (stack.length > 0 && seen < MAX_WALK) {
    const rel = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(top, rel), { withFileTypes: true });
    } catch (err) {
      continue;
    }
    for (const entry of entries) {
      seen += 1;
      const name = rel === '' ? entry.name : `${rel}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name)) stack.push(name);
      } else if (entry.isFile()) {
        visit(name);
      }
    }
  }
}

/** The report files under top that match the globs, sorted. */
function findReports(top, globs) {
  if (!globs || globs.length === 0) return [];
  const match = diff.anyGlob(globs);
  const out = [];
  walk(top, (name) => {
    if (match(name)) out.push(name);
  });
  return out.sort();
}

// #endregion

// #region Diff coverage

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function declarationOnly(top, file) {
  let text = '';
  try {
    text = stripComments(fs.readFileSync(path.join(top, ...file.split('/')), 'utf8'));
  } catch (err) {
    return false;
  }
  const rule = DECLARATION_ONLY.find((item) => diff.anyGlob([item.glob])(file));
  return Boolean(rule) && rule.test(text);
}

function addedLines(top, opts) {
  const args = ['diff', '-U0', '--no-color', '--diff-filter=AMR', ...diff.rangeArgs(opts.from, opts.to, opts.docsPath)];
  const r = git(top, args);
  if (r.code !== 0) throw fail('EGIT', `coverage: git diff failed: ${String(r.stderr).trim().split('\n')[0]}`);
  const isIncluded = diff.anyGlob(opts.include || []);
  const isExcluded = diff.anyGlob([...(opts.exclude || []), ...(opts.tests || [])]);
  const map = new Map();
  const add = (file, line) => {
    if (!isIncluded(file) || isExcluded(file)) return;
    if (!map.has(file)) map.set(file, []);
    map.get(file).push(line);
  };
  for (const item of diff.parseAdded(r.stdout)) add(item.file, item.line);
  if (opts.to === null || opts.to === undefined) {
    for (const file of diff.untracked(top)) {
      if (opts.docsPath && (file === opts.docsPath || file.startsWith(opts.docsPath + '/'))) continue;
      let count = 0;
      try {
        const text = fs.readFileSync(path.join(top, ...file.split('/')), 'utf8');
        count = text === '' ? 0 : text.replace(/\n$/, '').split('\n').length;
      } catch (err) {
        count = 0;
      }
      for (let line = 1; line <= count; line += 1) add(file, line);
    }
  }
  return map;
}

function mergeReports(top, reports) {
  const hits = new Map();
  const outside = [];
  for (const file of reports) {
    const one = readReport(top, file);
    for (const [name, lines] of one.hits) {
      if (!hits.has(name)) hits.set(name, new Map());
      for (const [line, count] of lines) hits.get(name).set(line, Math.max(hits.get(name).get(line) || 0, count));
    }
    for (const name of one.outside) if (!outside.includes(name)) outside.push(name);
  }
  return { hits, outside };
}

function mtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (err) {
    return null;
  }
}

function staleCheck(top, reports, files) {
  const newest = Math.max(...reports.map((file) => mtime(path.isAbsolute(file) ? file : path.join(top, file)) || 0));
  for (const file of files) {
    const changed = mtime(path.join(top, ...file.split('/')));
    if (changed !== null && changed > newest + STALE_SLACK_MS) {
      const report = slash(reports[0]);
      throw fail('ESTALE', `coverage: the report ${report} is older than the last change of ${file}. Run ${checkStep(top)} again.`, { report, file });
    }
  }
}

/** The way to run the check step: the launcher of the repo, else the line of the plan. */
function checkStep(top) {
  return require('./launcher').findLauncher(top) ? './dev check' : 'the line "task:" of "Verify commands"';
}

/**
 * Diff coverage of the added lines of a range:
 * run(top, { from, to, docsPath, reports, min, include, exclude, tests, checkStale, reportTop })
 * -> { covered, total, pct, min, pass, files: [{ file, state, added, coverable, covered, missed }], outside, reports }.
 * reportTop: the checkout the reports come from (default top). Report paths and the stale check use it; the diff uses top.
 * Throws ENOREPORT (no report file) and ESTALE.
 */
function run(top, options) {
  const opts = options || {};
  const reports = (opts.reports || []).map(slash);
  if (reports.length === 0) throw fail('ENOREPORT', `coverage: no report found. Run the check step first (${checkStep(top)}). Result: not verified.`);
  const reportTop = opts.reportTop || top;
  const added = addedLines(top, opts);
  if (opts.checkStale !== false) staleCheck(reportTop, reports, [...added.keys()]);
  const merged = mergeReports(reportTop, reports);
  const lower = new Map([...merged.hits.keys()].map((name) => [name.toLowerCase(), name]));
  const files = [];
  let total = 0;
  let covered = 0;
  for (const [file, lines] of added) {
    const name = lower.get(file.toLowerCase());
    if (name === undefined) {
      if (declarationOnly(top, file)) {
        files.push({ file, state: 'declaration-only', added: lines.length });
      } else {
        total += lines.length;
        files.push({ file, state: 'not-in-report', added: lines.length, covered: 0 });
      }
      continue;
    }
    const fileHits = merged.hits.get(name);
    const coverable = lines.filter((line) => fileHits.has(line));
    const missed = coverable.filter((line) => !(fileHits.get(line) > 0));
    total += coverable.length;
    covered += coverable.length - missed.length;
    files.push({ file, state: 'measured', added: lines.length, coverable: coverable.length, covered: coverable.length - missed.length, missed });
  }
  const pct = total === 0 ? null : Math.floor((covered / total) * 1000) / 10;
  const min = Number.isFinite(opts.min) ? opts.min : quality.DEFAULT_MIN;
  return { covered, total, pct, min, pass: total === 0 || pct >= min, files, outside: merged.outside, reports };
}

// #endregion

// #region Feature run

function relReport(top, cwd, file) {
  const abs = path.isAbsolute(file) ? file : path.resolve(cwd, file);
  const rel = slash(path.relative(top, abs));
  return rel.startsWith('..') ? slash(abs) : rel;
}

function record(ctx, scope, result) {
  const dir = ctx.feature.paths.evidence;
  fs.mkdirSync(dir, { recursive: true });
  store.writeJsonAtomic(path.join(dir, `coverage-${scope}.json`), result);
  const data = {
    scope, tree: result.tree, ok: result.ok, pct: result.pct, covered: result.covered, total: result.total, min: result.min, mode: result.mode,
    notInReport: result.files.filter((file) => file.state === 'not-in-report').length, file: `evidence/coverage-${scope}.json`,
  };
  if (result.milestone !== null) data.milestone = result.milestone;
  if (result.task) data.task = result.task;
  if (result.ignored && result.ignored.length > 0) data.ignored = result.ignored.length;
  if (result.source) data.source = result.source;
  ctx.append('coverage.run', data);
}

function notMeasured(scope, row, mode, key, line, ok) {
  return { scope, ok, mode, min: row.min, measured: false, notVerified: key, line, covered: 0, total: 0, pct: null, pass: ok, files: [], outside: [], reports: [] };
}

/** The found reports split by age: { fresh, ignored }. Without sinceMs every report is fresh. */
function splitByAge(top, reports, sinceMs) {
  if (!Number.isFinite(sinceMs)) return { fresh: reports, ignored: [] };
  const fresh = [];
  const ignored = [];
  for (const file of reports) {
    const changed = mtime(path.isAbsolute(file) ? file : path.join(top, file));
    (changed !== null && changed >= sinceMs ? fresh : ignored).push(file);
  }
  return { fresh, ignored };
}

/**
 * Diff coverage of a scope of the feature: runFor(ctx, { scope, task, reports, record, sinceMs, verifyRun, reportTop })
 * -> the object of run() plus { scope, task, milestone, tree, ok, mode, measured, notVerified, line, ignored, source }.
 * mode 'gate': ok = pass. mode 'report' (tier S): ok is true. No report or mode none: measured is false and nothing is recorded.
 * sinceMs: the start of the check line of a verify run. A found report older than it is not merged; it is listed in ignored.
 * reportTop: the checkout the check line ran in (default ctx.repo.top). The report globs are searched there and report paths map against it.
 * Throws ESTALE and the errors of the range (ENOMILESTONE).
 * @remarks Without verifyRun the record has source 'manual': the done list never takes it as proof, because no check run of forge wrote the reports.
 */
function runFor(ctx, options) {
  const opts = options || {};
  const scope = opts.scope || 'milestone';
  if (!SCOPES.includes(scope)) throw fail('ESCOPE', `coverage: unknown scope "${scope}".`, { exit: 2 });
  if (!ctx.feature) throw fail('ENOFEATURE', 'coverage: no forge feature here.', { exit: 3 });
  const top = ctx.repo.top;
  const small = ctx.feature.control.tier === 'S';
  const row = quality.coverageRow(ctx);
  const mode = small ? 'report' : row.mode;
  if (mode === 'none') {
    return notMeasured(scope, row, mode, 'coverage-mode-none', `coverage: the profile row "coverage" has mode none (${row.reason}). Result: not verified.`, true);
  }
  const range = require('./diffcheck').rangeOf(ctx, scope, opts.task);
  const reportTop = opts.reportTop || top;
  const named = (opts.reports || []).map((file) => relReport(reportTop, ctx.cwd || top, file));
  const missing = named.find((file) => !fs.existsSync(path.isAbsolute(file) ? file : path.join(reportTop, file)));
  const split = splitByAge(reportTop, findReports(reportTop, row.reports), opts.sinceMs);
  const reports = [...new Set(split.fresh.concat(missing ? [] : named))];
  if (reports.length === 0 || missing) {
    if (!missing && row.reports.length === 0) {
      const flag = scope === 'task' ? `--task ${opts.task}` : `--${scope}`;
      return notMeasured(scope, row, mode, 'no-result-files', `coverage: the quality profile names no report. Run the tests with coverage, then forgectl coverage ${flag} --report <file>. Result: not verified.`, small);
    }
    const globs = missing || row.reports.join(', ');
    const old = !missing && split.ignored.length > 0 ? ` (${split.ignored.length} older reports are not from this run, first ${split.ignored[0]})` : '';
    return notMeasured(scope, row, mode, 'no-result-files', `coverage: no report found for ${globs}${old}. Run the check step first (${checkStep(top)}). Result: not verified.`, small);
  }
  const data = quality.data();
  const result = run(top, {
    from: range.from, to: range.to, docsPath: ctx.feature.docsRel, reports, min: row.min, include: row.include, exclude: row.exclude, tests: data.testGlobs, reportTop,
  });
  Object.assign(result, {
    scope, task: scope === 'task' ? opts.task : null, milestone: range.milestone, tree: ctx.live.tree(), mode, measured: true, notVerified: null,
    ok: mode === 'report' ? true : result.pass, ignored: split.ignored,
  });
  if (opts.verifyRun !== true) result.source = 'manual';
  if (opts.record !== false) record(ctx, scope, result);
  return result;
}

function ranges(numbers) {
  const out = [];
  let start = null;
  let last = null;
  for (const n of numbers) {
    if (last !== null && n === last + 1) {
      last = n;
      continue;
    }
    if (start !== null) out.push(start === last ? String(start) : `${start}-${last}`);
    start = n;
    last = n;
  }
  if (start !== null) out.push(start === last ? String(start) : `${start}-${last}`);
  return out.join(', ');
}

function fileLine(item, width) {
  const name = item.file.padEnd(width);
  if (item.state === 'declaration-only') return `  ${name}  declaration only, not counted`;
  if (item.state === 'not-in-report') return `  ${name}  not in the report: 0/${item.added}`;
  return `  ${name}  ${item.covered}/${item.coverable}${item.missed.length > 0 ? '  missed ' + ranges(item.missed) : ''}`;
}

/** The head line of a result: "87.5% of 64 added lines (need 90%): RED". */
function headLine(result) {
  if (result.total === 0) return 'no coverable added line: OK';
  const verdict = result.mode === 'report' ? 'report only' : result.pass ? 'OK' : 'RED';
  return `${result.pct}% of ${result.total} added lines (need ${result.min}%): ${verdict}`;
}

function lastRecord(ctx) {
  const event = store.lastEvent(ctx, 'coverage.run');
  if (!event) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(ctx.feature.dir, ...String(event.data.file).split('/')), 'utf8'));
  } catch (err) {
    return null;
  }
}

/** The coverage lines for verify.md: the last recorded run and its files below 100%. */
function mdSection(ctx) {
  const result = ctx.feature ? lastRecord(ctx) : null;
  if (result === null) return ['Diff coverage: not measured.'];
  const lines = [`Diff coverage (${result.scope}): ${headLine(result)}`];
  const open = result.files.filter((item) => item.state === 'not-in-report' || (item.state === 'measured' && item.missed.length > 0));
  for (const item of open.slice(0, 10)) lines.push('-' + fileLine(item, 0).replace(/\s+/g, ' '));
  if (open.length > 10) lines.push(`- ${open.length - 10} more files: see evidence/coverage-${result.scope}.json`);
  return lines;
}

// #endregion

module.exports = { SCOPES, run, runFor, readReport, findReports, mdSection, headLine, fileLine, ranges };
