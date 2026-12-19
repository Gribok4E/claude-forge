'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const gitlib = require('./git');
const launcher = require('./launcher');
const markers = require('./markers');
const stacklint = require('./stacklint');
const lock = require('./lock');
const jsonfile = require('./jsonfile');
const { ALWAYS_EXCLUDED } = require('./treeid');

const STEP_TIMEOUT_MS = 300000;
const UP_TIMEOUT_MS = 600000;
const LOCK_STALE_MS = 30 * 60 * 1000;
const LOG_LINES = 200;
const LEAK_WAIT_MS = 3000;
const SERVICE_KINDS = new Set(['service']);
const PASS_WHEN_FOLDER = ['DOCKER_CONFIG', 'NUGET_PACKAGES', 'npm_config_cache', 'PLAYWRIGHT_BROWSERS_PATH'];
const WINDOWS_KEPT = ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP'];
const OUTSIDE_CACHES = [['Library', 'Application Support', 'dotnet', 'runfile'], ['.local', 'share', 'dotnet', 'runfile']];
const NOT_VERIFIED = ['clean machine (tool caches are reused)', 'other operating systems', 'git submodules and LFS files in the clean clone'];
const EMULATION_NOTE = 'SQL Server runs under emulation; Microsoft does not support it';
const LEVELS = [
  ['doctor'],
  ['up', 'run-json-local'],
  ['reset', 'up-again', 'up-is-idempotent'],
  ['down', 'leak-check'],
  ['control-dead-target', 'e2e', 'e2e-rerun', 'e2e-after-reset', 'control-stack-down'],
];
const MESSAGES = {
  noLauncher: 'coldstart: no launcher at HEAD (./dev is not committed). Level 0. See forgectl guide local-stack.',
  dirty: 'coldstart: code changes are not committed. Cold start tests the commit HEAD. Commit first, or use --allow-dirty (no gate accepts that record).',
  targets: 'coldstart: data targets are not confirmed. Run forgectl targets and let the user confirm.',
  dockerDown: 'coldstart: Docker is not running. The record would be empty. Start Docker or accept "not verified".',
};

function refuse(message) {
  return Object.assign(new Error(message), { code: 'ECOLDREFUSED' });
}

