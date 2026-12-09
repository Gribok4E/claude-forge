'use strict';
const path = require('node:path');
const hash = require('./hash');
const jsonfile = require('./jsonfile');

const VERSION = 1;
const LEVELS = ['full', 'partial', 'none', 'empty'];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return ctx.feature;
}

// #region Files

/** Path of baseline.json of the feature. */
function file(ctx) {
  return path.join(needFeature(ctx).dir, 'baseline.json');
}

/** Path of the job file. It exists only while a baseline run is going. */
function jobFile(ctx) {
  return path.join(needFeature(ctx).dir, 'baseline.job.json');
}

/** The stored baseline record, or null when there is none or the file is broken. */
function read(ctx) {
  try {
    const record = jsonfile.readJson(file(ctx));
    return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
  } catch (err) {
    if (err.code === 'EDAMAGED') return null;
    throw err;
  }
}

/** Store a baseline record (atomic). Fills v, at and forge. */
function write(ctx, record) {
  const full = Object.assign({ v: VERSION }, record, { at: ctx.now().toISOString(), forge: ctx.version || null });
  jsonfile.writeJsonAtomic(file(ctx), full);
  return full;
}

/** The hash stored as verifyHash: docHash of the text inside the forge-verify block. */
function verifyHash(verifyBlockText) {
  return hash.docHash(typeof verifyBlockText === 'string' ? verifyBlockText : '');
}

// #endregion

// #region Compare

/**
 * Is the baseline good for this verify block: { ok, reason }.
 * Not ok: no record, the base commit of the control record differs from the one the run started from, or the verify block changed after the run.
 * @remarks After a sync, baseSha of the record is the new merge base and intakeSha keeps control.base.sha.
 */
function isFresh(ctx, verifyBlockText) {
  const control = needFeature(ctx).control;
  const record = read(ctx);
  const base = control.base && control.base.sha;
  if (!record) return { ok: false, reason: 'no baseline is recorded' };
  if (!base || (record.intakeSha || record.baseSha) !== base) return { ok: false, reason: 'the base commit changed after the baseline run' };
  if (record.kind !== 'empty' && record.verifyHash !== verifyHash(verifyBlockText)) return { ok: false, reason: 'the verify block changed after the baseline run' };
  return { ok: true, reason: null };
}

/** Full name of one test of a results.js result: "<className>.<name>", or the name alone. */
function testName(test) {
  const name = String((test && test.name) || '');
  const className = test && test.className ? String(test.className) : '';
  return className && !name.startsWith(className + '.') ? `${className}.${name}` : name;
}

function namesOf(result, outcome) {
  const tests = result && Array.isArray(result.tests) ? result.tests : [];
  return [...new Set(tests.filter((test) => test.outcome === outcome).map(testName))].sort();
}

/**
 * Failed and skipped tests of a result that the baseline does not explain: { failed, skipped }.
 * A test in the failed, skipped or flaky list of the baseline is inside. No baseline, or kind "empty": every one is outside.
 */
function outside(result, baseline) {
  const record = baseline && baseline.kind !== 'empty' ? baseline : {};
  const flaky = new Set(record.flaky || []);
  const failedBefore = new Set(record.failed || []);
  const skippedBefore = new Set(record.skipped || []);
  return {
    failed: namesOf(result, 'failed').filter((name) => !failedBefore.has(name) && !flaky.has(name)),
    skipped: namesOf(result, 'skipped').filter((name) => !skippedBefore.has(name) && !flaky.has(name)),
  };
}

function outcomes(result) {
  const out = new Map();
  for (const test of result && Array.isArray(result.tests) ? result.tests : []) {
    const name = testName(test);
    if (out.get(name) !== 'failed') out.set(name, test.outcome);
  }
  return out;
}

/** Names of the tests whose outcome differs between two runs, or that are in one run only. */
function flakyOf(first, second) {
  const a = outcomes(first);
  const b = outcomes(second);
  const out = [];
  for (const name of new Set([...a.keys(), ...b.keys()])) {
    if (a.get(name) !== b.get(name)) out.push(name);
  }
  return out.sort();
}

function redReason(input, total, failed, flaky) {
  const exits = Array.isArray(input.exits) ? input.exits : [];
  if (Array.isArray(input.mutates) && input.mutates.length > 0) return 'command changes tracked files: use its check form';
  const crash = exits.find((code) => code !== 0 && code !== 124);
  if (total === 0 && crash === 127) return 'the command was not found (exit 127) and no tests ran';
  if (total === 0 && crash !== undefined) return `the command crashed (exit ${crash}) and no tests ran`;
  const files = Array.isArray(input.files) ? input.files : [];
  const runs = Array.isArray(input.runs) ? input.runs.filter(Boolean) : [];
  const empty = runs.length > 0 && runs.every((run) => !(Number(run.total) > 0)) && files.length === runs.length && files.every((n) => n > 0);
  if (total === 0 && empty && exits.length > 0 && exits.every((code) => code === 0)) return null;
  if (total === 0) return 'no tests ran';
  if (exits.some((code) => code !== 0) && failed.length + flaky.length === 0) return 'command failed without a test result';
  return null;
}

