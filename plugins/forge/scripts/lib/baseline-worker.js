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
const MAX_MUTATES = 200;
const LOG_NAME = 'baseline.log';
const START_SLACK_MS = 60 * 1000;
const SETUP_MS = 30 * 60 * 1000;
const TASK_RESULTS = '.forge-task-results';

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

/** The start time of a running process in ms, or null when it cannot be read. */
function processStartMs(pid) {
  if (process.platform === 'win32') return null;
  const r = require('./proc').run('ps', ['-o', 'etime=', '-p', String(pid)], { timeoutMs: 2000, env: { LC_ALL: 'C' } });
  const match = r.code === 0 && /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(r.stdout || '');
  if (!match) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part || 0));
  return Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** The longest time a job of this plan may run: every command of both runs and the task check at its timeout, plus setup. */
function maxAgeMs(job) {
  const plan = (job && job.plan) || {};
  const lines = (Array.isArray(plan.commands) ? plan.commands.length : 1) * RUNS + (Array.isArray(plan.taskCommands) ? plan.taskCommands.length : 0);
  return Math.max(1, lines) * (Number(plan.timeoutSec) || DEFAULT_TIMEOUT_S) * 1000 + SETUP_MS;
}

/**
 * True when the process of a job file still runs this job.
 * @remarks A live pid is not trusted when the job is older than its longest run, or the process started after the pid was written: the pid was reused.
 */
