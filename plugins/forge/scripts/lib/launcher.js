'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const proc = require('./proc');
const { git } = require('./git');
const results = require('./results');
const sectiontable = require('./sectiontable');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const TIMEOUT_CODE = 124;
const NOT_STARTED_CODE = 127;
const TAIL_BYTES = 256 * 1024;
const RESULT_FILE = /\.(xml|trx)$/i;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function slash(rel) {
  return String(rel).split(path.sep).join('/').replace(/\\/g, '/');
}

// #region File groups

const GROUPS = {
  stack(rel, base) {
    return /^(docker-)?compose.*\.ya?ml$/i.test(base) || /^Dockerfile/i.test(base) || rel.startsWith('ops/')
      || /^\.env/.test(base) || /^appsettings.*\.json$/i.test(base) || base === 'launchSettings.json';
  },
  launcher(rel) {
    return rel === 'dev' || rel === 'dev.cmd' || /^tools\/dev\.[^/]+$/.test(rel) || rel.startsWith('tools/Dev/');
  },
  tests(rel, base) {
    return rel.startsWith('e2e/') || rel.startsWith('tests/') || /\.(spec|test)\.[^/]+$/.test(base) || /Tests\.cs$/.test(base);
  },
  ci(rel, base) {
    return rel.startsWith('.github/workflows/') || /^azure-pipelines.*\.yml$/.test(base) || rel === '.gitlab-ci.yml';
  },
  seed(rel, base) {
    return /^seed[^/]*\.[^/]+$/i.test(base) || rel.startsWith('db/');
  },
};

/** The file groups of a repo-relative path: groupsOf(rel) -> string[] of 'stack', 'launcher', 'tests', 'ci', 'seed'. */
function groupsOf(rel) {
  const clean = slash(rel);
  const base = clean.slice(clean.lastIndexOf('/') + 1);
  return Object.keys(GROUPS).filter((name) => GROUPS[name](clean, base));
}

function isE2e(rel) {
  const clean = slash(rel);
  return clean.startsWith('e2e/') || /(^|\/)e2e\//.test(clean);
}

function gitLines(top, args) {
  const r = git(top, args);
  if (r.code !== 0) throw fail('EGIT', `git ${args[0]} failed: ${String(r.stderr).trim().split('\n')[0]}`);
  return r.stdout.split('\0').filter((name) => name !== '');
}

