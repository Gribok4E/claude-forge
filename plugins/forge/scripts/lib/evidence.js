'use strict';
const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');
const jsonfile = require('./jsonfile');
const lock = require('./lock');
const store = require('./store');
const verdict = require('./verdict');

const RUN_FILE = /^r-(\d{4,})\.json$/;
const KINDS = ['task-red', 'task-green', 'task-check', 'held-red', 'milestone', 'final'];
const SCOPES = ['task', 'milestone', 'final'];
const ID_LOCK_WAIT_MS = 20000;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return ctx.feature;
}

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(name.replace(/^\.\//, ''))) return null;
    throw err;
  }
}

/** A milestone as a number: 'M2', 'm2' and 2 give 2; 'finish' stays 'finish'; nothing gives null. */
function milestoneNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value === 'finish') return 'finish';
  const m = /^[Mm]?(\d+)$/.exec(String(value));
  return m ? Number(m[1]) : null;
}

// #region Files

function dirOf(ctx) {
  return needFeature(ctx).paths.evidence;
}

function fileOf(ctx, run) {
  return path.join(dirOf(ctx), `${run}.json`);
}

function runNumber(run) {
  const m = /(\d+)$/.exec(String(run || ''));
  return m ? Number(m[1]) : 0;
}

function runIds(ctx) {
  const dir = dirOf(ctx);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    return [];
  }
  return names.filter((name) => RUN_FILE.test(name)).map((name) => name.slice(0, -'.json'.length)).sort((a, b) => runNumber(b) - runNumber(a));
}

function lastSeq(ctx) {
  const last = store.lastEvent(ctx, null);
  return last ? last.seq : 0;
}

function shortHead(ctx) {
  const sha = git.headSha(ctx.repo.top);
  return sha ? sha.slice(0, 7) : null;
}

function firstRecord(ctx, run, opts) {
  return {
    run,
    kind: opts.kind,
    scope: opts.scope,
    milestone: milestoneNumber(opts.milestone),
    task: opts.task || null,
    status: 'running',
    finished: false,
    tree: opts.tree !== undefined ? opts.tree : ctx.live.tree(),
    treeEnd: null,
    head: shortHead(ctx),
    contract: opts.contract || null,
    baseline: opts.baseline || null,
    forge: ctx.version || null,
    clean: Boolean(opts.clean),
    seq: lastSeq(ctx),
    started: ctx.now().toISOString(),
    seconds: 0,
    steps: [],
    ids: {},
    flaky: [],
    tightened: [],
    notVerified: [],
  };
}

function save(ctx, record) {
  const file = fileOf(ctx, record.run);
  const onDisk = jsonfile.readJson(file);
  if (onDisk && onDisk.finished === true) throw fail('EFINISHED', `evidence record ${record.run} is finished: it is never edited`);
  jsonfile.writeJsonAtomic(file, record);
  return record;
}

function finish(ctx, record, startedMs) {
  record.finished = true;
  record.seconds = Math.max(0, Math.round((Date.now() - startedMs) / 1000));
  if (record.treeEnd === null || record.treeEnd === undefined) record.treeEnd = record.tree;
  if (record.status === 'running') record.status = 'error';
  return save(ctx, record);
}

/**
 * Start an evidence run: newRun(ctx, { kind, scope, milestone, task, tree, contract, baseline, clean })
 * -> { run, dir, logFile, record, resultsDir(stepId), keep(stepId, files), save(record), finish(record) }.
 * The next id r-NNNN is taken under a lock and the first record (status 'running') is written at once.
 */
