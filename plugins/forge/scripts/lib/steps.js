'use strict';
const path = require('node:path');
const hash = require('./hash');
const live = require('./live');
const plandoc = require('./plandoc');
const runner = require('./runner');
const baselineLib = require('./baseline');
const failfacts = require('./failfacts');
const taskloop = require('./taskloop');
const verdict = require('./verdict');
const evidence = require('./evidence');

const MAX_REASONS = 5;
const MAX_DATA_CHARS = 4000;
const TEXT_CHARS = 200;
const MAX_HIT_LINES = 10;
const FACT_LINES = 8;
const WINDOW_SMALL = ['observe', 'guide'];
const WINDOW_FULL = ['observe', 'rules-export', 'rules-routes', 'ui', 'guide', 'drill'];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function cut(text, max) {
  const one = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 3) + '...' : one;
}

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(name.replace(/^\.\//, ''))) return null;
    throw err;
  }
}

/** A library of another area: the replacement in modules when it has the name (null = not installed), else the file on disk. */
function load(modules, name) {
  if (modules && Object.prototype.hasOwnProperty.call(modules, name)) return modules[name];
  return guarded('./' + name);
}

function stageOf(ctx, given) {
  if (Number.isInteger(given)) return given;
  const catalogue = guarded('./catalogue');
  return catalogue && typeof catalogue.pluginStage === 'function' ? catalogue.pluginStage(ctx.pluginRoot) : 0;
}

// #region Adapters

function texts(list) {
  return (Array.isArray(list) ? list : []).map((item) => {
    if (typeof item === 'string') return item;
    if (item && typeof item === 'object') return item.msg || item.text || item.message || item.rule || item.key || JSON.stringify(item);
    return String(item);
  }).map((text) => cut(text, TEXT_CHARS)).filter(Boolean);
}

function smallData(raw) {
  if (raw === null || typeof raw !== 'object') return undefined;
  const out = {};
  for (const key of Object.keys(raw)) {
    const value = raw[key];
    if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) out[key] = typeof value === 'string' ? cut(value, TEXT_CHARS) : value;
  }
  return JSON.stringify(out).length <= MAX_DATA_CHARS ? out : undefined;
}

/**
 * The return of a check of another area as a step result.
 * Skipped: `skipped: true`, `result: 'skipped'`, `status: 'skipped'` or `measured: false`. Green: `ok: true`, a green result, or an empty `red` list.
 */
function mapResult(id, raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const state = r.result || r.status || r.verdict;
  const notVerified = texts(r.notVerified).concat(texts(r.manual).map((text) => `manual request: ${text}`));
  const base = { reasons: [], notVerified, data: smallData(r), lines: texts(r.lines).slice(0, MAX_REASONS) };
  if (Array.isArray(r.hitLines) && r.hitLines.length > 0) base.hitLines = r.hitLines;
  if (r.skipped === true || state === 'skipped' || r.measured === false) {
    const why = texts([r.reason || r.line || '']).filter(Boolean)[0];
    return Object.assign(base, { status: 'skipped', notVerified: notVerified.concat(`the step "${id}" did not measure${why ? ': ' + why : ''}`) });
  }
  let ok = null;
  if (typeof r.ok === 'boolean') ok = r.ok;
  else if (typeof r.blocked === 'boolean') ok = !r.blocked;
  else if (Array.isArray(r.red)) ok = r.red.length === 0;
  else if (['green', 'ok', 'pass', 'passed'].includes(state)) ok = true;
  else if (['red', 'fail', 'failed'].includes(state)) ok = false;
  if (ok === true) return Object.assign(base, { status: 'green' });
  const problems = texts(r.red).concat(texts(r.problems), texts(r.reason ? [r.reason] : []));
  const reasons = (problems.length > 0 ? problems : base.lines.length > 0 ? base.lines : [`the check "${id}" gave no green result`]).slice(0, MAX_REASONS);
  return Object.assign(base, { status: 'red', reasons });
}

/** The task argument of a range of another area: the task id, 'M<n>' for a milestone, undefined for final. */
function scopeTask(env) {
  if (env.scope === 'task') return env.task;
  return env.scope === 'milestone' && env.milestone !== null && env.milestone !== undefined ? `M${env.milestone}` : undefined;
}