/** Every file of the working tree that git does not ignore: listFiles(top) -> repo-relative paths with '/'. */
function listFiles(top) {
  return [...new Set(gitLines(top, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']))].sort();
}

/** Files that differ from a base commit, plus untracked files: changedFiles(top, base) -> string[]. */
function changedFiles(top, base) {
  const changed = gitLines(top, ['diff', '--name-only', '-z', String(base), '--']);
  const untracked = gitLines(top, ['ls-files', '-z', '--others', '--exclude-standard']);
  return [...new Set(changed.concat(untracked))].sort();
}

function isStartup(rel) {
  const groups = groupsOf(rel);
  return groups.includes('stack') || groups.includes('launcher');
}

/** Stack and launcher files of the working tree. */
function startupFiles(top) {
  return listFiles(top).filter(isStartup);
}

/** Stack and launcher files changed since a base commit. */
function startupFilesChanged(top, base) {
  return changedFiles(top, base).filter(isStartup);
}

/** e2e test files changed since a base commit. Deleted files are left out. */
function changedE2eFiles(top, base) {
  return changedFiles(top, base).filter((rel) => isE2e(rel) && fs.existsSync(path.join(top, ...rel.split('/'))));
}

// #endregion

// #region Launcher

/** Find the launcher of a checkout: findLauncher(top, platform?) -> null | { path, cmd, args, shell }. */
function findLauncher(top, platform) {
  const win = (platform || process.platform) === 'win32';
  const file = path.join(top, win ? 'dev.cmd' : 'dev');
  try {
    if (!fs.statSync(file).isFile()) return null;
  } catch (err) {
    return null;
  }
  return { path: file, cmd: file, args: [], shell: win };
}

/** True when the commit holds the file `dev`. */
function launcherInCommit(top, sha) {
  return git(top, ['cat-file', '-e', `${sha}:dev`]).code === 0;
}

function tailOf(file) {
  try {
    const size = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    try {
      const length = Math.min(size, TAIL_BYTES);
      const buffer = Buffer.alloc(length);
      fs.readSync(fd, buffer, 0, length, size - length);
      return buffer.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    return '';
  }
}

/**
 * Run one launcher verb: runVerb(top, verb, { args, env, timeoutMs, logFile }) -> Promise of { code, signal, timedOut, durationMs, output, logFile }.
 * @remarks The child gets exactly `env`: nothing of process.env is added. Output goes to a file, not a pipe, so a background process of the launcher cannot hold the call open. A timeout kills the process tree and gives code 124. No launcher gives code 127.
 */
function runVerb(top, verb, options) {
  const opts = options || {};
  const env = Object.assign({}, opts.env);
  const found = findLauncher(top);
  const started = Date.now();
  const ownLog = !opts.logFile;
  const logFile = opts.logFile || path.join(os.tmpdir(), `forge-verb-${crypto.randomBytes(6).toString('hex')}.log`);
  const done = (code, signal, timedOut) => {
    const output = tailOf(logFile);
    if (ownLog) fs.rmSync(logFile, { force: true });
    return { code, signal: signal || null, timedOut: Boolean(timedOut), durationMs: Date.now() - started, output, logFile: ownLog ? null : logFile };
  };
  if (!found) return Promise.resolve(done(NOT_STARTED_CODE, null, false));
  return new Promise((resolve) => {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    const log = fs.openSync(logFile, 'a');
    const plan = proc.buildSpawn(found.cmd, [String(verb), ...(opts.args || []).map(String)], env, process.platform, top);
    let child;
    let timer = null;
    let timedOut = false;
    let settled = false;
    const finish = (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fs.closeSync(log);
      resolve(done(code, signal, timedOut));
    };
    try {
      child = spawn(plan.file, plan.args, {
        cwd: top, env, stdio: ['ignore', log, log], detached: process.platform !== 'win32', windowsHide: true, windowsVerbatimArguments: plan.verbatim,
      });
    } catch (err) {
      fs.writeSync(log, String(err.message) + '\n');
      finish(NOT_STARTED_CODE, null);
      return;
    }
    child.on('error', (err) => {
      fs.writeSync(log, String(err.message) + '\n');
      finish(child.pid ? 1 : NOT_STARTED_CODE, null);
    });
    child.on('exit', (code, signal) => finish(timedOut ? TIMEOUT_CODE : typeof code === 'number' ? code : 128, signal));
    if (opts.timeoutMs > 0 && child.pid) {
      timer = setTimeout(() => {
        timedOut = true;
        proc.killTree(child.pid, { graceMs: 1000 }).catch(() => {});
      }, opts.timeoutMs);
    }
  });
}

// #endregion

// #region Run file and results

/** Read `.dev/run.json`: readRun(top) -> null | run object. Throws ERUNJSON for bad JSON or a schema that is not 1. */
function readRun(top) {
  const file = path.join(top, '.dev', 'run.json');
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
  let run;
  try {
    run = JSON.parse(text.replace(/^﻿/, ''));
  } catch (err) {
    throw fail('ERUNJSON', '.dev/run.json is not valid JSON');
  }
  if (!run || typeof run !== 'object' || Array.isArray(run) || run.schema !== 1) throw fail('ERUNJSON', '.dev/run.json has no "schema": 1');
  return run;
}

function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch (err) {
    return null;
  }
}

/** Every URL of a run object: [{ name, url }] (base URL and service URLs). */
function runUrls(run) {
  const list = [];
  if (run && typeof run.baseUrl === 'string') list.push({ name: 'baseUrl', url: run.baseUrl });
  const services = run && run.services && typeof run.services === 'object' ? run.services : {};
  for (const name of Object.keys(services)) {
    if (services[name] && typeof services[name].url === 'string') list.push({ name, url: services[name].url });
  }
  return list;
}

/** First 8 hex characters of sha1(lower-case real path of the checkout). */
function instanceSuffix(checkoutPath) {
  let real = String(checkoutPath);
  try {
    real = fs.realpathSync(real);
  } catch (err) {
    real = path.resolve(real);
  }
  return crypto.createHash('sha1').update(real.toLowerCase()).digest('hex').slice(0, 8);
}

/** Instance name of a checkout: `<product>-<8 hex>`. It is also the Compose project name. */
function instanceName(product, checkoutPath) {
  const name = String(product || 'product').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'product';
  return `${name}-${instanceSuffix(checkoutPath)}`;
}

/**
 * Check that a run object points only to this machine: checkRunLocal(run, { checkoutPath, neighbour }) -> { ok, problems }.
 * @remarks With `checkoutPath` the instance must end with the 8 hex of that path. With `neighbour` (the instance of another checkout) it must differ from it.
 */
function checkRunLocal(run, options) {
  const opts = options || {};
  const problems = [];
  if (!run || run.schema !== 1) return { ok: false, problems: ['run.json has no "schema": 1'] };
  for (const { name, url } of runUrls(run)) {
    const host = hostOf(url);
    if (host === null) problems.push(`${name}: the URL cannot be read`);
    else if (!LOOPBACK.has(host)) problems.push(`${name}: host ${host} is not local`);
  }
  const instance = typeof run.instance === 'string' ? run.instance : '';
  if (!/-[0-9a-f]{8}$/.test(instance)) problems.push('instance does not end with 8 hex characters');
  else if (opts.checkoutPath && !instance.endsWith('-' + instanceSuffix(opts.checkoutPath))) problems.push('instance is not made from the path of this checkout');
  if (opts.neighbour && instance === opts.neighbour) problems.push('instance equals the instance of the working checkout');
  return { ok: problems.length === 0, problems };
}

/** Result files of a verb in `.dev/results/<verb>/`: readResults(top, verb) -> null | { total, passed, failed, skipped, passedNames, unreadable }. null = no result file. */
function readResults(top, verb) {
  const dir = path.join(top, '.dev', 'results', String(verb));
  const files = [];
  const walk = (folder) => {
    let entries;
    try {
      entries = fs.readdirSync(folder, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const entry of entries) {
      const full = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && RESULT_FILE.test(entry.name)) files.push(full);
    }
  };
  walk(dir);
  if (files.length === 0) return null;
  const parsed = [];
  const unreadable = [];
  for (const file of files.sort()) {
    try {
      parsed.push(results.parseResultFile(file));
    } catch (err) {
      unreadable.push(path.relative(dir, file).split(path.sep).join('/'));
    }
  }
  const merged = results.mergeResults(parsed);
  const passedNames = merged.tests.filter((t) => t.outcome === 'passed').map((t) => t.name);
  return { total: merged.total, passed: merged.passed, failed: merged.failed, skipped: merged.skipped, passedNames, unreadable };
}

// #endregion

// #region Ports

/** A TCP port on 127.0.0.1 that was free a moment ago. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

/** True when nothing accepts a connection at the host and port of the URL. A URL without a port counts as closed. */
function portClosed(url, timeoutMs) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(String(url));
    } catch (err) {
      resolve(true);
      return;
    }
    const port = Number(target.port);
    if (!port) {
      resolve(true);
      return;
    }
    const socket = net.connect({ host: target.hostname.replace(/^\[|\]$/g, ''), port });
    const end = (closed) => {
      socket.destroy();
      resolve(closed);
    };
    socket.setTimeout(timeoutMs || 2000, () => end(true));
    socket.once('connect', () => end(false));
    socket.once('error', () => end(true));
  });
}