function newRun(ctx, options) {
  const opts = options || {};
  if (!KINDS.includes(opts.kind)) throw fail('EKIND', `unknown evidence kind "${opts.kind}"`);
  if (!SCOPES.includes(opts.scope)) throw fail('ESCOPE', `unknown evidence scope "${opts.scope}"`);
  const dir = dirOf(ctx);
  fs.mkdirSync(dir, { recursive: true });
  const startedMs = Date.now();
  const record = firstRecord(ctx, null, opts);
  lock.withLockSync(path.join(dir, 'r.lock'), () => {
    const ids = runIds(ctx);
    record.run = 'r-' + String((ids.length > 0 ? runNumber(ids[0]) : 0) + 1).padStart(4, '0');
    jsonfile.writeJsonAtomic(fileOf(ctx, record.run), record);
  }, { timeoutMs: ID_LOCK_WAIT_MS });
  const runDir = path.join(dir, record.run);
  const stepDir = (stepId) => path.join(runDir, String(stepId).replace(/[^A-Za-z0-9._-]+/g, '-') || 'step');
  return {
    run: record.run,
    dir: runDir,
    logFile: path.join(dir, `${record.run}.log`),
    record,
    resultsDir(stepId) {
      const target = stepDir(stepId);
      fs.mkdirSync(target, { recursive: true });
      return target;
    },
    keep(stepId, files) {
      return keepResults(stepDir(stepId), files);
    },
    save: (changed) => save(ctx, changed || record),
    finish: (changed) => finish(ctx, changed || record, startedMs),
  };
}

function keepResults(target, files) {
  const kept = [];
  const list = (Array.isArray(files) ? files : []).map((item) => (typeof item === 'string' ? item : item && item.path)).filter(Boolean);
  list.forEach((file, index) => {
    const inside = path.relative(target, file);
    if (inside !== '' && !inside.startsWith('..') && !path.isAbsolute(inside)) {
      kept.push(file);
      return;
    }
    try {
      fs.mkdirSync(target, { recursive: true });
      const copy = path.join(target, `${String(index + 1).padStart(2, '0')}-${path.basename(file)}`);
      fs.copyFileSync(file, copy);
      kept.push(copy);
    } catch (err) {
      kept.push(file);
    }
  });
  return kept;
}

/** One evidence record by its run id, or null (also for a broken file). */
function read(ctx, run) {
  if (!/^r-\d{4,}$/.test(String(run))) return null;
  try {
    const record = jsonfile.readJson(fileOf(ctx, run));
    return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
  } catch (err) {
    if (err.code === 'EDAMAGED') return null;
    throw err;
  }
}

function matches(record, filter) {
  if (filter.scope !== undefined && record.scope !== filter.scope) return false;
  if (filter.kind !== undefined && record.kind !== filter.kind) return false;
  if (filter.tree !== undefined && record.tree !== filter.tree) return false;
  if (filter.milestone !== undefined && record.milestone !== milestoneNumber(filter.milestone)) return false;
  if (filter.task !== undefined && record.task !== filter.task) return false;
  if (filter.finished !== undefined && Boolean(record.finished) !== filter.finished) return false;
  return true;
}

/**
 * The commit at which milestone n starts, or null: milestoneStart(ctx, 2). M1 starts at the first approval of the plan, a later milestone at the
 * last approval of the gate before it that came before its first "task start". Without such an approval the HEAD at that first start counts.
 * @remarks A gate that is approved again while the milestone is open never moves the start: the code written before it stays in the range.
 */
function milestoneStart(ctx, n) {
  const gate = n > 1 ? 'm' + (n - 1) : 'plan';
  const first = store.events(ctx, { type: 'task.started', where: (event) => Boolean(event.data) && event.data.milestone === n })[0] || null;
  const before = store.events(ctx, { type: 'gate.approved', where: (event) => Boolean(event.data) && event.data.gate === gate && Boolean(event.head) && (!first || event.seq < first.seq) });
  const start = (n > 1 ? before[before.length - 1] : before[0]) || first;
  return (start && start.head) || null;
}

/** Evidence records, newest first: list(ctx, { scope, kind, tree, milestone, task, finished }). */
function list(ctx, filter) {
  const want = filter || {};
  return runIds(ctx).map((run) => read(ctx, run)).filter((record) => record && matches(record, want));
}

// #endregion

// #region Stale and reuse

function namesRecord(event, record) {
  const data = event.data || {};
  if (event.type === 'rework.started') {
    const m = milestoneNumber(data.milestone);
    return m === 'finish' ? record.scope === 'final' : record.scope === 'milestone' && m === record.milestone;
  }
  if (record.scope === 'final') return data.final === true;
  if (record.scope === 'milestone') return (data.milestones || []).map(milestoneNumber).includes(record.milestone);
  return record.task !== null && (data.tasks || []).includes(record.task);
}

