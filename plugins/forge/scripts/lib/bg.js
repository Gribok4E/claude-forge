'use strict';
const fs = require('node:fs');
const path = require('node:path');
const jsonfile = require('./jsonfile');

const VERSION = 1;
const JOB_NAME = /^[a-z][a-z0-9-]*$/;
const WHENS = ['always', 'targetsConfirmed', 'hasStack'];
const MILESTONE_GATE = /^m[1-9][0-9]*$/;
const MILESTONE_KEY = 'mN';
const GATE_MARK = '{gate}';
const SETTLE_MS = 300;
const LAUNCHERS = ['dev', 'dev.cmd'];
const OFF_VALUES = ['off', '0', 'false'];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

// #region Files

function needFeature(ctx) {
  if (!ctx || !ctx.feature) throw fail('EBG_NO_FEATURE', 'no feature is active in this checkout');
  return ctx.feature;
}

function needName(job) {
  if (typeof job !== 'string' || !JOB_NAME.test(job)) throw fail('EBG_NAME', `bad job name "${oneLine(job).slice(0, 40)}"`);
  return job;
}

function jobsDir(ctx) {
  return path.join(ctx.feature.dir, 'bg');
}

function jobFile(ctx, job) {
  return path.join(jobsDir(ctx), job + '.json');
}

function logRelOf(job) {
  return `logs/bg-${job}.log`;
}

function logFile(ctx, job) {
  const logs = (ctx.feature.paths && ctx.feature.paths.logs) || path.join(ctx.feature.dir, 'logs');
  return path.join(logs, `bg-${job}.log`);
}

function readRecord(file) {
  try {
    const record = jsonfile.readJson(file);
    return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
  } catch (err) {
    return null;
  }
}

function writeRecord(ctx, record) {
  fs.mkdirSync(jobsDir(ctx), { recursive: true });
  jsonfile.writeJsonAtomic(jobFile(ctx, record.job), record);
}