/** True in an existing repo whose HEAD holds no launcher: the cold start is then recorded as skipped, not refused. */
function noLauncher(ctx, env) {
  if (ctx.feature.control.repoType !== 'existing') return false;
  const launcher = load(env.modules, 'launcher');
  if (!launcher || typeof launcher.launcherInCommit !== 'function') return false;
  return !launcher.launcherInCommit(ctx.repo.top, 'HEAD');
}

/**
 * One entry per check of another area: { owner, lib, stage, repoCode, call(mod, ctx, env) }.
 * `repoCode` marks a check that runs code of the repo: the code tree id is compared after it.
 */
const ADAPTERS = {
  lessons: {
    owner: '08', lib: 'lesson-checks', stage: 2, repoCode: false,
    call: (mod, ctx) => {
      const r = mod.run(ctx, {});
      const line = (hit) => `${hit.id} ${hit.file}:${hit.line} ${hit.text}`;
      const hits = r.hits || [];
      const hitLines = texts(hits.map((hit) => `${hit.level} ${line(hit)}`)).slice(0, MAX_HIT_LINES);
      return { ok: !r.blocked, problems: hits.filter((hit) => hit.level === 'block').map(line), hitLines, hits: hits.length, ran: r.ran };
    },
  },
  diffcheck: {
    owner: '09b', lib: 'diffcheck', stage: 2, repoCode: false,
    call: (mod, ctx, env) => {
      const r = mod.run(ctx, { scope: env.scope, task: scopeTask(env) });
      const place = (item) => (item.line ? `${item.file}:${item.line}` : item.file);
      const line = (item) => (typeof mod.itemLine === 'function' ? mod.itemLine(item) : [item.kind, item.rule, place(item)].filter(Boolean).join(' '));
      const red = (r.red || []).map((item) => (typeof item === 'string' ? item : line(item)));
      return Object.assign({}, r, { red, weakened: (r.weakened || []).length, warn: (r.warn || []).length });
    },
  },
  stacklint: {
    owner: '09a', lib: 'stacklint', stage: 2, repoCode: false,
    call: (mod, ctx, env) => {
      const r = mod.run(ctx, { scope: env.scope, changed: env.tier === 'S' && env.range && env.range.from ? env.range.from : null });
      return r && r.result === 'skipped' && r.ok === true ? Object.assign({}, r, { result: 'green', nothingToCheck: true }) : r;
    },
  },
  observe: {
    owner: '09a', lib: 'signals', stage: 2, repoCode: true,
    call: async (mod, ctx, env) => {
      const r = await mod.observe(ctx, { milestone: env.milestone, since: env.startedMs });
      const ids = (r.notVerified || []).filter((item) => /^R-\d{3}$/.test(item));
      const other = (r.notVerified || []).filter((item) => !/^R-\d{3}$/.test(item));
      return Object.assign({}, r, { notVerified: other.concat(ids.length > 0 ? [`requirements without an executed e2e path: ${ids.join(', ')}`] : []) });
    },
  },
  'rules-export': { owner: '09b', lib: 'rules', stage: 2, repoCode: false, call: (mod, ctx) => mod.exportCheck(ctx) },
  'rules-routes': { owner: '09b', lib: 'rules', stage: 2, repoCode: true, call: (mod, ctx) => mod.routesCheck(ctx) },
  ui: {
    owner: '10', lib: 'ui-compare', stage: 3, repoCode: true,
    call: (mod, ctx, env) => mod.milestoneLint(ctx, { milestone: env.scope === 'milestone' ? env.milestone : null, finish: env.scope === 'final' }),
  },
  guide: {
    owner: '05', lib: 'httpfile', stage: 2, repoCode: true,
    call: (mod, ctx, env) => mod.runDir({ docsDir: ctx.feature.docsAbs, top: env.top }),
  },
  drill: {
    owner: '09a', lib: 'signals', stage: 2, repoCode: true,
    call: async (mod, ctx) => {
      const r = await mod.drill(ctx);
      const lines = typeof mod.drillLines === 'function' ? mod.drillLines(r) : [];
      return Object.assign({}, r, { problems: lines.filter((line) => /^\s*red\b/.test(line)).map((line) => line.trim()) });
    },
  },
  coverage: {
    owner: '09b', lib: 'coverage', stage: 2, repoCode: false,
    call: (mod, ctx, env) => {
      const first = env.lineState && env.lineState.firstStartedMs;
      const args = { scope: env.scope, task: scopeTask(env), verifyRun: true };
      if (env.top) args.reportTop = env.top;
      if (Number.isFinite(first)) args.sinceMs = first;
      const r = mod.runFor(ctx, args);
      if (!r || r.measured === false) return r;
      const head = typeof mod.headLine === 'function' ? `coverage: ${mod.headLine(r)}` : null;
      return Object.assign({}, r, { ok: env.tier === 'S' ? true : r.ok, notVerified: [], problems: r.ok || !head ? [] : [head] });
    },
  },
  canary: {
    owner: '09b', lib: 'canary', stage: 2, repoCode: true,
    call: async (mod, ctx) => {
      const r = await mod.run(ctx, { depth: ctx.feature.control.depth });
      return Object.assign({}, r, { problems: r.ok || typeof mod.lines !== 'function' ? [] : mod.lines(r).filter((line) => /^canary: /.test(line)) });
    },
  },
  coldstart: {
    owner: '09a', lib: 'coldstart', stage: 2, repoCode: true,
    call: async (mod, ctx, env) => {
      const r = await mod.runColdstart(ctx, noLauncher(ctx, env) ? { mode: 'full', ifNeeded: true } : { mode: 'full' });
      const bad = (r.steps || []).filter((step) => step.ok === false && !step.levelOnly).map((step) => `cold start step "${step.name}" is red${step.exit === undefined || step.exit === null ? '' : ` (exit ${step.exit})`}`);
      const outside = (r.outsideHome || []).map((dir) => `cold start wrote a build cache outside the temp home: ${dir}`);
      return Object.assign({}, r, { problems: bad.concat(outside) });
    },
  },
};