/** True when an evidence.staled or rework.started event that names the record's milestone, task or final scope is newer than the record. */
function isStale(ctx, record) {
  if (!record) return false;
  const since = Number(record.seq) || 0;
  return store.events(ctx, { type: ['evidence.staled', 'rework.started'], where: (event) => event.seq > since && namesRecord(event, record) }).length > 0;
}

/** Append evidence.staled: markStale(ctx, { tasks, milestones, final, reason }) -> { seq }. */
function markStale(ctx, options) {
  const opts = options || {};
  const data = {
    tasks: Array.isArray(opts.tasks) ? opts.tasks.map(String) : [],
    milestones: (Array.isArray(opts.milestones) ? opts.milestones : []).map(milestoneNumber).filter((n) => typeof n === 'number'),
    reason: String(opts.reason || ''),
  };
  if (opts.final === true) data.final = true;
  return ctx.append('evidence.staled', data);
}

/**
 * The record a milestone verify may reuse: findGreen(ctx, { scope, tree, contract, baseline, milestone }) -> record or null.
 * Same scope, code tree, contract hash, baseline hash and forge version; green, finished and not stale.
 */
function findGreen(ctx, want) {
  const q = want || {};
  const filter = { scope: q.scope, tree: q.tree, finished: true };
  if (q.milestone !== undefined) filter.milestone = q.milestone;
  if (q.task !== undefined) filter.task = q.task;
  const found = list(ctx, filter).find((record) => record.status === 'green'
    && record.contract === (q.contract || null)
    && record.baseline === (q.baseline || null)
    && record.forge === (ctx.version || null)
    && !isStale(ctx, record));
  return found || null;
}

/** Step ids of the unfinished or failed-to-run last record that a new run of the same scope and tree may skip: only green steps before the first other one. */
function resumeSteps(ctx, want) {
  const q = want || {};
  const filter = { scope: q.scope, tree: q.tree };
  if (q.milestone !== undefined) filter.milestone = q.milestone;
  const last = list(ctx, filter)[0];
  if (!last || isStale(ctx, last)) return { from: null, skip: [] };
  if (last.finished === true && last.status !== 'error') return { from: null, skip: [] };
  if (last.contract !== (q.contract || null) || last.baseline !== (q.baseline || null) || last.forge !== (ctx.version || null)) return { from: null, skip: [] };
  const skip = [];
  for (const step of Array.isArray(last.steps) ? last.steps : []) {
    if (step.status !== 'green') break;
    skip.push(step.id);
  }
  return { from: last.run, skip };
}

// #endregion

// #region Acceptance criteria

function wantedIds(ctx) {
  const plandoc = require('./plandoc');
  let map = {};
  try {
    map = plandoc.loadContract(ctx, { approved: true }).coverage || {};
  } catch (err) {
    if (err.code !== 'EPLAN_NOFILE') throw err;
    throw fail('ENOPLAN', 'no approved plan: ' + err.message);
  }
  const wanted = Object.keys(map).map((id) => ({ ac: id, milestone: map[id].milestone || null, level: map[id].level }));
  const rules = guarded('./rules');
  const required = rules && typeof rules.requiredIds === 'function' ? rules.requiredIds(ctx) || [] : [];
  const owners = required.some((id) => !map[id]) ? ruleMilestones(ctx, map) : new Map();
  for (const id of required) {
    if (map[id]) continue;
    const owner = owners.get(String(id).split('.')[0]) || null;
    const row = { ac: id, milestone: owner ? owner.first : null, level: 'rule' };
    if (owner && owner.last !== owner.first) row.until = owner.last;
    wanted.push(row);
  }
  return wanted;
}

function workingPlan(ctx) {
  try {
    return fs.readFileSync(path.join(ctx.feature.docsAbs, 'plan.md'), 'utf8');
  } catch (err) {
    return null;
  }
}

function planCards(ctx) {
  const text = require('./approved').text(ctx, 'plan', `${ctx.feature.docsRel}/plan.md`);
  const used = text === null ? workingPlan(ctx) : text;
  return used === null ? [] : require('./plandoc').parseTasks(used);
}

