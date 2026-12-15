'use strict';
const path = require('node:path');
const results = require('./results');
const baselineLib = require('./baseline');

const RANK = { passed: 0, skipped: 1, failed: 2 };
const MAX_NAMES = 50;
const COVER_IDS = ['R', 'AC', 'BR', 'AB', 'S', 'FL'];
const ROW_IDS = ['BR'];
const ROW_ID = new RegExp(`^((?:${ROW_IDS.join('|')})-\\d{3})\\.\\d+$`);
const DEFAULT_PREFIXES = [
  { id: 'R', pattern: 'R-\\d{3}' }, { id: 'AC', pattern: 'AC-\\d{3}\\.\\d+' }, { id: 'BR', pattern: 'BR-\\d{3}' },
  { id: 'AB', pattern: 'AB-\\d{3}' }, { id: 'S', pattern: 'S-\\d{3}' }, { id: 'FL', pattern: 'FL-\\d{3}' },
];

// #region IDs in test names

function prefixRows(pluginRoot) {
  try {
    const cat = require('./catalogue').load(pluginRoot || path.resolve(__dirname, '../..'));
    const rows = (cat.prefixes || []).filter((row) => COVER_IDS.includes(row.id) && typeof row.pattern === 'string');
    return rows.length > 0 ? rows : DEFAULT_PREFIXES;
  } catch (err) {
    return DEFAULT_PREFIXES;
  }
}

/**
 * One RegExp (flag g) for the IDs a test name may carry. It takes both spellings: AC-012.3 and AC_012_3.
 * @remarks A prefix of ROW_IDS also takes a row number: BR-001.1 is its own ID, not BR-001.
 */
function idPattern(pluginRoot) {
  const parts = prefixRows(pluginRoot)
    .slice()
    .sort((a, b) => b.pattern.length - a.pattern.length)
    .map((row) => row.pattern.replace(/\\\./g, '[._]').replace(/-/g, '[-_]') + (ROW_IDS.includes(row.id) ? '(?:[._]\\d+)?' : ''));
  return new RegExp(`(?<![A-Za-z0-9-])(?:${parts.join('|')})(?![A-Za-z0-9])`, 'g');
}

/** The document spelling of an ID found in a test name: 'AC_012_3' -> 'AC-012.3'. */
function normalizeId(raw) {
  const parts = String(raw).split(/[-_.]/);
  return parts.length > 2 ? `${parts[0]}-${parts[1]}.${parts.slice(2).join('.')}` : parts.join('-');
}

/** The name of a test as records and output show it: "<class> :: <name>". */
function displayName(test) {
  const name = String((test && test.name) || '');
  return test && test.className ? `${test.className} :: ${name}` : name;
}

function idsOf(tests, pattern) {
  const out = {};
  for (const test of tests) {
    const found = new Set();
    for (const m of String(test.name).matchAll(pattern)) {
      const id = normalizeId(m[0]);
      found.add(id);
      const row = ROW_ID.exec(id);
      if (row) found.add(row[1]);
    }
    for (const id of found) {
      if (!out[id]) out[id] = [];
      out[id].push({ test: displayName(test), status: test.outcome });
    }
  }
  return out;
}

// #endregion

// #region Read

function worstOnce(tests) {
  const byName = new Map();
  for (const test of tests) {
    const key = baselineLib.testName(test);
    const seen = byName.get(key);
    if (!seen || RANK[test.outcome] > RANK[seen.outcome]) byName.set(key, test);
  }
  return [...byName.values()];
}

/**
 * Read the result files of one run: readRun(files, { pattern, pluginRoot }) -> set =
 * { files, result, total, passed, failed, skipped, problems, ids: { ID: [{ test, status }] } }.
 * files: [{ path, format }] or paths. A test that is there twice counts once, with its worst result.
 */