const CALL_NAMES = {
  lessons: 'run', diffcheck: 'run', stacklint: 'run', observe: 'observe', 'rules-export': 'exportCheck', 'rules-routes': 'routesCheck',
  ui: 'milestoneLint', guide: 'runDir', drill: 'drill', coverage: 'runFor', canary: 'run', coldstart: 'runColdstart',
};

async function runAdapter(ctx, step, env) {
  const adapter = ADAPTERS[step.id];
  if (!adapter) return { status: 'error', reasons: [`unknown step "${step.id}"`] };
  const stage = stageOf(ctx, env.stage);
  if (stage > 0 && adapter.stage > stage) return { status: 'skipped', reasons: [], notVerified: [`${step.id}: not verified (forge stage ${adapter.stage})`] };
  const mod = load(env.modules, adapter.lib);
  if (!mod || typeof mod[CALL_NAMES[step.id]] !== 'function') return { status: 'skipped', reasons: [], notVerified: [`${step.id} is not installed`] };
  try {
    return mapResult(step.id, await adapter.call(mod, ctx, env));
  } catch (err) {
    if (err && err.skipped === true) return { status: 'skipped', reasons: [], notVerified: [`${step.id}: ${cut(err.message, TEXT_CHARS)}`] };
    return { status: 'error', reasons: [cut(err && err.message ? err.message : err, TEXT_CHARS)] };
  }
}

// #endregion

// #region Own steps

function frozenStep(ctx, env) {
  const st = taskloop.state(ctx);
  const changed = [];
  let held = 0;
  for (const key of Object.keys(st.frozen).sort()) {
    const entry = st.frozen[key];
    const rel = entry.path || key;
    if (entry.kind === 'held') held += 1;
    if (hash.fileDocHash(path.join(env.top, ...rel.split('/'))) !== entry.sha256) changed.push(rel);
  }
  const total = Object.keys(st.frozen).length;
  const reopened = st.reopened.map((item) => item.file).filter(Boolean);
  const detail = `${held} held ${held === 1 ? 'file' : 'files'}${total > held ? `, ${total - held} frozen` : ''}${reopened.length > 0 ? `, ${reopened.length} reopened` : ''}`;
  if (changed.length > 0) {
    return { status: 'red', detail, reasons: changed.slice(0, MAX_REASONS).map((file) => `frozen test changed: ${file}. Restore it, or run: forgectl task reopen-test ${file} --reason "<why, 10+ characters>"`), data: { reopened } };
  }
  return { status: 'green', detail, reasons: [], data: { held, frozen: total - held, reopened } };
}