function nowDate(ctx) {
  const now = typeof ctx.now === 'function' ? ctx.now() : new Date();
  return now instanceof Date ? now : new Date(now);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function stateOf(record) {
  if (record.endedAt) return record.code === 0 ? 'ok' : 'failed';
  return pidAlive(record.pid) ? 'running' : 'lost';
}

/** True when a child of this process has ended and waits to be collected. Windows has no such state. */
function isEndedChild(pid) {
  if (process.platform === 'win32') return false;
  try {
    const res = require('node:child_process').spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', timeout: 5000, windowsHide: true });
    return res.status === 0 && /^Z/i.test(String(res.stdout).trim());
  } catch (err) {
    return false;
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// #endregion

// #region Start and finish

function append(ctx, type, data) {
  try {
    ctx.append(type, data);
  } catch (err) {
    return false;
  }
  return true;
}

function isOff(ctx) {
  const value = ctx.env && ctx.env.FORGE_BG;
  return typeof value === 'string' && OFF_VALUES.includes(value.toLowerCase());
}

/**
 * Start one detached forgectl call: startJob(ctx, { job, argv, gate }) -> { pid, logRel, already }.
 * @remarks A job that still runs is not started again. Nothing waits for the job. Codes: EBG_NO_FEATURE, EBG_NAME, EBG_ARGV, ESTART.
 */
function startJob(ctx, spec) {
  needFeature(ctx);
  const job = needName(spec && spec.job);
  const argv = spec.argv;
  if (!Array.isArray(argv) || argv.length === 0 || argv.some((arg) => typeof arg !== 'string')) throw fail('EBG_ARGV', `job ${job} has no command`);
  const logRel = logRelOf(job);
  const old = readRecord(jobFile(ctx, job));
  if (old && !old.endedAt && pidAlive(old.pid)) return { pid: old.pid, logRel, already: true };

  const gate = typeof spec.gate === 'string' ? spec.gate : null;
  const record = { v: VERSION, job, argv, pid: null, gate, startedAt: nowDate(ctx).toISOString(), endedAt: null, code: null, logRel };
  writeRecord(ctx, record);
  const log = logFile(ctx, job);
  fs.rmSync(log, { force: true });
  const started = require('./proc').startDetached(process.execPath, [path.join(ctx.pluginRoot, 'scripts', 'cli.js'), ...argv], {
    cwd: ctx.cwd,
    env: Object.assign({}, ctx.env === process.env ? null : ctx.env, { FORGE_BG_JOB: job }),
    logFile: log,
  });
  const fresh = readRecord(jobFile(ctx, job)) || record;
  if (fresh.startedAt === record.startedAt) writeRecord(ctx, Object.assign({}, fresh, { pid: started.pid }));
  append(ctx, 'bg.started', { job, pid: started.pid, gate });
  return { pid: started.pid, logRel, already: false };
}

/**
 * Close the record of a job: finishJob(ctx, job, code) -> the record, or null when there is nothing to close.
 * @remarks cli.js calls it at exit when FORGE_BG_JOB is set. A closed record stays as it is.
 */
function finishJob(ctx, job, code) {
  if (!ctx || !ctx.feature || typeof job !== 'string' || !JOB_NAME.test(job)) return null;
  const record = readRecord(jobFile(ctx, job));
  if (!record || record.endedAt) return null;
  const ended = nowDate(ctx);
  const startedMs = Date.parse(record.startedAt);
  const ms = Number.isFinite(startedMs) ? Math.max(0, ended.getTime() - startedMs) : null;
  const exit = Number.isInteger(code) ? code : 1;
  const closed = Object.assign({}, record, { pid: Number.isInteger(record.pid) ? record.pid : process.pid, endedAt: ended.toISOString(), code: exit, ms });
  writeRecord(ctx, closed);
  append(ctx, 'bg.ended', { job, code: exit, ms });
  return closed;
}

// #endregion

// #region List

function viewOf(record, now) {
  const state = stateOf(record);
  const startedMs = Date.parse(record.startedAt);
  let ms = null;
  if (record.endedAt) ms = Number.isFinite(record.ms) ? record.ms : null;
  else if (state === 'running' && Number.isFinite(startedMs)) ms = Math.max(0, now - startedMs);
  return {
    job: record.job, state, code: record.endedAt ? record.code : null, ms, logRel: record.logRel || logRelOf(record.job),
    gate: record.gate || null, pid: Number.isInteger(record.pid) ? record.pid : null, startedAt: record.startedAt || null,
  };
}

/**
 * The jobs of the feature, by name: listJobs(ctx) -> [{ job, state: 'running'|'ok'|'failed'|'lost', code, ms, logRel, gate, pid, startedAt }].
 * @remarks 'lost' means: no end record and the process is gone. No feature gives an empty list.
 */
function listJobs(ctx) {
  if (!ctx || !ctx.feature) return [];
  let names = [];
  try {
    names = fs.readdirSync(jobsDir(ctx));
  } catch (err) {
    return [];
  }
  const now = nowDate(ctx).getTime();
  const out = [];
  for (const name of names.filter((file) => file.endsWith('.json') && JOB_NAME.test(file.slice(0, -5))).sort()) {
    const record = readRecord(path.join(jobsDir(ctx), name));
    if (!record || record.job !== name.slice(0, -5)) continue;
    out.push(viewOf(record, now));
  }
  return out;
}

// #endregion

// #region Gate jobs

/** Read rules/parallel.json of the plugin: the whole object. Throws EBG_RULES. */
function loadRules(pluginRoot) {
  const file = path.join(pluginRoot, 'rules', 'parallel.json');
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch (err) {
    throw fail('EBG_RULES', `rules/parallel.json cannot be read (${oneLine(err.message)})`);
  }
  if (!data || typeof data !== 'object' || !data.gateJobs || typeof data.gateJobs !== 'object') throw fail('EBG_RULES', 'rules/parallel.json has no gateJobs');
  return data;
}

function gateKey(gate) {
  return MILESTONE_GATE.test(String(gate)) ? MILESTONE_KEY : String(gate);
}

function commandExists(ctx, name) {
  return JOB_NAME.test(String(name)) && fs.existsSync(path.join(ctx.pluginRoot, 'scripts', 'commands', name + '.js'));
}

/** True when the checkout has a launcher (./dev or dev.cmd). The launcher library of the plugin wins when it exists. */
function hasStack(ctx) {
  if (!ctx.repo) return false;
  try {
    const launcher = require('./launcher');
    if (typeof launcher.findLauncher === 'function') return Boolean(launcher.findLauncher(ctx.repo.top));
  } catch (err) {
    if (err.code !== 'MODULE_NOT_FOUND') return false;
  }
  return LAUNCHERS.some((name) => {
    try {
      return fs.statSync(path.join(ctx.repo.top, name)).isFile();
    } catch (err) {
      return false;
    }
  });
}

function targetsConfirmed(ctx) {
  try {
    return require('./targets').guard(ctx, 'integration').ok === true;
  } catch (err) {
    return false;
  }
}

function factsOf(ctx, facts) {
  const cache = Object.assign({}, facts);
  const readers = { always: () => true, targetsConfirmed: () => targetsConfirmed(ctx), hasStack: () => hasStack(ctx) };
  return (when) => {
    if (cache[when] === undefined) cache[when] = readers[when] ? Boolean(readers[when]()) : false;
    return cache[when];
  };
}

/**
 * The job table of one gate: pickGateJobs(ctx, gate, { rules, facts }) -> [{ job, argv, when, skip }].
 * @remarks skip is null, 'when' (the condition does not hold) or 'no-command' (the command is not in this plugin copy). facts: { targetsConfirmed, hasStack } replaces the checks.
 */
function pickGateJobs(ctx, gate, options) {
  const opts = options || {};
  const rules = opts.rules || loadRules(ctx.pluginRoot);
  const rows = rules.gateJobs[gateKey(gate)];
  if (!Array.isArray(rows)) return [];
  const holds = factsOf(ctx, opts.facts);
  return rows.filter((row) => row && typeof row.job === 'string' && Array.isArray(row.argv)).map((row) => {
    const argv = row.argv.map((arg) => String(arg).split(GATE_MARK).join(String(gate)));
    let skip = null;
    if (!commandExists(ctx, argv[0])) skip = 'no-command';
    else if (!WHENS.includes(row.when) || !holds(row.when)) skip = 'when';
    return { job: row.job, argv, when: row.when, skip };
  });
}

function reportGone(ctx, row) {
  if (!ctx.out || typeof ctx.out.line !== 'function') return;
  ctx.out.line(`check: the background job ${row.job} did not stay alive. Run it with the Bash option run_in_background: forgectl ${row.argv.join(' ')}`);
}

/**
 * Start the jobs of a proposed gate: startGateJobs(ctx, gate, { rules, facts, settleMs }) -> [{ job, pid, already, gone }].
 * @remarks Starts nothing without a feature, for a test ctx without options.force, and when FORGE_BG is off. A job that is gone after 300 ms with no end record gets one output line.
 */
function startGateJobs(ctx, gate, options) {
  const opts = options || {};
  if (!ctx || !ctx.feature || isOff(ctx)) return [];
  if (ctx.origin === 'test' && !opts.force) return [];
  const started = [];
  for (const row of pickGateJobs(ctx, gate, opts).filter((item) => item.skip === null)) {
    try {
      const res = startJob(ctx, { job: row.job, argv: row.argv, gate: String(gate) });
      started.push({ job: row.job, pid: res.pid, already: res.already, gone: false, argv: row.argv });
    } catch (err) {
      started.push({ job: row.job, pid: null, already: false, gone: true, argv: row.argv });
    }
  }
  const settle = Number.isFinite(opts.settleMs) ? opts.settleMs : SETTLE_MS;
  if (settle > 0 && started.some((row) => !row.already && !row.gone)) sleepSync(settle);
  for (const row of started) {
    if (!row.gone && !row.already) {
      const record = readRecord(jobFile(ctx, row.job));
      row.gone = !record || (!record.endedAt && (!pidAlive(row.pid) || isEndedChild(row.pid)));
    }
    if (row.gone) reportGone(ctx, row);
  }
  return started.map(({ job, pid, already, gone }) => ({ job, pid, already, gone }));
}

// #endregion

module.exports = { startJob, startGateJobs, pickGateJobs, listJobs, finishJob, loadRules, hasStack, gateKey, WHENS, VERSION };