/** A line when the "rules:" lines of the working cards differ from the approved plan that trace reads, else null. */
function planNote(ctx) {
  const approvedText = require('./approved').text(ctx, 'plan', `${ctx.feature.docsRel}/plan.md`);
  const now = workingPlan(ctx);
  if (approvedText === null || now === null) return null;
  const plandoc = require('./plandoc');
  const rulesOf = (text) => new Map(plandoc.parseTasks(text).map((card) => [card.id, (card.rules || []).slice().sort().join(',')]));
  const before = rulesOf(approvedText);
  const after = rulesOf(now);
  const differ = [...after.keys()].filter((id) => before.has(id) && before.get(id) !== after.get(id)).sort();
  if (differ.length === 0) return null;
  return `trace reads the "rules:" lines of the approved plan. The working plan.md differs for ${differ.join(', ')}: that edit counts after the next approval of the plan (/forge:change).`;
}

function specAcs(ctx) {
  try {
    return require('./specdoc').loadDocs(ctx).spec.reqs.flatMap((req) => req.acs.filter((ac) => !ac.withdrawn));
  } catch (err) {
    return [];
  }
}

/**
 * The milestones of each rule: rule id -> { first: 'M<n>', last: 'M<n>' }, the lowest and the highest milestone of the cards whose
 * "rules:" line names it and of the coverage rows of the ACs whose text names it. A rule that no card and no AC names has no owner: every milestone wants it.
 * @remarks A row of the rule is wanted from `first`. Before `last` a row without a test is deferred, not missing: a later card may prove it.
 */
function ruleMilestones(ctx, map, cards) {
  const out = new Map();
  const take = (rule, milestone) => {
    const n = milestoneNumber(milestone);
    if (typeof n !== 'number') return;
    const held = out.get(rule);
    if (!held) return out.set(rule, { first: `M${n}`, last: `M${n}` });
    if (n < milestoneNumber(held.first)) held.first = `M${n}`;
    if (n > milestoneNumber(held.last)) held.last = `M${n}`;
    return null;
  };
  for (const card of cards || planCards(ctx)) for (const rule of card.rules || []) take(rule, card.milestone);
  for (const ac of specAcs(ctx)) {
    const row = map[ac.id];
    if (!row) continue;
    for (const rule of String(ac.text || '').match(/BR-\d{3}/g) || []) take(rule, row.milestone);
  }
  return out;
}

function inScope(row, upTo) {
  if (upTo === undefined || upTo === null || upTo === 'all') return true;
  const limit = milestoneNumber(upTo);
  const own = milestoneNumber(row.milestone);
  return typeof limit !== 'number' || typeof own !== 'number' || own <= limit;
}

function proofRecord(ctx) {
  const tree = ctx.live.tree();
  return list(ctx, { tree }).find((record) => record.scope === 'milestone' || record.scope === 'final') || null;
}

function stateOf(row, tests, upTo) {
  if (row.level === 'manual') return 'manual';
  if (row.level === 'nv') return 'nv';
  const limit = upTo === undefined || upTo === null || upTo === 'all' ? null : milestoneNumber(upTo);
  if (tests.length === 0 && row.until && typeof limit === 'number' && limit < milestoneNumber(row.until)) return 'deferred';
  if (tests.length === 0) return 'no-test';
  return tests.every((test) => test.status === 'passed') ? 'green' : 'red';
}

function idOrder(a, b) {
  return a.ac < b.ac ? -1 : a.ac > b.ac ? 1 : 0;
}

/**
 * The proof state of every wanted ID: acStatus(ctx, { upTo }) -> [{ ac, milestone, level, mark, tests: [{ test, status, run }], state }].
 * upTo: a milestone ('M2' or 2) or 'all'. state: 'green', 'red', 'no-test', 'manual', 'nv', 'deferred' (a rule row without a test that a later card also names).
 * Tests come from the newest milestone or final record of the current code tree.
 */