/**
 * The verdict of a baseline run from its parts (no file is read):
 * judge({ runs: [result, result], exits: [code], mutates: [paths], cannotRun: [names], files: [result files per run] })
 * -> { status: 'ok'|'red', reason, runs, total, passed, failed, skipped, flaky, seen, mutates, level, cannotRun }. seen: the names of all tests that ran.
 * Failed and skipped tests are the known state: they do not make the baseline red.
 * Zero tests with exit 0 and a result file in every run is a known empty state (a repo with no tests yet), not red.
 */
function judge(input) {
  const runs = Array.isArray(input.runs) ? input.runs.filter(Boolean) : [];
  const last = runs[runs.length - 1] || { tests: [], total: 0, passed: 0 };
  const flaky = runs.length > 1 ? flakyOf(runs[0], last) : [];
  const failed = [...new Set(runs.flatMap((run) => namesOf(run, 'failed')))].filter((name) => !flaky.includes(name)).sort();
  const skipped = [...new Set(runs.flatMap((run) => namesOf(run, 'skipped')))].filter((name) => !flaky.includes(name)).sort();
  const total = runs.length === 0 ? 0 : Math.min(...runs.map((run) => Number(run.total) || 0));
  const cannotRun = Array.isArray(input.cannotRun) ? input.cannotRun : [];
  const seen = [...new Set(runs.flatMap((run) => [...outcomes(run).keys()]))].sort();
  const reason = redReason(input, total, failed, flaky);
  return {
    status: reason ? 'red' : 'ok',
    reason,
    runs: runs.length,
    total,
    passed: Number(last.passed) || 0,
    failed,
    skipped,
    flaky,
    seen,
    mutates: Array.isArray(input.mutates) ? input.mutates.slice().sort() : [],
    level: cannotRun.length > 0 ? 'partial' : 'full',
    cannotRun,
  };
}

/**
 * Keep a new record inside the known lists of the record that stood at gate approval: { record, dropped }.
 * old: the stored record; its approvedRef, when present, is the reference, else the record itself.
 * A name stays in failed, skipped or flaky only when it was failed, skipped or flaky in the reference, or did not run there (it came with a newer base).
 * @remarks A reference without "seen" lets no new name in. The dropped names are stored as notExcused, so verify keeps them red.
 * The new record keeps the reference as approvedRef, so a later run cannot widen the lists either.
 */
function clamp(record, old) {
  const reference = old && (old.approvedRef || old);
  if (!reference || reference.kind !== 'run' || reference.status !== 'ok') return { record, dropped: [] };
  const known = new Set([...(reference.failed || []), ...(reference.skipped || []), ...(reference.flaky || [])]);
  const seen = Array.isArray(reference.seen) ? new Set(reference.seen) : null;
  const allowed = (name) => known.has(name) || (seen !== null && !seen.has(name));
  const dropped = new Set();
  const keep = (list) => (list || []).filter((name) => {
    if (allowed(name)) return true;
    dropped.add(name);
    return false;
  });
  const out = Object.assign({}, record, { failed: keep(record.failed), skipped: keep(record.skipped), flaky: keep(record.flaky) });
  out.notExcused = [...dropped].sort();
  out.approvedRef = {
    kind: reference.kind, status: reference.status, failed: reference.failed || [], skipped: reference.skipped || [], flaky: reference.flaky || [],
    seen: Array.isArray(reference.seen) ? reference.seen : null,
  };
  return { record: out, dropped: out.notExcused };
}

/** The record of a new product with nothing to run. */
function emptyRecord(baseSha) {
  return {
    kind: 'empty', status: 'ok', baseSha, commands: [], verifyHash: null, runs: 0, total: 0, passed: 0, failed: [], skipped: [], flaky: [],
    mutates: [], level: 'empty', cannotRun: [], durationMs: [], warnings: 0, reason: null,
  };
}

/** The data of the event baseline.recorded for a record (counts only). */
function eventData(record) {
  return {
    ok: record.status === 'ok',
    status: record.status,
    total: record.total || 0,
    failed: (record.failed || []).length,
    skipped: (record.skipped || []).length,
    flaky: (record.flaky || []).length,
    level: record.level,
    warnings: Number(record.warnings) || 0,
  };
}

// #endregion

module.exports = { VERSION, LEVELS, file, jobFile, read, write, verifyHash, isFresh, testName, outside, flakyOf, judge, clamp, emptyRecord, eventData };
