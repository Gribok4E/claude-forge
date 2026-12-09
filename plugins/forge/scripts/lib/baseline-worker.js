'use strict';
const fs = require('node:fs');
const path = require('node:path');
const baseline = require('./baseline');
const created = require('./created');
const diff = require('./diff');
const gitlib = require('./git');
const jsonfile = require('./jsonfile');
const paths = require('./paths');
const plandoc = require('./plandoc');
const proc = require('./proc');
const results = require('./results');

const RUNS = 2;
const DEFAULT_TIMEOUT_S = 1200;
const MAX_OUTPUT = 256 * 1024 * 1024;
const MAX_NAMES = 200;
const LOG_NAME = 'baseline.log';

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

// #region Job file

/** Path of the log of the baseline run. */
function logFile(ctx) {
  return path.join(ctx.feature.paths.logs, LOG_NAME);
}

/** The job file content, or null when there is none or it is broken. */
function readJob(ctx) {
  try {
    const job = jsonfile.readJson(baseline.jobFile(ctx));
    return job && typeof job === 'object' && !Array.isArray(job) ? job : null;
  } catch (err) {
    if (err.code === 'EDAMAGED') return { pid: null, startedAt: null, worktree: null, phase: 'broken' };
    throw err;
  }
}

function writeJob(ctx, job) {
  jsonfile.writeJsonAtomic(baseline.jobFile(ctx), job);
  return job;
}

function dropJob(ctx) {
  fs.rmSync(baseline.jobFile(ctx), { force: true });
}

/** True when a process with this pid exists. */
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// #endregion

// #region Worktree

/** Folder of the throwaway worktree for a base commit: <temp root>/baseline-<sha8>. */
function worktreePath(ctx, baseSha) {
  return path.join(ctx.tempRoot, 'baseline-' + String(baseSha).slice(0, 8));
}

/** True when dir is a baseline folder directly under the temp root of this repo. */
function isBaselineFolder(ctx, dir) {
  return typeof dir === 'string' && path.isAbsolute(dir) && paths.same(path.dirname(dir), ctx.tempRoot) && /^baseline-[0-9a-f]{4,40}$/.test(path.basename(dir));
}

/**
 * Remove the throwaway worktree and mark its created.jsonl entry: true when the folder is gone.
 * @remarks It removes only a baseline folder under the temp root of this repo. Any other path is left alone.
 */
function dropWorktree(ctx, dir, how) {
  if (!isBaselineFolder(ctx, dir)) return false;
  const top = ctx.repo.top;
  gitlib.git(top, ['worktree', 'unlock', dir]);
  gitlib.git(top, ['worktree', 'remove', '--force', dir]);
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  gitlib.git(top, ['worktree', 'prune']);
  const gone = !fs.existsSync(dir);
  if (gone) {
    try {
      created.markRemoved(ctx, dir, { how: how || 'baseline' });
    } catch (err) {
      return gone;
    }
  }
  return gone;
}

function addWorktree(ctx, dir, baseSha) {
  if (fs.existsSync(dir)) dropWorktree(ctx, dir, 'baseline leftover');
  created.add(ctx, { kind: 'worktree', path: dir, scope: 'run', meta: { purpose: 'baseline' } });
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  const add = require('./cleanroom').cloneAt(ctx.repo.top, dir, baseSha);
  if (add.code !== 0) throw fail('EWORKTREE', `git clone failed: ${oneLine(add.stderr).slice(0, 300)}`);
}

// #endregion

// #region Run

function insideOf(root, rel) {
  const target = path.resolve(root, ...String(rel).split(/[\\/]/));
  return paths.isInside(target, root) ? target : null;
}