function acStatus(ctx, options) {
  const upTo = options && options.upTo;
  const record = proofRecord(ctx);
  const ids = record && record.ids ? record.ids : {};
  return wantedIds(ctx).filter((row) => inScope(row, upTo)).sort(idOrder).map((row) => {
    const automated = row.level !== 'manual' && row.level !== 'nv';
    const tests = automated ? (ids[row.ac] || []).map((item) => ({ test: item.test, status: item.status, run: record.run })) : [];
    return { ac: row.ac, milestone: row.milestone, level: row.level, mark: automated ? null : row.level, tests, state: stateOf(row, tests, upTo) };
  });
}

/** Counts of acStatus rows: { automatedGreen, manual, nv, withoutProof, deferred }. */
function counts(rows) {
  const out = { automatedGreen: 0, manual: 0, nv: 0, withoutProof: 0, deferred: 0 };
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.state === 'green') out.automatedGreen += 1;
    else if (row.state === 'deferred') out.deferred += 1;
    else if (row.state === 'manual') out.manual += 1;
    else if (row.state === 'nv') out.nv += 1;
    else out.withoutProof += 1;
  }
  return out;
}

function traceDetail(row) {
  if (row.state === 'no-test') return 'no test name carries this ID';
  const bad = row.tests.find((test) => test.status !== 'passed') || row.tests[0];
  const note = bad.status === 'skipped' ? ' skipped' : '';
  return `${bad.test}${note} (${bad.run})`;
}

/** The trace output: one line per ID without proof, then one count line. */
function formatTrace(rows) {
  const all = Array.isArray(rows) ? rows : [];
  const lines = all
    .filter((row) => row.state === 'red' || row.state === 'no-test')
    .map((row) => [row.ac.padEnd(8), String(row.milestone || '-').padEnd(2), String(row.level || '').padEnd(4), row.state.padEnd(7), traceDetail(row)].join('  '));
  const sum = counts(all);
  lines.push(`ACs: ${sum.automatedGreen} automated green, ${sum.manual} manual, ${sum.nv} not verifiable here, ${sum.withoutProof} without proof${sum.deferred > 0 ? `, ${sum.deferred} rule rows wait for a later milestone` : ''}`);
  return lines;
}

// #endregion

// #region One test

function resultFiles(dir) {
  const out = [];
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...resultFiles(full));
    else if (/\.(trx|xml)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

/** The name without a trailing argument list: "Adds(a: 1, b: 2)" -> "Adds". A name without one stays as it is. */
function withoutArgs(name) {
  const text = String(name || '').trim();
  if (!text.endsWith(')')) return text;
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    if (text[i] === ')') depth += 1;
    else if (text[i] === '(' && (depth -= 1) === 0) return i > 0 ? text.slice(0, i).trim() : text;
  }
  return text;
}

/**
 * True when the test row has this name: the full name, "class :: name", "class.name", "class.method" (TRX TestMethod name), or one of them without the argument list.
 * <remarks>A theory has one row per data set. Its name without the arguments matches every row, so all rows must pass.</remarks>
 */
function sameTest(test, name) {
  const className = test.className || '';
  const wanted = String(name).trim();
  for (const base of [String(test.name || ''), withoutArgs(test.name)]) {
    const names = [base, className ? `${className} :: ${base}` : base, className ? `${className}.${base}` : base];
    if (names.includes(wanted)) return true;
  }
  return Boolean(className && test.methodName) && `${className}.${test.methodName}` === wanted;
}

/** True when the test passed in the newest green, not stale record of the current code tree. The result files kept in the run folder are read. */
function testPassed(ctx, name) {
  const tree = ctx.live.tree();
  const record = list(ctx, { tree, finished: true }).find((item) => item.status === 'green' && !isStale(ctx, item));
  if (!record || typeof name !== 'string' || name === '') return false;
  const set = verdict.readRun(resultFiles(path.join(dirOf(ctx), record.run)), { pluginRoot: ctx.pluginRoot });
  const found = set.result.tests.filter((test) => sameTest(test, name));
  return found.length > 0 && found.every((test) => test.outcome === 'passed');
}

// #endregion

module.exports = {
  newRun, read, list, findGreen, resumeSteps, markStale, isStale, acStatus, formatTrace, counts, testPassed, sameTest, milestoneNumber,
  planNote, ruleMilestones, milestoneStart, KINDS, SCOPES,
};