function traceStep(ctx, env) {
  const upTo = env.scope === 'final' || env.milestone === null ? 'all' : env.milestone;
  const rows = evidence.acStatus(ctx, { upTo });
  const sum = evidence.counts(rows);
  const missing = rows.filter((row) => row.state === 'red' || row.state === 'no-test').map((row) => row.ac);
  const ok = missing.length === 0;
  ctx.append('trace.run', { ok, tree: env.tree, upTo, missing: missing.slice(0, 50) });
  const lines = evidence.formatTrace(rows);
  const detail = lines[lines.length - 1];
  if (ok) return { status: 'green', detail, reasons: [], data: sum };
  const note = evidence.planNote(ctx);
  const reasons = lines.slice(0, MAX_REASONS).map((line) => cut(line, TEXT_CHARS)).concat(note ? [cut(note, TEXT_CHARS)] : []);
  return { status: 'red', detail, reasons, data: Object.assign({ missing: missing.slice(0, 50) }, sum) };
}

const OWN = { frozen: frozenStep, trace: traceStep };

// #endregion

// #region Lines

function countsText(set, baseline) {
  const known = baseline && baseline.kind !== 'empty';
  const skipped = set.skipped > 0 ? `, ${set.skipped} skipped${known ? ' (baseline)' : ''}` : '';
  return `${set.total} tests, ${set.failed} failed${skipped}`;
}

/** The variables of an attack line from attack.runEnv of area 09b: { ok, env, problems }. Not installed: no extra variable. */
function attackEnv(ctx, env) {
  const attack = load(env.modules, 'attack');
  if (!attack || typeof attack.runEnv !== 'function') return { ok: true, env: {}, problems: [] };
  const view = Object.create(ctx);
  Object.defineProperty(view, 'repo', { value: Object.assign({}, ctx.repo, { top: env.top }), enumerable: true });
  const found = attack.runEnv(view) || {};
  return { ok: found.ok === true, env: found.env || {}, problems: texts(found.problems) };
}

/** After the first line that ran: the launcher of area 09a lists the .dev folder for the cleanup. Once per run; never fails the line. */
function noteDevFolder(ctx, env) {
  if (!env.lineState || env.lineState.devNoted) return;
  env.lineState.devNoted = true;
  const launcher = load(env.modules, 'launcher');
  if (!launcher || typeof launcher.noteDevFolder !== 'function') return;
  try {
    launcher.noteDevFolder(ctx);
  } catch (err) {
    env.lineState.devNoted = false;
  }
}

