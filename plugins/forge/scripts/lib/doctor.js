'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cache = require('./cache');
const paths = require('./paths');

const CHECKS_DIR = path.join(__dirname, '..', 'doctor');
const TIMEOUT_MS = 5000;
const CACHE_MS = 12 * 60 * 60 * 1000;
const STATUSES = ['fail', 'warn', 'ok'];
const MAX_STORED = 2000;

function oneLine(value) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, MAX_STORED);
}

function broken(name, message) {
  return { name, status: 'fail', line: 'the check itself failed: ' + oneLine(message), fix: 'run /forge:doctor again. If it stays, report it with: forgectl doctor --report' };
}

/** The checks of a folder, sorted by file name: [{ name, quick, run }] or { name, error } for a file that does not load. Default folder: scripts/doctor/. */
function loadChecks(folder) {
  const dir = folder || CHECKS_DIR;
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((name) => name.endsWith('.js')).sort();
  } catch (err) {
    return [{ name: 'checks', error: 'cannot read the checks folder: ' + String(err.message).split('\n')[0] }];
  }
  return files.map((file) => {
    const name = file.slice(0, -3);
    try {
      const mod = require(path.join(dir, file));
      if (!mod || typeof mod.run !== 'function') return { name, error: 'the module has no run function' };
      return { name: typeof mod.name === 'string' && mod.name !== '' ? mod.name : name, quick: mod.quick === true, run: mod.run };
    } catch (err) {
      return { name, error: 'the module does not load: ' + String(err.message).split('\n')[0] };
    }
  });
}

function withLimit(promise, ms) {
  let timer = null;
  const limit = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`it ran longer than ${ms / 1000} s`)), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function runOne(ctx, check, timeoutMs) {
  if (check.error) return broken(check.name, check.error);
  try {
    const found = await withLimit(Promise.resolve().then(() => check.run(ctx)), timeoutMs);
    if (!found || !STATUSES.includes(found.status)) return broken(check.name, 'it returned no status');
    return { name: check.name, status: found.status, line: oneLine(found.line), fix: found.status === 'ok' ? '' : oneLine(found.fix) };
  } catch (err) {
    return broken(check.name, (err && err.message) || err);
  }
}

function repoKey(ctx) {
  return ctx.repo ? paths.repoHash(ctx.repo) : null;
}

function save(ctx, quick, results) {
  try {
    cache.put(ctx, 'doctor', { v: 1, t: ctx.now().toISOString(), forge: ctx.version, repo: repoKey(ctx), quick, results });
  } catch (err) {
    return false;
  }
  return true;
}

function isRun(run) {
  return Boolean(run) && run.v === 1 && typeof run.t === 'string' && Array.isArray(run.results);
}

/** The last saved doctor run: { v, t, forge, repo, quick, results } or null. Reads cache/doctor.json of the personal folder. */
function cached(ctx) {
  let run = null;
  try {
    run = cache.get(ctx, 'doctor');
  } catch (err) {
    run = null;
  }
  return isRun(run) ? run : null;
}

function usable(ctx, run, quick) {
  if (!run || run.forge !== ctx.version || (run.repo || null) !== repoKey(ctx) || (run.quick && !quick)) return false;
  const age = ctx.now().getTime() - new Date(run.t).getTime();
  return Number.isFinite(age) && age >= 0 && age < CACHE_MS;
}

/**
 * Run the doctor checks: [{ name, status, line, fix }]. options: { cached, quick, dir, timeoutMs }.
 * cached: true returns the saved run when it is from this forge version and this repository, younger than 12 hours and covers the asked checks.
 * A fresh run writes cache/doctor.json.
 */
async function runAll(ctx, options) {
  const opts = options || {};
  const quick = Boolean(opts.quick);
  if (opts.cached) {
    const last = cached(ctx);
    if (usable(ctx, last, quick)) return last.results;
  }
  const checks = loadChecks(opts.dir || CHECKS_DIR).filter((check) => !quick || check.quick || check.error);
  const results = [];
  for (const check of checks) results.push(await runOne(ctx, check, opts.timeoutMs || TIMEOUT_MS));
  save(ctx, quick, results);
  return results;
}

module.exports = { runAll, cached, loadChecks, TIMEOUT_MS, CACHE_MS, STATUSES };