function jobAlive(job) {
  if (!job || !pidAlive(job.pid)) return false;
  const since = Date.parse(job.pidAt || job.startedAt);
  if (!Number.isFinite(since)) return true;
  if (Date.now() - since > maxAgeMs(job)) return false;
  const start = processStartMs(job.pid);
  return start === null || start - START_SLACK_MS <= since;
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

/** The folder the result globs start from: the cwd key inside the worktree, the same folder verify reads them from. */
function resultRoot(worktree, plan) {
  const cwd = insideOf(worktree, plan.cwd || '.');
  if (!cwd) throw fail('ECWD', 'the cwd key points outside the repo');
  return cwd;
}

function clearResults(root, globs) {
  for (const name of findFiles(root, globs)) fs.rmSync(path.join(root, ...name.split('/')), { force: true });
}

function parseResults(root, globs, log) {
  const list = [];
  let broken = 0;
  for (const name of findFiles(root, globs)) {
    try {
      list.push(results.parseResultFile(path.join(root, ...name.split('/'))));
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

/** A test for repo-relative paths: true when the path, seen from cwd, matches a result glob. */
function resultTest(worktree, cwd, globs) {
  const matches = diff.anyGlob(globs);
  const prefix = path.relative(worktree, cwd).split(path.sep).join('/');
  return (name) => {
    if (!prefix) return matches(name);
    return name.startsWith(prefix + '/') && matches(name.slice(prefix.length + 1));
  };
}

async function runCommands(worktree, plan, state, log, tag) {
  const cwd = resultRoot(worktree, plan);
  const isResult = resultTest(worktree, cwd, state.globs);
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
  const root = resultRoot(worktree, plan);
  const runs = [];
  const files = [];
  const durationMs = [];
  for (let n = 1; n <= RUNS; n += 1) {
    phase('run' + n);
    clearResults(root, globs);
    durationMs.push(await runCommands(worktree, plan, state, log, 'run' + n));
    const parsed = parseResults(root, globs, log);
    warnings += parsed.warnings;
    log(`[run${n}] ${parsed.files} result files, ${parsed.result.total} tests`);
    runs.push(parsed.result);
    files.push(parsed.files);
  }
  phase('task');
  const taskCheck = await checkTaskLine(worktree, plan, state, log);
  return { runs, files, exits: state.exits, mutates: state.mutates, durationMs, warnings, timedOut: state.timedOut, taskCheck };
}

/**
 * Run the task line once, the way verify runs it, and count its result files: { ran, files, exit }.
 * It runs only when the task line differs from the baseline commands, and not for level none.
 */
async function checkTaskLine(worktree, plan, state, log) {
  const lines = Array.isArray(plan.taskCommands) ? plan.taskCommands : [];
  if (plan.none || lines.length === 0 || lines.join('\n') === plan.commands.join('\n')) return { ran: false, files: 0, exit: null };
  const runner = require('./runner');
  const cwd = resultRoot(worktree, plan);
  const contract = { verify: { results: plan.results } };
  const resultsDir = path.join(worktree, TASK_RESULTS);
  clearResults(cwd, state.globs);
  let files = 0;
  let exit = 0;
  for (const line of lines) {
    const parsed = plandoc.tokenize(line);
    if (parsed.error || parsed.tokens.length === 0) throw fail('ECOMMAND', `the command cannot be read: ${line}`);
    log(`[task] $ ${line}`);
    const r = await runner.runLine(parsed.tokens, {
      cwd, env: envOf(plan), resultsDir, logFile: state.logFile, scope: 'task', timeoutMs: state.timeoutMs, contract,
    });
    if (r.exit !== 0 && exit === 0) exit = r.exit;
    files += runner.collectResults(contract, { cwd, resultsDir, sinceMs: r.startedMs }).length;
  }
  log(`[task] ${files} result files, exit ${exit}`);
  return { ran: true, files, exit };
}

function noneReason(verdict) {
  if (verdict.mutates.length > 0) return verdict.reason;
  if (verdict.total > 0) return `level none is only for a repo with no tests, but the verify block ran ${verdict.total} tests`;
  return null;
}

function taskReason(check) {
  if (!check || !check.ran || check.files > 0) return null;
  return `the task line wrote no result file for the results key (exit ${check.exit}). Add a test reporter to the task line, for example dotnet test --logger trx --results-directory TestResults`;
}

const ZERO_TESTS = /^(?:no tests ran|the command crashed \(exit \d+\) and no tests ran)$/;

/**
 * The baseline record of a finished run (not stored yet). plan.none: the user chose "no tests"; zero tests is then level none.
 * @remarks plan.noneKnown: the user said so before for the same base commit. A run with tests, or with a command that is wrong, is then judged as usual.
 */
function recordOf(plan, parts) {
  const verdict = baseline.judge({ runs: parts.runs, files: parts.files, exits: parts.exits, mutates: parts.mutates, cannotRun: plan.cannotRun });
  let reason = verdict.reason === 'command failed without a test result' && parts.timedOut
    ? `command timed out after ${Number(plan.timeoutSec) || DEFAULT_TIMEOUT_S} seconds`
    : verdict.reason;
  const none = plan.none || Boolean(plan.noneKnown && verdict.total === 0 && (!reason || ZERO_TESTS.test(reason)));
  if (none) reason = noneReason(verdict);
  if (!reason && !none) reason = taskReason(parts.taskCheck);
  const level = none ? 'none' : plan.partial ? 'partial' : verdict.level;
  return {
    kind: 'run', status: reason ? 'red' : 'ok', baseSha: plan.baseSha, intakeSha: plan.intakeSha || plan.baseSha, baseBranch: plan.baseBranch || null,
    commands: plan.commands, verifyHash: plan.verifyHash,
    runs: verdict.runs, total: verdict.total, passed: verdict.passed, failed: verdict.failed, skipped: verdict.skipped, flaky: verdict.flaky, seen: verdict.seen,
    mutates: verdict.mutates.slice(0, MAX_MUTATES), level, cannotRun: verdict.cannotRun,
    durationMs: parts.durationMs, warnings: parts.warnings, reason,
  };
}

/** The red record of a run that could not finish. */
function failedRecord(plan, message) {
  const record = recordOf(plan, { runs: [], exits: [], mutates: [], durationMs: [], warnings: 0, timedOut: false });
  return Object.assign(record, { status: 'red', reason: `the baseline run could not finish: ${oneLine(message).slice(0, 200)}` });
}

/**
 * Do the whole job of the job file: run, remove the worktree, store baseline.json, append baseline.recorded, delete the job file.
 * The job file goes last: the command that waits for it reads the event right after.
 * Returns the stored record, or null when the job file is missing or not a job.
 */
async function work(ctx) {
  const job = readJob(ctx);
  if (!job || !job.plan || !Array.isArray(job.plan.commands)) return null;
  const mine = Object.assign({}, job, { pid: process.pid, pidAt: new Date().toISOString() });
  writeJob(ctx, mine);
  let record;
  try {
    const parts = await execute(ctx, mine, (phase) => writeJob(ctx, Object.assign(mine, { phase })));
    record = recordOf(job.plan, parts);
    if (job.plan.frozen) record = baseline.clamp(record, baseline.read(ctx)).record;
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
  try {
    ctx.append('baseline.recorded', baseline.eventData(stored));
  } finally {
    dropJob(ctx);
  }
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
  RUNS, DEFAULT_TIMEOUT_S, logFile, readJob, writeJob, dropJob, pidAlive, jobAlive, worktreePath, isBaselineFolder, dropWorktree,
  findFiles, copyLocalSetup, execute, recordOf, failedRecord, work, main,
};