async function runLine(ctx, step, env) {
  let runEnv = env.runEnv;
  if (step.attack) {
    const extra = attackEnv(ctx, env);
    if (!extra.ok) {
      const reasons = (extra.problems.length > 0 ? extra.problems : ['the attack environment is not known']).slice(0, MAX_REASONS).map((text) => `attack run refused: ${text}`);
      return { status: 'red', seconds: 0, reasons, failed: [] };
    }
    runEnv = Object.assign({}, env.runEnv, extra.env);
  }
  const resultsDir = env.run.resultsDir(step.id);
  const r = await runner.runLine(step.argv, {
    cwd: env.cwd, env: runEnv, resultsDir, logFile: env.run.logFile, scope: env.scope, task: env.task || '', timeoutMs: env.timeoutMs, contract: env.contract,
  });
  const out = { exit: r.exit, seconds: r.seconds, reasons: [], failed: [] };
  if (env.lineState && !Number.isFinite(env.lineState.firstStartedMs)) env.lineState.firstStartedMs = r.startedMs;
  const last = () => failfacts.tail(env.run.logFile, { lines: FACT_LINES, indent: '      ' });
  if (r.exit === 124 || r.exit === 127) return Object.assign(out, { facts: last(), status: 'error', reasons: [cut(r.error || `exit ${r.exit}`, TEXT_CHARS)] });
  noteDevFolder(ctx, env);
  const files = env.run.keep(step.id, runner.collectResults(env.contract, { cwd: env.cwd, resultsDir, sinceMs: r.startedMs, untilMs: r.endedMs }));
  if (env.lineState) env.lineState.files += files.length;
  if (files.length === 0) {
    const status = verdict.judgeExit(r.exit);
    if (status === 'green' && step.needResults && (!env.lineState || env.lineState.files === 0)) {
      return Object.assign(out, { facts: last(), status: 'red', reasons: ['no result file'] });
    }
    return Object.assign(out, { facts: status === 'green' ? [] : last(), status, reasons: status === 'green' ? [] : [`exit code ${r.exit}`] });
  }
  const set = verdict.readRun(files, { pluginRoot: ctx.pluginRoot });
  const judged = verdict.judge(set, r.exit, env.baseline, { tightened: env.tightened });
  const blocking = new Set(judged.newFailed);
  const failed = set.result.tests.filter((test) => test.outcome === 'failed' && blocking.has(baselineLib.testName(test)));
  const facts = judged.status === 'green' ? [] : failed.length > 0 ? failfacts.failedTests(failed, { lines: 2, indent: '      ' }) : last();
  return Object.assign(out, {
    facts, status: judged.status, reasons: judged.reasons, counts: verdict.countsOf(set), failed: verdict.failedNames(set), detail: countsText(set, env.baseline),
    ids: set.ids, tightened: judged.status === 'green' ? verdict.tightened(set, env.baseline) : [],
  });
}

function lineSteps(lines, scope, extra) {
  const seen = {};
  return lines.map((line, index) => {
    const parsed = plandoc.tokenize(line);
    if (parsed.error || !parsed.tokens || parsed.tokens.length === 0) {
      throw fail('EREFUSED', `verify line "${cut(line, 120)}": ${parsed.error || 'the line is empty'}`);
    }
    const verb = runner.verbOf(parsed.tokens);
    const name = verb && /^[a-z][a-z0-9-]*$/i.test(verb) ? verb.toLowerCase() : `line${index + 1}`;
    seen[name] = (seen[name] || 0) + 1;
    const argv = verb === 'e2e' && extra ? parsed.tokens.concat(extra) : parsed.tokens;
    return { id: seen[name] > 1 ? `${name}-${seen[name]}` : name, owner: '05', kind: 'line', argv, verb, window: false, row: true, text: line };
  });
}

// #endregion

function own(id) {
  return { id, owner: '05', kind: 'own', argv: null, window: false };
}

function adapter(id, window) {
  return { id, owner: ADAPTERS[id].owner, kind: 'adapter', argv: null, window: Boolean(window) };
}

function repeatStep(ctx, lines, opts) {
  const e2e = lines.find((step) => step.verb === 'e2e');
  const launcher = load(opts.modules, 'launcher');
  if (!e2e || !launcher || typeof launcher.changedE2eFiles !== 'function') return null;
  let files = [];
  try {
    files = launcher.changedE2eFiles(ctx.repo.top, opts.from) || [];
  } catch (err) {
    files = [];
  }
  if (!Array.isArray(files) || files.length === 0) return null;
  const base = e2e.argv.filter((word, index, all) => word !== '--repeat' && all[index - 1] !== '--repeat');
  return { id: 'e2e-repeat', owner: '09a', kind: 'line', argv: base.concat('--repeat', '3', '--only', ...files.slice(0, 50)), verb: 'e2e', window: true, row: true, text: 'changed e2e files, 3 times' };
}

function canaryDue(ctx, opts) {
  const mod = load(opts.modules, 'canary');
  if (!mod || typeof mod.due !== 'function') return true;
  try {
    return Boolean((mod.due(ctx) || {}).due);
  } catch (err) {
    return true;
  }
}

/**
 * The ordered steps of a verify run: plan(ctx, scope, { contract, milestone, modules, stage, from })
 * -> [{ id, owner, kind: 'own'|'line'|'adapter', argv, window, verb?, row?, needResults?, always? }].
 * scope: 'task', 'milestone' or 'final'. Throws EREFUSED for a missing or broken verify line.
 * @remarks The step "state" is first and is checked by the caller before the run starts. A "down" line has `always: true`: it runs after a red step too.
 */