/** Copy the local-setup files of the main checkout into the worktree: the names that are missing. Names are logged, content never. */
function copyLocalSetup(top, worktree, names, log) {
  const missing = [];
  for (const name of names || []) {
    const from = insideOf(top, name);
    const to = insideOf(worktree, name);
    if (!from || !to || !fs.existsSync(from)) {
      missing.push(name);
      log(`local-setup: ${name} is missing in the main checkout`);
      continue;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(from, to, { recursive: true });
    log(`local-setup: copied ${name}`);
  }
  return missing;
}

function resultSpecs(lines) {
  return (lines || []).map((line) => /^(.*\S)\s+(trx|junit)$/.exec(String(line).trim())).filter(Boolean).map((m) => m[1].replace(/\\/g, '/').replace(/^\.\//, ''));
}

function walk(dir, rel, out) {
  let items = [];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return out;
  }
  for (const item of items) {
    const name = rel ? `${rel}/${item.name}` : item.name;
    if (item.isSymbolicLink()) continue;
    if (item.isDirectory()) {
      if (item.name !== '.git') walk(path.join(dir, item.name), name, out);
    } else if (item.isFile()) {
      out.push(name);
    }
  }
  return out;
}

/** Repo-relative files under root that match one of the globs. Only the fixed start folder of each glob is read. */
function findFiles(root, globs) {
  const found = new Set();
  for (const glob of globs) {
    const parts = glob.split('/');
    const fixed = [];
    while (parts.length > 1 && !/[*?{]/.test(parts[0])) fixed.push(parts.shift());
    const start = insideOf(root, fixed.join('/') || '.');
    if (!start) continue;
    const matches = diff.anyGlob([glob]);
    for (const name of walk(start, fixed.join('/'), [])) if (matches(name)) found.add(name);
  }
  return [...found].sort();
}

function clearResults(worktree, globs) {
  for (const name of findFiles(worktree, globs)) fs.rmSync(path.join(worktree, ...name.split('/')), { force: true });
}

function parseResults(worktree, globs, log) {
  const list = [];
  let broken = 0;
  for (const name of findFiles(worktree, globs)) {
    try {
      list.push(results.parseResultFile(path.join(worktree, ...name.split('/'))));
    } catch (err) {
      broken += 1;
      log(`result file ${name} cannot be read (${err.code || 'error'})`);
    }
  }
  const merged = results.mergeResults(list);
  return { result: merged, files: list.length, warnings: broken + (merged.warnings || []).length };
}

function trackedChanges(worktree) {
  return gitlib.statusPorcelain(worktree).filter((entry) => !(entry.x === '?' && entry.y === '?') && entry.x !== '!').map((entry) => entry.path);
}

function envOf(plan) {
  const env = Object.assign({}, plan.runEnv);
  for (const item of plan.env || []) {
    const at = String(item).indexOf('=');
    if (at > 0) env[item.slice(0, at)] = item.slice(at + 1);
  }
  return env;
}

async function runCommands(worktree, plan, state, log, tag) {
  const cwd = insideOf(worktree, plan.cwd || '.');
  if (!cwd) throw fail('ECWD', 'the cwd key points outside the repo');
  const isResult = diff.anyGlob(state.globs);
  require('./runner').makeResultFolders({ results: plan.results }, cwd);
  let ms = 0;
  for (const line of plan.commands) {
    const parsed = plandoc.tokenize(line);
    if (parsed.error || parsed.tokens.length === 0) throw fail('ECOMMAND', `the command cannot be read: ${line}`);
    log(`[${tag}] $ ${line}`);
    const r = await proc.runAsync(parsed.tokens[0], parsed.tokens.slice(1), {
      cwd, env: envOf(plan), timeoutMs: state.timeoutMs, logFile: state.logFile, maxBuffer: MAX_OUTPUT,
    });
    ms += r.durationMs;
    state.exits.push(r.code);
    if (r.timedOut) state.timedOut = true;
    log(`[${tag}] exit ${r.code} in ${r.durationMs} ms${r.timedOut ? ' (timed out)' : ''}`);
    for (const name of trackedChanges(worktree)) {
      if (!state.before.has(name) && !isResult(name) && !state.mutates.includes(name)) state.mutates.push(name);
    }
  }
  return ms;
}

/**
 * Run the plan of a job in a new throwaway worktree: the parts for baseline.judge plus durationMs, warnings, timedOut.
 * plan: { baseSha, commands, cwd, env, runEnv, results, localSetup, timeoutSec }. onPhase(name) is called for setup, run1, run2.
 */
async function execute(ctx, job, onPhase) {
  const plan = job.plan;
  const worktree = job.worktree;
  const file = logFile(ctx);
  const log = (text) => fs.appendFileSync(file, text + '\n');
  if (!isBaselineFolder(ctx, worktree)) throw fail('EWORKTREE', 'the job names a folder that is not a baseline worktree');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const phase = onPhase || (() => {});
  phase('setup');
  addWorktree(ctx, worktree, plan.baseSha);
  const globs = resultSpecs(plan.results);
  const state = {
    globs, exits: [], mutates: [], timedOut: false, logFile: file, before: new Set(),
    timeoutMs: (Number(plan.timeoutSec) || DEFAULT_TIMEOUT_S) * 1000,
  };
  let warnings = copyLocalSetup(ctx.repo.top, worktree, plan.localSetup, log).length;
  state.before = new Set(trackedChanges(worktree));
  const runs = [];
  const files = [];
  const durationMs = [];
  for (let n = 1; n <= RUNS; n += 1) {
    phase('run' + n);
    clearResults(worktree, globs);
    durationMs.push(await runCommands(worktree, plan, state, log, 'run' + n));
    const parsed = parseResults(worktree, globs, log);
    warnings += parsed.warnings;
    log(`[run${n}] ${parsed.files} result files, ${parsed.result.total} tests`);
    runs.push(parsed.result);
    files.push(parsed.files);
  }
  return { runs, files, exits: state.exits, mutates: state.mutates, durationMs, warnings, timedOut: state.timedOut };
}

function capped(list) {
  return Array.isArray(list) ? list.slice(0, MAX_NAMES) : [];
}

/** The baseline record of a finished run (not stored yet). */
function recordOf(plan, parts) {
  const verdict = baseline.judge({ runs: parts.runs, files: parts.files, exits: parts.exits, mutates: parts.mutates, cannotRun: plan.cannotRun });
  const reason = verdict.reason === 'command failed without a test result' && parts.timedOut
    ? `command timed out after ${Number(plan.timeoutSec) || DEFAULT_TIMEOUT_S} seconds`
    : verdict.reason;
  return {
    kind: 'run', status: verdict.status, baseSha: plan.baseSha, baseBranch: plan.baseBranch || null, commands: plan.commands, verifyHash: plan.verifyHash,
    runs: verdict.runs, total: verdict.total, passed: verdict.passed, failed: capped(verdict.failed), skipped: capped(verdict.skipped), flaky: capped(verdict.flaky),
    mutates: capped(verdict.mutates), level: plan.partial ? 'partial' : verdict.level, cannotRun: verdict.cannotRun,
    durationMs: parts.durationMs, warnings: parts.warnings, reason,
  };
}

/** The red record of a run that could not finish. */
function failedRecord(plan, message) {
  const record = recordOf(plan, { runs: [], exits: [], mutates: [], durationMs: [], warnings: 0, timedOut: false });
  return Object.assign(record, { status: 'red', reason: `the baseline run could not finish: ${oneLine(message).slice(0, 200)}` });
}

/**
 * Do the whole job of the job file: run, remove the worktree, store baseline.json, delete the job file, append baseline.recorded.
 * Returns the stored record, or null when the job file is missing or not a job.
 */
async function work(ctx) {
  const job = readJob(ctx);
  if (!job || !job.plan || !Array.isArray(job.plan.commands)) return null;
  const mine = Object.assign({}, job, { pid: process.pid });
  writeJob(ctx, mine);
  let record;
  try {
    const parts = await execute(ctx, mine, (phase) => writeJob(ctx, Object.assign(mine, { phase })));
    record = recordOf(job.plan, parts);
  } catch (err) {
    record = failedRecord(job.plan, (err && err.message) || err);
    try {
      fs.appendFileSync(logFile(ctx), `error: ${oneLine((err && err.stack) || err)}\n`);
    } catch (cause) {
      record.warnings += 1;
    }
  }
  dropWorktree(ctx, job.worktree, 'baseline run');
  const stored = baseline.write(ctx, record);
  dropJob(ctx);
  ctx.append('baseline.recorded', baseline.eventData(stored));
  return stored;
}

// #endregion

function argOf(argv, name) {
  const at = argv.indexOf(name);
  return at >= 0 && typeof argv[at + 1] === 'string' ? argv[at + 1] : null;
}

async function main(argv) {
  const top = argOf(argv, '--top');
  const feature = argOf(argv, '--feature');
  if (!top || !feature) return 2;
  const sink = { write() { return true; } };
  const ctx = require('./ctx').createCtx({ cwd: top, origin: 'cli', command: 'baseline', stream: sink });
  if (!ctx.feature || ctx.feature.name !== feature) return 1;
  const stored = await work(ctx);
  return stored && stored.status === 'ok' ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, () => {
    process.exitCode = 1;
  });
}

module.exports = {
  RUNS, DEFAULT_TIMEOUT_S, logFile, readJob, writeJob, dropJob, pidAlive, worktreePath, isBaselineFolder, dropWorktree,
  findFiles, copyLocalSetup, execute, recordOf, failedRecord, work, main,
};