function readRun(files, options) {
  const opts = options || {};
  const list = (Array.isArray(files) ? files : []).map((item) => (typeof item === 'string' ? item : item && item.path)).filter(Boolean);
  const parsed = [];
  const problems = [];
  for (const file of list) {
    try {
      parsed.push(results.parseResultFile(file));
    } catch (err) {
      const text = String(err.message || err.code).replace(file, '').replace(/^[:\s]+/, '');
      problems.push(`${path.basename(file)}: ${text}`);
    }
  }
  const merged = results.mergeResults(parsed);
  const result = results.mergeResults([Object.assign({}, merged, { tests: worstOnce(merged.tests) })]);
  const pattern = opts.pattern instanceof RegExp ? opts.pattern : idPattern(opts.pluginRoot);
  return {
    files: list,
    result,
    total: result.total,
    passed: result.passed,
    failed: result.failed,
    skipped: result.skipped,
    problems,
    ids: idsOf(result.tests, new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g')),
  };
}

/** The counts of a set as a record stores them. */
function countsOf(set) {
  return { total: set.total, passed: set.passed, failed: set.failed, skipped: set.skipped };
}

/** Display names of the failed tests of a set, at most 50. */
function failedNames(set, max) {
  const tests = set && set.result ? set.result.tests : [];
  return tests.filter((test) => test.outcome === 'failed').map(displayName).sort().slice(0, max || MAX_NAMES);
}

// #endregion

// #region Judge

function strictBaseline(baseline, tightened) {
  if (!baseline || !Array.isArray(tightened) || tightened.length === 0) return baseline;
  const gone = new Set(tightened);
  const keep = (names) => (names || []).filter((name) => !gone.has(name));
  return Object.assign({}, baseline, { failed: keep(baseline.failed), skipped: keep(baseline.skipped), flaky: keep(baseline.flaky) });
}

/**
 * The verdict of a line with result files: judge(set, exit, baseline, { tightened }) -> { status: 'green'|'red', reasons, newFailed, newSkipped }.
 * baseline: the record of baseline.read(ctx) or null. tightened: baseline tests that passed in a green record and must pass from then on.
 * With a baseline of level none (no test suite yet), zero tests is not a reason for red.
 */
function judge(set, exit, baseline, options) {
  const reasons = [];
  const base = strictBaseline(baseline, options && options.tightened);
  if (!set || set.files.length === 0) return { status: 'red', reasons: ['no result file'], newFailed: [], newSkipped: [] };
  for (const problem of set.problems) reasons.push(`broken result file: ${problem}`);
  if (set.total === 0 && set.problems.length === 0 && !(baseline && baseline.level === 'none')) reasons.push('zero tests ran');
  const outside = baselineLib.outside(set.result, base);
  if (outside.failed.length > 0) reasons.push(`${outside.failed.length} failed`);
  if (outside.skipped.length > 0) reasons.push(`${outside.skipped.length} skipped outside the baseline`);
  if (exit !== 0 && set.failed === 0) reasons.push(`exit code ${exit} with no failed test in the result files`);
  return { status: reasons.length === 0 ? 'green' : 'red', reasons, newFailed: outside.failed, newSkipped: outside.skipped };
}

/** The verdict of a line without result files, by its exit code: 'green', 'red' or 'error' (124 timeout, 127 not started). */
function judgeExit(exit) {
  if (exit === 0) return 'green';
  return exit === 124 || exit === 127 ? 'error' : 'red';
}

/** Baseline tests (known failing or skipped) that passed in this set: they leave the baseline when the record is green. */
function tightened(set, baseline) {
  if (!baseline || baseline.kind === 'empty' || !set || !set.result) return [];
  const known = new Set([...(baseline.failed || []), ...(baseline.skipped || [])]);
  return [...new Set(set.result.tests.filter((test) => test.outcome === 'passed').map(baselineLib.testName).filter((name) => known.has(name)))].sort();
}

// #endregion

// #region Mixed rule

function failedOf(record) {
  const names = new Set(Array.isArray(record.failed) ? record.failed : []);
  for (const step of Array.isArray(record.steps) ? record.steps : []) {
    for (const name of Array.isArray(step.failed) ? step.failed : []) names.add(name);
  }
  return [...names].sort();
}

function sameTarget(a, b) {
  const same = (x, y) => (x === undefined || x === null ? null : String(x)) === (y === undefined || y === null ? null : String(y));
  return a.run !== b.run && b.finished === true && a.tree === b.tree && a.scope === b.scope && same(a.milestone, b.milestone) && same(a.task, b.task);
}

function runNumber(record) {
  const m = /(\d+)$/.exec(String(record.run || ''));
  return m ? Number(m[1]) : 0;
}

/**
 * The mixed rule: applyMixed(record, earlierRecords) -> the record.
 * Green now and tests failed in the last run on the same code tree and scope: status 'mixed' (it counts as red).
 * A second pass in a row: green with flaky: [names].
 */
function applyMixed(record, earlierRecords) {
  if (!record || record.status !== 'green') return record;
  const earlier = (Array.isArray(earlierRecords) ? earlierRecords : [])
    .filter((item) => item && sameTarget(record, item))
    .sort((a, b) => runNumber(b) - runNumber(a));
  const last = earlier[0];
  if (!last) return record;
  const merge = (names) => [...new Set([...(record.flaky || []), ...names])].sort();
  if (last.status === 'red' && failedOf(last).length > 0) {
    return Object.assign(record, { status: 'mixed', mixedFrom: last.run, wasFailed: failedOf(last) });
  }
  if (last.status === 'mixed') return Object.assign(record, { flaky: merge(last.wasFailed || []) });
  if (last.status === 'green' && Array.isArray(last.flaky) && last.flaky.length > 0) return Object.assign(record, { flaky: merge(last.flaky) });
  return record;
}

// #endregion

module.exports = { readRun, judge, judgeExit, applyMixed, tightened, countsOf, failedNames, failedOf, displayName, idPattern, normalizeId, MAX_NAMES };