function plan(ctx, scope, options) {
  const opts = options || {};
  const control = ctx.feature.control;
  const verify = (opts.contract && opts.contract.verify) || {};
  const small = control.tier === 'S';
  if (scope === 'task') {
    if (!verify.task) throw fail('EREFUSED', 'the plan has no verify line for "task"');
    return lineSteps([verify.task], scope).map((step) => Object.assign(step, { id: 'task', needResults: true }));
  }
  const wanted = scope === 'final' ? verify.final : verify.milestone;
  const lines = lineSteps(Array.isArray(wanted) ? wanted : [], scope, scope === 'final' && control.depth === 'deep' ? ['--repeat', '3'] : null);
  if (lines.length === 0) throw fail('EREFUSED', `the plan has no verify line for "${scope}"`);
  const lastReal = lines.map((step) => step.verb !== 'down').lastIndexOf(true);
  if (lastReal >= 0) lines[lastReal].needResults = true;
  for (const step of lines) if (step.verb === 'down') step.always = true;

  const windowIds = (small ? WINDOW_SMALL : WINDOW_FULL).filter((id) => id !== 'ui' || control.ui === true);
  const window = windowIds.map((id) => adapter(id, true));
  if (!small) {
    const attack = lineSteps(Array.isArray(verify.attack) ? verify.attack : [], scope).map((step, index) => Object.assign(step, { id: index === 0 ? 'attack' : `attack-${index + 1}`, window: true, attack: true }));
    const at = window.findIndex((step) => step.id === 'rules-export');
    window.splice(at < 0 ? window.length : at, 0, ...attack);
    const repeat = repeatStep(ctx, lines, opts);
    if (repeat) window.unshift(repeat);
  }
  const e2eAt = lines.findIndex((step) => step.verb === 'e2e');
  const windowAt = e2eAt >= 0 ? e2eAt : lastReal;
  const body = lines.slice(0, windowAt + 1).concat(window, lines.slice(windowAt + 1));

  const steps = [own('state'), own('frozen'), adapter('lessons'), adapter('diffcheck'), adapter('stacklint'), ...body, adapter('coverage')];
  if (!small && canaryDue(ctx, opts)) steps.push(adapter('canary'));
  steps.push(own('trace'));
  if (!small && scope === 'final') steps.push(adapter('coldstart'));
  return steps;
}

/**
 * Run one step: runStep(ctx, step, env) -> { status, seconds, counts, reasons, failed, notVerified, data, detail, exit, ids, tightened, facts }.
 * facts: what failed in a command line, for the screen: the failed tests with their messages, else the last lines of the output. Never stored.
 * env: { run, scope, milestone, task, tier, top, cwd, tree, contract, baseline, runEnv, timeoutMs, lineState, tightened, modules, stage, startedMs }.
 * status: 'green', 'red', 'error' or 'skipped'. Never throws: an error of a step is the status 'error'.
 */
async function runStep(ctx, step, env) {
  const startedMs = Date.now();
  let result;
  try {
    if (step.kind === 'line') result = await runLine(ctx, step, env);
    else if (step.kind === 'adapter') result = await runAdapter(ctx, step, env);
    else if (OWN[step.id]) result = OWN[step.id](ctx, env);
    else result = { status: 'green', reasons: [] };
  } catch (err) {
    result = { status: 'error', reasons: [cut(err && err.message ? err.message : err, TEXT_CHARS)] };
  }
  const out = Object.assign({ reasons: [], failed: [], notVerified: [] }, result);
  if (out.seconds === undefined) out.seconds = Math.round((Date.now() - startedMs) / 100) / 10;
  if (out.data === undefined) delete out.data;
  return out;
}

/** True when the step runs code of the repo, so the code tree id is compared after it. */
function runsRepoCode(step) {
  if (step.kind === 'line') return true;
  return step.kind === 'adapter' && Boolean(ADAPTERS[step.id] && ADAPTERS[step.id].repoCode);
}

/** The code tree id of a checkout now, never from a cache. */
function treeNow(ctx, top) {
  return live.tree(top ? { top } : ctx.repo, ctx.feature.docsRel);
}

module.exports = { plan, runStep, runsRepoCode, treeNow, mapResult, load, stageOf, ADAPTERS };