function optional(name) {
  try {
    return require(name);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function envGet(env, name) {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch (err) {
    return false;
  }
}

/**
 * Delete a temp folder of a cold start. A folder that a process still holds stays, and forgectl clean removes it later.
 * <remarks>Never throws: the record of the cold start is worth more than the folder. Windows refuses to delete the folder of a process that has not ended yet.</remarks>
 */
function removeQuiet(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (err) {
    return false;
  }
  return true;
}

/**
 * The environment of every launcher call in a cold start: strippedEnv(homeDir, baseEnv, platform?) -> env object.
 * @remarks Only PATH, the temp home, TMPDIR and LANG pass, plus the Windows system names and the cache folders that exist. A shell variable of the user never passes.
 */
function strippedEnv(homeDir, baseEnv, platform) {
  const base = baseEnv || {};
  const win = (platform || process.platform) === 'win32';
  const env = {
    PATH: envGet(base, 'PATH') || '',
    HOME: homeDir,
    USERPROFILE: homeDir,
    DOTNET_CLI_HOME: homeDir,
    TMPDIR: base.TMPDIR || os.tmpdir(),
    LANG: 'C',
  };
  if (win) {
    for (const name of WINDOWS_KEPT) {
      const value = envGet(base, name);
      if (value !== undefined) env[name] = value;
    }
    env.APPDATA = path.join(homeDir, 'AppData', 'Roaming');
    env.LOCALAPPDATA = path.join(homeDir, 'AppData', 'Local');
  }
  for (const name of PASS_WHEN_FOLDER) {
    if (typeof base[name] === 'string' && isDir(base[name])) env[name] = base[name];
  }
  if (typeof base.DOCKER_HOST === 'string' && base.DOCKER_HOST !== '') env.DOCKER_HOST = base.DOCKER_HOST;
  if (!env.DOCKER_CONFIG) {
    const home = base.HOME || base.USERPROFILE;
    if (home && isDir(path.join(home, '.docker'))) env.DOCKER_CONFIG = path.join(home, '.docker');
  }
  return env;
}

/** The ladder level 0..5 of a step list: the highest level whose steps, and all steps of the levels below, are ok. */
function levelOf(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const ok = (name) => list.some((s) => s.name === name && s.ok === true);
  const rules = list.find((s) => s.name === 'stack-rules');
  let level = 0;
  for (let i = 0; i < LEVELS.length; i += 1) {
    if (!LEVELS[i].every(ok)) break;
    if (i === 3 && rules && rules.ok !== true) break;
    level = i + 1;
  }
  return level;
}

// #region Records

function evidenceDir(ctx) {
  return ctx.feature.paths.evidence || path.join(ctx.feature.dir, 'evidence');
}

function readRecords(ctx) {
  let names;
  try {
    names = fs.readdirSync(evidenceDir(ctx));
  } catch (err) {
    return [];
  }
  const list = [];
  for (const name of names) {
    if (!/^coldstart-.*\.json$/.test(name)) continue;
    try {
      const record = JSON.parse(fs.readFileSync(path.join(evidenceDir(ctx), name), 'utf8'));
      if (record && record.kind === 'coldstart') list.push(record);
    } catch (err) {
      continue;
    }
  }
  return list.sort((a, b) => String(a.time).localeCompare(String(b.time)));
}

/** The newest cold start record of a code tree that a gate may read: not dirty, mode full. null when there is none. */
function latestColdstart(ctx, treeId) {
  const list = readRecords(ctx).filter((r) => r.tree === treeId && r.dirty !== true && r.mode === 'full');
  return list.length ? list[list.length - 1] : null;
}

/** The gate verdict for a code tree: coldstartVerdict(ctx, treeId) -> { ok, reason }. */
function coldstartVerdict(ctx, treeId) {
  const record = latestColdstart(ctx, treeId);
  if (!record) return { ok: false, reason: 'no cold start record for this code' };
  const control = ctx.feature.control;
  if (record.result === 'skipped') {
    return control.tier === 'S' ? { ok: true, reason: 'cold start skipped (tier S)' } : { ok: false, reason: 'cold start was skipped: not verified' };
  }
  if (record.result !== 'green') {
    const red = (record.steps || []).find((s) => s.ok !== true && !s.levelOnly);
    return { ok: false, reason: `cold start is red: ${red ? red.name : 'unknown step'}` };
  }
  const stored = control.extra && control.extra.launcherLevel;
  if (Number.isInteger(stored) && Number.isInteger(record.level) && record.level < stored) {
    return { ok: false, reason: `level dropped from ${stored} to ${record.level}` };
  }
  return { ok: true, reason: 'cold start is green' };
}

function redLines(record) {
  const red = (record.steps || []).find((s) => s.ok !== true && !s.levelOnly);
  const detail = red && red.timedOut ? ' (timed out)' : red && Array.isArray(red.problems) && red.problems.length > 0 ? ': ' + red.problems[0] : '';
  const lines = [`cold start is red: ${red ? red.name : 'unknown step'}${detail}`];
  if (record.log) lines.push(`log: ${record.log}`);
  return lines;
}

function eventOk(ctx, record) {
  if (record.dirty) return false;
  if (record.result === 'green') return true;
  return record.result === 'skipped' && record.mode === 'full' && ctx.feature.control.tier === 'S';
}

function saveRecord(ctx, record) {
  const dir = evidenceDir(ctx);
  fs.mkdirSync(dir, { recursive: true });
  const name = `coldstart-${String(record.tree || 'notree').slice(0, 8)}-${crypto.randomBytes(2).toString('hex')}.json`;
  jsonfile.writeJsonAtomic(path.join(dir, name), record);
  record.record = `evidence/${name}`;
  const data = { ok: eventOk(ctx, record), result: record.result, mode: record.mode, tree: record.tree, level: record.level, ms: record.totalMs, record: record.record };
  const red = record.steps.find((s) => s.ok !== true && !s.levelOnly);
  if (red) data.step = red.name;
  if (record.dirty) data.dirty = true;
  if (record.reason) data.reason = record.reason;
  ctx.append('coldstart.run', data);
  return record;
}

function baseRecord(ctx, fields) {
  return Object.assign({
    kind: 'coldstart', schema: 1, result: 'skipped', mode: 'full', tree: ctx.live.tree(), commit: null, dirty: false,
    productKind: 'service', level: null, instance: null, steps: [], hollow: [],
    leaks: { containers: [], volumes: [], networks: [], openPorts: [], pids: [], files: [], trackedChanged: [] },
    wroteToTempHome: [], outsideHome: [], emulated: [], notVerified: NOT_VERIFIED.slice(),
    totalMs: 0, platform: `${process.platform}-${process.arch}`, docker: null, compose: null, time: ctx.now().toISOString(), log: null,
  }, fields);
}

// #endregion

// #region Preflight

function dirtyOutsideDocs(ctx) {
  const control = ctx.feature.control;
  const skip = [ctx.feature.docsRel || control.docsPath, control.domainPath, ...ALWAYS_EXCLUDED].filter(Boolean).map((p) => String(p).replace(/\/+$/, ''));
  const inDocs = (rel) => skip.some((p) => rel === p || rel.startsWith(p + '/'));
  return gitlib.statusPorcelain(ctx.repo.top).map((e) => e.path).filter((rel) => !inDocs(rel));
}

function needsDocker(top) {
  return launcher.startupFiles(top).some((rel) => /(^|\/)((docker-)?compose[^/]*\.ya?ml|Dockerfile[^/]*)$/i.test(rel));
}

function gb(bytes) {
  return (bytes / 1e9).toFixed(1);
}

function checkDocker(dq, env, neighbourRun) {
  const info = dq.dockerInfo(env);
  if (!info.available || !info.running) throw refuse(MESSAGES.dockerDown);
  if (neighbourRun && info.memTotalBytes) {
    const used = dq.memoryInUse(env);
    if (typeof used === 'number' && info.memTotalBytes - used < used) {
      throw refuse(`coldstart: Docker has ${gb(info.memTotalBytes - used)} GB free, a second instance needs about ${gb(used)} GB. Run ./dev down first, then run coldstart again.`);
    }
  }
  return info;
}

function safeRun(top) {
  try {
    return launcher.readRun(top);
  } catch (err) {
    return null;
  }
}

function getStatus(url, timeoutMs) {
  return new Promise((resolve) => {
    let req;
    try {
      req = http.get(url, { timeout: timeoutMs || 3000 }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
    } catch (err) {
      resolve(0);
      return;
    }
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(0));
  });
}

function liveUrl(run) {
  const services = (run && run.services) || {};
  const app = Object.values(services).find((s) => s && s.role === 'app' && typeof s.url === 'string' && /^http:/.test(s.url));
  if (!app || !launcher.checkRunLocal({ schema: 1, instance: 'x-00000000', services: { app } }).ok) return null;
  return app.url.replace(/\/+$/, '') + (app.live || '/');
}

// #endregion

// #region Leak check

function alivePids(pids) {
  return (Array.isArray(pids) ? pids : []).filter((pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err.code === 'EPERM';
    }
  });
}

async function openPorts(run) {
  const open = [];
  for (const { url } of launcher.runUrls(run || {})) {
    if (!(await launcher.portClosed(url)) && !open.includes(url)) open.push(url);
  }
  return open;
}

function cacheSnapshot(baseEnv) {
  const home = baseEnv.HOME || baseEnv.USERPROFILE;
  const seen = new Set();
  if (!home) return seen;
  for (const parts of OUTSIDE_CACHES) {
    const root = path.join(home, ...parts);
    try {
      for (const name of fs.readdirSync(root)) seen.add(path.join(root, name));
    } catch (err) {
      continue;
    }
  }
  return seen;
}

function trackedChanged(clone) {
  try {
    return gitlib.statusPorcelain(clone).filter((e) => !(e.x === '?' && e.y === '?')).map((e) => e.path);
  } catch (err) {
    return ['(git status failed)'];
  }
}

async function leakCheck(state) {
  const { clone, run, dq, env, dockerInfo } = state;
  const leaks = { containers: [], volumes: [], networks: [], openPorts: [], pids: [], files: [], trackedChanged: [] };
  let dockerError = null;
  const end = Date.now() + LEAK_WAIT_MS;
  do {
    leaks.pids = alivePids(run && run.pids);
    leaks.openPorts = await openPorts(run);
    if (leaks.pids.length === 0 && leaks.openPorts.length === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  } while (Date.now() < end);
  const info = dockerInfo || (run && run.runner === 'compose' ? dq.dockerInfo(env) : null);
  if (run && typeof run.instance === 'string' && info && info.running) {
    try {
      const objects = dq.projectObjects(run.instance, env);
      Object.assign(leaks, { containers: objects.containers, volumes: objects.volumes, networks: objects.networks });
      dockerError = objects.error || null;
    } catch (err) {
      dockerError = String(err.message);
    }
  }
  leaks.files = ['run.json', 'secrets'].filter((name) => fs.existsSync(path.join(clone, '.dev', name))).map((name) => `.dev/${name}`);
  leaks.trackedChanged = trackedChanged(clone);
  const count = Object.values(leaks).reduce((sum, list) => sum + list.length, 0);
  return { leaks, dockerError, ok: count === 0 && dockerError === null };
}

// #endregion

// #region Steps

function writeFailureLog(ctx, id, step, output) {
  try {
    const dir = ctx.feature.paths.logs || path.join(ctx.feature.dir, 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const name = `coldstart-${id}-${step}.log`;
    const tail = markers.mask(output).split(/\r?\n/).slice(-LOG_LINES).join('\n');
    fs.writeFileSync(path.join(dir, name), tail + '\n', { mode: 0o600 });
    return `logs/${name}`;
  } catch (err) {
    return null;
  }
}

function countsOf(found) {
  return found ? { total: found.total, passed: found.passed, failed: found.failed, skipped: found.skipped } : null;
}

function makeRunner(ctx, state, options) {
  const levelMode = options.mode === 'level';
  const timeoutFor = (verb) => options.stepTimeoutMs || (verb === 'up' ? UP_TIMEOUT_MS : STEP_TIMEOUT_MS);

  function push(step) {
    state.steps.push(step);
    if (!step.ok && !step.levelOnly) state.stopped = true;
    if (typeof options.onStep === 'function') options.onStep(step);
    return step.ok;
  }

  function skipped() {
    return state.stopped && !levelMode;
  }

  async function verb(name, verbName, args, judge, extraEnv, always) {
    if (skipped() && !always) return false;
    if (verbName === 'test' || verbName === 'e2e') fs.rmSync(path.join(state.clone, '.dev', 'results', verbName), { recursive: true, force: true });
    const r = await launcher.runVerb(state.clone, verbName, { args, env: Object.assign({}, state.env, extraEnv), timeoutMs: timeoutFor(verbName) });
    const step = { name, exit: r.code, ms: r.durationMs, ok: false };
    if (r.timedOut) step.timedOut = true;
    else step.ok = Boolean(judge(step, r));
    if (!step.ok && !state.log) state.log = writeFailureLog(ctx, state.id, name, r.output);
    return push(step);
  }

  function check(name, fn, always) {
    if (skipped() && !always) return false;
    const step = { name, ok: false };
    try {
      step.ok = Boolean(fn(step));
    } catch (err) {
      step.problems = [String(err.message)];
    }
    return push(step);
  }

  return { verb, check, push, skipped };
}

const zero = (step) => step.exit === 0;

function withTests(verbName, state, strict) {
  return (step) => {
    const found = launcher.readResults(state.clone, verbName);
    step.counts = countsOf(found);
    if (found && found.unreadable.length) step.problems = found.unreadable.map((file) => 'unreadable report: ' + file);
    if (step.exit !== 0 || !found || found.unreadable.length || found.total === 0) return false;
    return strict ? found.failed === 0 && found.skipped === 0 : true;
  };
}

function stackRules(state, runner) {
  const step = { name: 'stack-rules', ok: false, levelOnly: true };
  try {
    const found = stacklint.lintStack(state.clone, {}).findings.filter((f) => f.level === 'fail' && (f.rule === 'SL08' || f.rule === 'SL09'));
    step.ok = found.length === 0;
    if (found.length) step.problems = found.slice(0, 5).map((f) => `${f.rule} ${f.file}:${f.line}`);
  } catch (err) {
    step.problems = [String(err.message)];
  }
  runner.push(step);
}

async function serviceSteps(ctx, state, runner) {
  const { verb, check } = runner;
  await verb('doctor', 'doctor', [], zero);
  const dead = `http://127.0.0.1:${await launcher.freePort()}`;
  await verb('control-dead-target', 'e2e', [], (step) => {
    const found = launcher.readResults(state.clone, 'e2e');
    step.counts = found ? { total: found.total, passed: found.passed } : null;
    if (found && found.passed > 0) state.hollow = found.passedNames.slice(0, 20);
    if (found && found.unreadable.length) step.problems = found.unreadable.map((file) => 'unreadable report: ' + file);
    return step.exit === 1 && found !== null && !found.unreadable.length && found.total > 0 && found.passed === 0;
  }, { E2E_BASE_URL: dead });
  let upTried = false;
  if (!runner.skipped()) {
    upTried = true;
    await verb('up', 'up', ['--isolated'], zero);
    state.run = safeRun(state.clone);
    state.runAtUp = state.run;
    state.emulated = emulatedOf(state);
    check('run-json-local', (step) => {
      const run = launcher.readRun(state.clone);
      if (!run) throw new Error('.dev/run.json is missing after up');
      const verdict = launcher.checkRunLocal(run, { checkoutPath: state.clone, neighbour: state.neighbourInstance });
      if (!verdict.ok) step.problems = verdict.problems;
      return verdict.ok;
    });
    await verb('test', 'test', [], withTests('test', state, false));
    await verb('e2e', 'e2e', [], withTests('e2e', state, true));
    await verb('e2e-rerun', 'e2e', [], zero);
    await verb('reset', 'reset', [], zero);
    await verb('e2e-after-reset', 'e2e', [], zero);
    await verb('up-again', 'up', [], zero);
    check('up-is-idempotent', () => {
      const again = launcher.readRun(state.clone);
      state.run = again || state.run;
      return Boolean(again && state.runAtUp && again.startedAt === state.runAtUp.startedAt && again.baseUrl === state.runAtUp.baseUrl);
    });
  }
  if (upTried) {
    await verb('down', 'down', [], zero, null, true);
    const result = await leakCheck(state);
    state.leaks = result.leaks;
    const step = { name: 'leak-check', ok: result.ok };
    if (result.dockerError) step.problems = [result.dockerError];
    runner.push(step);
    await verb('control-stack-down', 'e2e', [], (step2) => step2.exit === 3);
  }
}

async function shortSteps(ctx, state, runner) {
  const { verb } = runner;
  await verb('doctor', 'doctor', [], zero);
  await verb('check', 'check', [], zero);
  await verb('test', 'test', [], withTests('test', state, false));
  await verb('e2e', 'e2e', [], withTests('e2e', state, true));
  await verb('e2e-rerun', 'e2e', [], zero);
  const result = await leakCheck(Object.assign({}, state, { run: safeRun(state.clone) }));
  result.leaks.files = [];
  state.leaks = result.leaks;
  runner.push({ name: 'leak-check', ok: result.leaks.pids.length === 0 && result.leaks.trackedChanged.length === 0 });
}

// #endregion

function emulatedOf(state) {
  const { dq, env, dockerInfo, run } = state;
  if (!dockerInfo || !dockerInfo.running || !run || typeof run.instance !== 'string') return { names: [], mssql: false };
  try {
    const odd = dq.projectImages(run.instance, env).filter((row) => row.arch && dockerInfo.arch && row.arch !== dockerInfo.arch);
    return { names: odd.map((row) => row.service), mssql: odd.some((row) => /mssql/i.test(String(row.image))) };
  } catch (err) {
    return { names: [], mssql: false };
  }
}

function note(ctx, entry) {
  const created = optional('./created');
  if (!created) return null;
  try {
    return created.add(ctx, entry).id;
  } catch (err) {
    return null;
  }
}

function noteGone(ctx, id) {
  const created = optional('./created');
  if (!created || !id) return;
  try {
    created.markRemoved(ctx, id, { how: 'coldstart' });
  } catch (err) {
    return;
  }
}

async function execute(ctx, options, pre) {
  const top = ctx.repo.top;
  const id = `${pre.sha.slice(0, 8)}-${crypto.randomBytes(2).toString('hex')}`;
  const work = options.workDir ? path.resolve(options.workDir) : ctx.tempRoot;
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  const realWork = fs.realpathSync(work);
  const clone = path.join(realWork, `c-${id}`);
  const home = path.join(realWork, `h-${id}`);
  const started = Date.now();
  const state = {
    id, clone, home, steps: [], hollow: [], run: null, runAtUp: null, log: null, stopped: false, leaks: null,
    dq: pre.dq, dockerInfo: pre.dockerInfo, env: strippedEnv(home, pre.baseEnv), neighbourInstance: pre.neighbourRun ? pre.neighbourRun.instance : null,
  };
  const runner = makeRunner(ctx, state, options);
  const cloneId = note(ctx, { kind: 'temp-clone', path: clone });
  const homeId = note(ctx, { kind: 'temp-home', path: home });
  const cachesBefore = cacheSnapshot(pre.baseEnv);
  const neighbourLive = pre.neighbourRun ? liveUrl(pre.neighbourRun) : null;
  const neighbourBefore = neighbourLive ? await getStatus(neighbourLive) : 0;
  let wroteToTempHome = [];
  let left = [];
  try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const cloned = runner.check('clone', (step) => {
      const r = gitlib.localClone(top, clone);
      if (r.code !== 0) throw new Error(String(r.stderr).trim().split('\n')[0] || 'git clone failed');
      const out = gitlib.git(clone, ['checkout', '--quiet', '--detach', pre.sha]);
      if (out.code !== 0) throw new Error(String(out.stderr).trim().split('\n')[0] || 'git checkout failed');
      step.exit = 0;
      return true;
    });
    if (cloned) {
      if (SERVICE_KINDS.has(pre.productKind)) await serviceSteps(ctx, state, runner);
      else await shortSteps(ctx, state, runner);
      stackRules(state, runner);
    }
    if (neighbourBefore === 200) {
      const after = await getStatus(neighbourLive);
      runner.push({ name: 'neighbour-intact', ok: after === 200 });
    }
    try {
      wroteToTempHome = fs.readdirSync(home).sort();
    } catch (err) {
      wroteToTempHome = [];
    }
  } finally {
    if (!options.keep) {
      left = [clone, home].filter((dir) => !removeQuiet(dir));
      if (!fs.existsSync(clone)) noteGone(ctx, cloneId);
      if (!fs.existsSync(home)) noteGone(ctx, homeId);
    }
  }
  const outsideHome = [...cacheSnapshot(pre.baseEnv)].filter((dir) => !cachesBefore.has(dir));
  for (const dir of outsideHome) note(ctx, { kind: 'build-cache', path: dir });
  const red = state.steps.some((s) => !s.ok && !s.levelOnly) || outsideHome.length > 0;
  const service = SERVICE_KINDS.has(pre.productKind);
  const emulated = state.emulated || { names: [], mssql: false };
  const record = baseRecord(ctx, {
    result: red ? 'red' : 'green', mode: options.mode === 'level' ? 'level' : 'full', tree: pre.tree, commit: pre.sha, dirty: pre.dirty,
    productKind: pre.productKind, level: service ? levelOf(state.steps) : null,
    instance: state.run && typeof state.run.instance === 'string' ? state.run.instance : null,
    steps: state.steps, hollow: state.hollow, wroteToTempHome, outsideHome, emulated: emulated.names,
    notVerified: NOT_VERIFIED.concat(emulated.mssql ? [EMULATION_NOTE] : []),
    totalMs: Date.now() - started, docker: pre.dockerInfo ? pre.dockerInfo.version : null, compose: pre.dockerInfo ? pre.dockerInfo.composeVersion : null, log: state.log,
  });
  if (state.leaks) record.leaks = state.leaks;
  if (options.keep) record.kept = { clone, home };
  else if (left.length > 0) record.left = left;
  return record;
}

function preflight(ctx, options) {
  if (!ctx.repo || !ctx.feature) throw Object.assign(new Error('coldstart needs a git repository and a forge feature'), { code: 'ENOFEATURE' });
  const top = ctx.repo.top;
  const control = ctx.feature.control;
  const extra = control.extra || {};
  const productKind = ['cli', 'library'].includes(extra.productKind) ? extra.productKind : 'service';
  const sha = gitlib.headSha(top);
  const pre = {
    sha, productKind, dirty: false, tree: null, skip: null, dockerInfo: null,
    dq: options.dockerq || require('./dockerq'),
    baseEnv: options.env || Object.assign({}, process.env, ctx.env),
    neighbourRun: safeRun(top),
  };
  const hasLauncher = Boolean(sha) && launcher.launcherInCommit(top, sha);
  if (options.ifNeeded) {
    if (!hasLauncher) pre.skip = 'no launcher';
    else if (control.base && control.base.sha && launcher.startupFilesChanged(top, control.base.sha).length === 0) pre.skip = 'no start-up file changed since the base commit';
    if (pre.skip) return pre;
  }
  if (!hasLauncher) {
    if (options.mode === 'level') {
      pre.skip = 'no launcher at HEAD';
      pre.level = 0;
      return pre;
    }
    throw refuse(MESSAGES.noLauncher);
  }
  const dirty = dirtyOutsideDocs(ctx);
  if (dirty.length > 0 && !options.allowDirty) throw refuse(MESSAGES.dirty);
  pre.dirty = dirty.length > 0;
  const targets = options.targets || optional('./targets');
  if (targets && typeof targets.guard === 'function' && !targets.guard(ctx, 'e2e').ok) throw refuse(MESSAGES.targets);
  if (needsDocker(top)) pre.dockerInfo = checkDocker(pre.dq, pre.baseEnv, pre.neighbourRun);
  pre.tree = ctx.live.tree();
  return pre;
}

/**
 * Run the cold start: runColdstart(ctx, { mode, ifNeeded, allowDirty, keep, workDir, stepTimeoutMs, onStep }) -> Promise of the record.
 * @remarks A refusal throws ECOLDREFUSED with the message for the user; nothing has run then. A red record carries `problems` with the red step, for the verify step of area 05. One cold start per repo: the lock folder is `<control root>/locks/coldstart`. The record and one `coldstart.run` event are written before the Promise ends.
 */
async function runColdstart(ctx, options) {
  const opts = Object.assign({ mode: 'full' }, options);
  const pre = preflight(ctx, opts);
  if (pre.skip) {
    const mode = opts.mode === 'level' ? 'level' : 'full';
    return saveRecord(ctx, baseRecord(ctx, { mode, commit: pre.sha, productKind: pre.productKind, level: pre.level === 0 ? 0 : null, reason: pre.skip }));
  }
  const lockDir = path.join(ctx.controlRoot, 'locks', 'coldstart');
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  let record;
  try {
    record = await lock.withLock(lockDir, () => execute(ctx, opts, pre), { timeoutMs: 0, staleMs: LOCK_STALE_MS });
  } catch (err) {
    if (err && err.code === 'ELOCKED') throw refuse(`coldstart: another cold start of this repo is running (lock ${lockDir}).`);
    throw err;
  }
  saveRecord(ctx, record);
  if (record.result === 'red') record.problems = redLines(record);
  if (opts.mode === 'level' && Number.isInteger(record.level)) {
    const stored = ctx.feature.control.extra && ctx.feature.control.extra.launcherLevel;
    if (stored !== record.level) ctx.append('feature.updated', { extra: { launcherLevel: record.level } });
  }
  return record;
}

module.exports = {
  runColdstart, strippedEnv, levelOf, latestColdstart, coldstartVerdict, MESSAGES, NOT_VERIFIED, STEP_TIMEOUT_MS, UP_TIMEOUT_MS,
};