// #endregion

// #region Stack state and recipes

function runOrNull(top) {
  try {
    return readRun(top);
  } catch (err) {
    return null;
  }
}

/**
 * True when the stack of the checkout is up: isUp(ctx) -> boolean.
 * @remarks It reads `.dev/run.json` only: `up` writes the file and `down` removes it. No port is tried, so a stack that died without `down` still counts as up.
 */
function isUp(ctx) {
  return Boolean(ctx && ctx.repo && runOrNull(ctx.repo.top));
}

/** Base URL of the running stack: baseUrl(ctx) -> string | null. null when the stack is down or the URL is not local. */
function baseUrl(ctx) {
  const run = ctx && ctx.repo ? runOrNull(ctx.repo.top) : null;
  if (!run || typeof run.baseUrl !== 'string') return null;
  return LOOPBACK.has(hostOf(run.baseUrl)) ? run.baseUrl : null;
}

/**
 * Hot files of a stack recipe: recipeHot(stack, root?) -> glob[].
 * @remarks The list is the `File` column of the table under "Files to create" in `recipes/<stack>/recipe.md`. A folder gives `<folder>/**`. An unknown stack gives [].
 */
function recipeHot(stack, root) {
  const name = String(stack || 'generic');
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return [];
  let text;
  try {
    text = fs.readFileSync(path.join(root || path.join(__dirname, '..', '..', 'recipes'), name, 'recipe.md'), 'utf8');
  } catch (err) {
    return [];
  }
  const part = sectiontable.section(text, 'Files to create');
  if (!part) return [];
  const hot = [];
  for (const row of sectiontable.table(part.lines)) {
    for (const found of String(row.cells.File || '').matchAll(/`([^`]+)`/g)) {
      const file = found[1].trim();
      hot.push(file.endsWith('/') ? `${file}**` : file);
    }
  }
  return [...new Set(hot)];
}

// #endregion

/** File the template launcher writes in `.dev` when it makes the folder itself. */
const DEV_MARKER = '.forge-made';

/**
 * Write the `dev-folder` entry (meta.ignored, so forge may clean it) once, when `<top>/.dev` exists, git ignores it and holds `DEV_MARKER`.
 * @remarks Without the marker the folder is the user's: forge never records it, so no clean deletes it.
 */
function noteDevFolder(ctx) {
  if (!ctx || !ctx.repo) return;
  const dir = path.join(ctx.repo.top, '.dev');
  if (!fs.existsSync(dir)) return;
  if (!fs.existsSync(path.join(dir, DEV_MARKER))) return;
  if (git(ctx.repo.top, ['check-ignore', '-q', '.dev']).code !== 0) return;
  let created;
  try {
    created = require('./created');
  } catch (err) {
    return;
  }
  try {
    const same = created.list(ctx).filter((entry) => entry.ref === dir);
    if (same.some((entry) => entry.meta && entry.meta.ignored === true)) return;
    for (const entry of same) created.markRemoved(ctx, entry.id, { how: 'replaced by a flagged entry' });
    created.add(ctx, { kind: 'dev-folder', path: dir, scope: 'feature', meta: { ignored: true } });
  } catch (err) {
    return;
  }
}

module.exports = {
  findLauncher, launcherInCommit, runVerb, readRun, checkRunLocal, runUrls, instanceName, instanceSuffix, readResults,
  groupsOf, listFiles, changedFiles, startupFiles, startupFilesChanged, changedE2eFiles, freePort, portClosed, noteDevFolder,
  isUp, baseUrl, recipeHot,
  LOOPBACK, TIMEOUT_CODE, NOT_STARTED_CODE, DEV_MARKER,
};
