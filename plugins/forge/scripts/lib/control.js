'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { readJson } = require('./jsonfile');
const ledger = require('./ledger');
const protectedStore = require('./protected');
const { isTypedOnly } = require('./events');

const TIERS = ['S', 'M', 'L'];
const ARMED_FIELDS = [
  'feature', 'branch', 'kind', 'program', 'tier', 'depth', 'repoType', 'docsPath', 'domainPath', 'base',
  'dirtyAtIntake', 'idea', 'ticket', 'home',
];

/** A control record with no event applied. */
function empty() {
  return {
    v: 1, forge: null, feature: null, branch: null, home: null, kind: 'feature', program: null, tier: null,
    depth: 'standard', ui: null, repoType: null, docsPath: null, domainPath: 'docs/domain.md', base: null,
    dirtyAtIntake: [], idea: null, ticket: null, state: null, sessions: [], playback: null, change: null,
    milestones: null, pr: null, extra: {}, gates: {}, tasks: {},
    evidence: { task: {}, milestone: {}, final: null }, rework: {}, reopened: [],
    counters: { denied: 0, incidents: 0, agents: 0, notes: 0 },
    head: null, ledger: { seq: 0, size: 0 }, damaged: null,
  };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function listOf(value) {
  return Array.isArray(value) ? value : [];
}

function gateOf(c, name) {
  if (!c.gates[name]) c.gates[name] = { approved: null, proposed: null, proposals: 0 };
  return c.gates[name];
}

function taskOf(c, id, milestone) {
  if (!c.tasks[id]) c.tasks[id] = { m: milestone === undefined ? null : milestone, state: 'started', fails: 0, tests: {} };
  return c.tasks[id];
}

/**
 * Keep the new IDs that the approved plan does not cover: { id: seq of the first impact run that named it }.
 * @remarks An ID keeps its first seq, so a second impact run after a proposal of the plan does not hold the gate again.
 */
function markNew(c, seq, ids) {
  if (!c.change) return;
  const old = Object.assign({}, c.added, c.change.uncovered);
  delete c.added;
  delete c.change.uncovered;
  if (ids.length > 0) c.change.uncovered = Object.fromEntries(ids.map((id) => [id, old[id] || seq]));
}

/** The same for new IDs that were written with no /forge:change: the approval of their document names them. */
function markAdded(c, seq, ids) {
  const old = c.added || {};
  delete c.added;
  if (ids.length > 0) c.added = Object.fromEntries(ids.map((id) => [id, old[id] || seq]));
}

function laterThan(marks, seq) {
  const left = Object.entries(marks || {}).filter(([, at]) => at > seq);
  return left.length > 0 ? Object.fromEntries(left) : null;
}

/** The plan proposed at seq is approved: its lint checked every ID named before. A newer ID stays open. */
function coverNew(c, seq) {
  for (const [holder, key] of [[c, 'added'], [c.change, 'uncovered']]) {
    if (!holder || !holder[key]) continue;
    const left = laterThan(holder[key], seq);
    delete holder[key];
    if (left) holder[key] = left;
  }
}

function approve(c, e, d) {
  if (typeof d.gate !== 'string') return;
  const g = gateOf(c, d.gate);
  if (d.gate === 'plan') coverNew(c, g.proposed ? g.proposed.seq : e.seq);
  else if (Array.isArray(d.uncovered)) markAdded(c, e.seq, d.uncovered.filter((id) => typeof id === 'string'));
  g.approved = {
    seq: e.seq, t: e.t, hashes: d.hashes || {}, tree: d.tree || null, forge: e.forge || null,
    lintSet: d.lintSet === undefined ? null : d.lintSet,
  };
  g.proposed = null;
  g.proposals = 0;
  if (d.ui !== undefined) c.ui = d.ui;
  if (d.milestones !== undefined) c.milestones = d.milestones;
  if (d.gate === 'finish') c.state = 'done';
}

function arm(c, d) {
  if (c.state !== null) return false;
  for (const key of ARMED_FIELDS) {
    if (d[key] !== undefined) c[key] = d[key];
  }
  if (d.extra && typeof d.extra === 'object') Object.assign(c.extra, d.extra);
  c.state = c.kind === 'quick' ? 'quick' : 'armed';
  return true;
}

const FOLD = {
  'feature.armed'(c, e, d) { arm(c, d); },
  'feature.adopted'(c, e, d) {
    if (!arm(c, d)) return;
    for (const item of Array.isArray(d.approvals) ? d.approvals : []) approve(c, e, item || {});
  },
  'feature.updated'(c, e, d) {
    if (!d.extra || typeof d.extra !== 'object') return;
    Object.assign(c.extra, d.extra);
    if (typeof d.extra.ticket === 'string' && d.extra.ticket !== '') c.ticket = d.extra.ticket;
  },
  'feature.retiered'(c, e, d) {
    if (d.tier !== undefined) c.tier = d.tier;
    if (d.depth !== undefined) c.depth = d.depth;
  },
  'feature.raised'(c, e, d) {
    if (TIERS.includes(d.tier) && TIERS.indexOf(d.tier) > TIERS.indexOf(c.tier)) c.tier = d.tier;
    if (d.depth === 'deep') c.depth = 'deep';
  },
  'feature.paused'(c) { if (c.state === 'armed') c.state = 'paused'; },
  'feature.resumed'(c) { if (c.state === 'paused') c.state = 'armed'; },
  'feature.reopened'(c) {
    if (c.state !== 'done') return;
    c.state = 'armed';
    c.pr = null;
    c.counters.reopens = (c.counters.reopens || 0) + 1;
    if (c.gates.finish) Object.assign(c.gates.finish, { approved: null, proposed: null, proposals: 0 });
  },
  'feature.rebranched'(c, e, d) { if (typeof d.to === 'string') c.branch = d.to; },
  'session.bound'(c, e, d) {
    const id = d.session || e.session;
    if (!id) return;
    c.sessions = c.sessions.filter((item) => item !== id).concat(id).slice(-5);
  },
  'playback.confirmed'(c, e) { c.playback = e.seq; },
  'change.requested'(c, e, d) { c.change = { seq: e.seq, text: d.text === undefined ? null : d.text, id: d.id === undefined ? null : d.id }; },
  'change.assessed'(c, e, d) { markNew(c, e.seq, listOf(d.uncovered).filter((id) => typeof id === 'string')); },
  'change.closed'(c, e, d) {
    if (c.change && (d.id === undefined || c.change.id === null || c.change.id === d.id)) c.change = null;
  },
  'gate.proposed'(c, e, d) {
    if (typeof d.gate !== 'string') return;
    const g = gateOf(c, d.gate);
    g.proposed = { seq: e.seq, t: e.t, hashes: d.hashes || {}, tree: d.tree || null };
    g.proposals += 1;
  },
  'gate.approved'(c, e, d) { approve(c, e, d); },
  'task.started'(c, e, d) {
    const t = taskOf(c, d.task, d.milestone);
    if (d.milestone !== undefined) t.m = d.milestone;
    t.state = 'started';
    t.fails = 0;
    if (isObject(d.tests) && Object.keys(d.tests).length > 0) {
      Object.assign(t.tests, d.tests);
      t.held = listOf(t.held).concat(Object.keys(d.tests).filter((file) => !listOf(t.held).includes(file)));
    }
  },
  'task.red'(c, e, d) {
    const t = taskOf(c, d.task, d.milestone);
    t.state = 'red';
    Object.assign(t.tests, d.tests || {});
  },
  'task.green'(c, e, d) {
    const t = taskOf(c, d.task);
    if (d.verdict === 'pass') {
      t.state = 'green';
      c.evidence.task[d.task] = { verdict: 'green', tree: d.tree || null, seq: e.seq };
    } else if (d.refused !== true) {
      t.fails += 1;
    }
  },
  'task.committed'(c, e, d) {
    const t = c.tasks[d.task];
    if (!t) return;
    t.state = 'done';
    for (const file of Object.keys(t.tests)) {
      if (!listOf(t.held).includes(file)) delete t.tests[file];
    }
  },
  'task.retried'(c, e, d) {
    const t = c.tasks[d.task];
    if (t) t.fails = 0;
  },
  'test.reopened'(c, e, d) {
    const same = (file) => String(file).toLowerCase() === String(d.file).toLowerCase();
    for (const id of [d.task].concat(listOf(d.also))) {
      const t = c.tasks[id];
      if (!t) continue;
      for (const file of Object.keys(t.tests)) if (same(file)) delete t.tests[file];
      if (t.held) t.held = t.held.filter((file) => !same(file));
      if (id === d.task && ['green', 'red'].includes(t.state)) t.state = 'started';
    }
    c.reopened.push({ file: d.file, task: d.task, reason: d.reason === undefined ? null : d.reason, seq: e.seq });
  },
  'verify.recorded'(c, e, d) {
    const record = { verdict: d.verdict, tree: d.tree || null, seq: e.seq, t: e.t };
    if (d.scope === 'final') c.evidence.final = record;
    else if (d.scope === 'milestone') c.evidence.milestone[String(d.milestone)] = record;
    else if (d.scope === 'task') c.evidence.task[d.task] = record;
  },
  'rework.started'(c, e, d) {
    const key = String(d.milestone);
    c.rework[key] = (c.rework[key] || 0) + 1;
    const gate = d.milestone === 'finish' ? 'finish' : 'm' + key;
    if (d.milestone === 'finish') c.evidence.final = null;
    else delete c.evidence.milestone[key];
    if (c.gates[gate]) c.gates[gate].proposed = null;
  },
  'evidence.staled'(c, e, d) {
    for (const task of listOf(d.tasks)) delete c.evidence.task[task];
    for (const n of listOf(d.milestones)) {
      delete c.evidence.milestone[String(n)];
      if (c.gates['m' + n]) c.gates['m' + n].proposed = null;
    }
    if (d.final === true) c.evidence.final = null;
  },
  'pr.printed'(c, e, d) { c.pr = { seq: e.seq, mode: d.mode === undefined ? null : d.mode }; },
  'note.added'(c) { c.counters.notes += 1; },
  'gate.denied'(c) { c.counters.denied += 1; },
  'incident.recorded'(c) { c.counters.incidents += 1; },
  'agent.started'(c) { c.counters.agents += 1; },
};

/**
 * Apply one event to a control record (changes and returns it).
 * <remarks>A typed-only event counts only through verify (event -> the sealed copy of the protected store, or null). Without verify it never counts.</remarks>
 */
function apply(control, event, verify) {
  const real = isTypedOnly(event.type) ? (typeof verify === 'function' ? verify(event) : null) : event;
  if (real) {
    const fn = FOLD[real.type];
    const data = real.data !== null && typeof real.data === 'object' ? real.data : {};
    if (fn) fn(control, real, data);
    if (real.head) control.head = real.head;
    if (real.forge) control.forge = real.forge;
  }
  control.ledger.seq = event.seq;
  return control;
}

/** The fold: events -> control record. verify: see apply. */
function fold(events, size, damage, verify) {
  const control = empty();
  for (const event of events) apply(control, event, verify);
  control.ledger.size = size || 0;
  control.damaged = damage || null;
  return control;
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
}

function readCache(featureDir) {
  try {
    return readJson(path.join(featureDir, 'control.json'));
  } catch (err) {
    return null;
  }
}

function sealSize(featureDir) {
  return protectedStore.size(path.dirname(featureDir), path.basename(featureDir));
}

/** True when a cached record fits the ledger size and, when featureDir is given, the size of the seal file. */
function isCurrent(cache, size, featureDir) {
  const fits = Boolean(cache) && cache.v === 1 && Boolean(cache.ledger) && cache.ledger.size === size && typeof cache.state === 'string';
  return fits && (featureDir === undefined || cache.sealed === sealSize(featureDir));
}

/** Fold the ledger of a feature folder with the seals of the protected store. */
function refold(featureDir) {
  const sealed = sealSize(featureDir);
  const result = ledger.read(path.join(featureDir, ledger.FILE));
  const control = fold(result.events, result.size, result.damage, protectedStore.verifier(featureDir, result.marks));
  if (control.state === null && !control.damaged) control.damaged = { line: 0, why: 'the ledger has no feature.armed event' };
  control.sealed = sealed;
  return control;
}

/**
 * Control record plus how it was made: { control, refolded }. Always a fresh fold of the ledger and the seals.
 * <remarks>control.json is not protected: a model can write it with forged approvals. It is never read as the truth. refolded is true when it was out of date.</remarks>
 */
function loadInfo(featureDir) {
  const file = path.join(featureDir, ledger.FILE);
  const size = fileSize(file);
  if (size === null) {
    return { control: fold([], 0, { line: 0, why: 'the ledger is missing' }), refolded: false };
  }
  const cache = readCache(featureDir);
  const control = refold(featureDir);
  return { control, refolded: cache !== null && !isCurrent(cache, control.ledger.size, featureDir) };
}

/** The control record of a feature folder: a fresh fold. options are kept for old callers. */
function load(featureDir) {
  return loadInfo(featureDir).control;
}

module.exports = { empty, apply, fold, load, loadInfo, isCurrent, FOLDED: Object.keys(FOLD) };
