'use strict';
const fs = require('node:fs');
const path = require('node:path');
const gitdir = require('./gitdir');
const jsonfile = require('./jsonfile');
const paths = require('./paths');
const eventList = require('./events');
const registry = require('./registry');
const ledger = require('./ledger');
const control = require('./control');
const state = require('./state');
const live = require('./live');
const alive = require('./alive');
const config = require('./config');
const cache = require('./cache');
const protectedStore = require('./protected');
const protectedFeature = require('./protected-feature');
const pins = require('./pins');
const { createCtx } = require('./ctx');

const MAX_EVENT_CHARS = 4000;
const KEPT_FILES = new Set(['ledger.jsonl', 'control.json', 'lock', 'pr.md']);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function isTyped(ctx) {
  return ctx.origin === 'typed' || ctx.origin === 'test';
}

function byOf(ctx) {
  if (isTyped(ctx)) return 'typed';
  return ctx.origin === 'hook' ? 'hook' : 'cli';
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return ctx.feature;
}

function makeEvent(ctx, type, data) {
  if (!eventList.isValidType(type)) throw fail('EEVENT', `bad event type "${type}"`);
  if (eventList.isTypedOnly(type) && !isTyped(ctx)) throw fail('ETYPED', `"${type}" can be written only by a command the user types`);
  const event = {
    t: ctx.now().toISOString(),
    type,
    by: byOf(ctx),
    cmd: ctx.command || null,
    session: ctx.sessionId || null,
    head: ctx.repo ? live.head(ctx.repo) : null,
    forge: ctx.version,
    data: data === undefined || data === null ? {} : data,
  };
  if (typeof event.data !== 'object' || Array.isArray(event.data)) throw fail('EEVENT', 'event data must be an object');
  if (JSON.stringify(event).length + 24 > MAX_EVENT_CHARS) throw fail('EEVENT', `the event "${type}" is over ${MAX_EVENT_CHARS} characters`);
  return event;
}

function copyState(controlRoot, feature, record) {
  if (!record.state) return;
  const current = registry.read(controlRoot);
  const main = registry.mainBranchOf(current, feature);
  if (!main || registry.row(current, main).state === record.state) return;
  registry.write(controlRoot, (reg) => {
    const branch = registry.mainBranchOf(reg, feature);
    if (!branch || registry.row(reg, branch).state === record.state) return false;
    registry.row(reg, branch).state = record.state;
    return true;
  });
}

function refresh(ctx, feature, featurePaths) {
  const record = control.load(featurePaths.dir);
  jsonfile.writeJsonAtomic(featurePaths.control, record);
  copyState(ctx.controlRoot, feature, record);
  return record;
}

/** Seal the typed-only events of an append in the protected store. Under the sandbox a Bash call cannot: the line then stays unsealed and counts for nothing. */
function sealWritten(ctx, feature, written) {
  const records = written.written
    .filter((event) => written.prefixes[event.seq] !== undefined)
    .map((event) => ({ seq: event.seq, type: event.type, prefix: written.prefixes[event.seq], event }));
  protectedStore.seal(ctx.controlRoot, feature, records);
  return records.length > 0;
}

function notePin(ctx, feature, record, rearm) {
  const was = ctx.lookup && ctx.lookup.moved ? ctx.lookup.moved.pinned : null;
  pins.tryNote(ctx.personal, { repo: ctx.repo, feature, record, rearm, was });
}

function noteFeature(controlRoot, feature, record, rearm) {
  if (!record || record.kind === 'quick' || record.kind === 'program') return;
  const info = { feature, branch: record.branch, state: record.state, home: record.home, identity: protectedFeature.identityOf(controlRoot, feature, record) };
  if (rearm) protectedFeature.tryRearm(controlRoot, info);
  else protectedFeature.tryNote(controlRoot, info);
}

function appendTo(ctx, feature, events, options) {
  const featurePaths = paths.featurePaths(ctx.controlRoot, feature);
  const waitMs = options && typeof options.waitMs === 'number' ? options.waitMs : ctx.origin === 'hook' ? 2000 : 5000;
  const result = ledger.appendRaw(featurePaths.dir, events, {
    fsync: events.some((event) => eventList.needsFsync(event.type)),
    timeoutMs: waitMs,
    then: (written) => {
      const sealed = sealWritten(ctx, feature, written);
      const record = refresh(ctx, feature, featurePaths);
      if (sealed) {
        noteFeature(ctx.controlRoot, feature, record);
        notePin(ctx, feature, record);
      }
      return record;
    },
  });
  if (ctx.feature && ctx.feature.name === feature) {
    ctx.feature.control = result.value;
    ctx.feature.refolded = false;
    ctx.forget();
  }
  return { seq: result.seq, control: result.value };
}

/** Append one event, refold, rewrite control.json and copy a changed state to the registry: { seq, control }. */
function append(ctx, type, data, options) {
  const feature = needFeature(ctx);
  if (ctx.lookup && ctx.lookup.moved) throw fail('EMOVED', `${pins.why(ctx.lookup.moved)}. Nothing is written`);
  return appendTo(ctx, feature.name, [makeEvent(ctx, type, data)], options);
}

function canReplace(ctx, type, record, feature, featurePaths) {
  if (type === 'feature.adopted' && !record && ctx.lookup && ctx.lookup.moved) return true;
  if (type !== 'feature.adopted' || !record || record.feature !== feature || record.kind === 'child') return false;
  return Boolean(ctx.lookup && ctx.lookup.moved) || Boolean(control.loadInfo(featurePaths.dir).control.damaged);
}

function ledgerHasData(featurePaths) {
  try {
    return fs.statSync(featurePaths.ledger).size > 0;
  } catch (err) {
    return false;
  }
}

function setAside(featurePaths, now) {
  if (ledgerHasData(featurePaths)) fs.renameSync(featurePaths.ledger, path.join(featurePaths.dir, `ledger.damaged-${now.getTime()}.jsonl`));
  fs.rmSync(featurePaths.ledger, { force: true });
  fs.rmSync(featurePaths.control, { force: true });
}

function create(ctx, type, data) {
  if (!ctx.repo) throw fail('EREPO', 'not inside a git repository');
  const d = Object.assign({}, data);
  if (!paths.validFeatureName(d.feature)) throw fail('ENAME', `"${d.feature}" is not a legal feature name`);
  d.branch = d.branch || ctx.branch;
  if (typeof d.branch !== 'string' || d.branch === '') throw fail('EREPO', 'this checkout has no branch');
  d.kind = d.kind || 'feature';
  d.home = d.home || fs.realpathSync(ctx.repo.top);
  if (typeof d.docsPath === 'string') d.docsPath = paths.findDir(ctx.repo.top, d.docsPath).rel || d.docsPath;
  const events = [makeEvent(ctx, type, d)];
  if (ctx.sessionId) events.push(makeEvent(ctx, 'session.bound', { session: ctx.sessionId }));
  const featurePaths = paths.featurePaths(ctx.controlRoot, d.feature);
  const before = registry.row(registry.read(ctx.controlRoot), d.branch);
  const replace = canReplace(ctx, type, before, d.feature, featurePaths);
  if (!replace && ledgerHasData(featurePaths)) throw fail('EEXISTS', `the feature "${d.feature}" already has a ledger`);
  registry.write(ctx.controlRoot, (reg) => {
    const taken = registry.row(reg, d.branch);
    const main = registry.mainBranchOf(reg, d.feature);
    const sameRecord = replace && taken && taken.feature === d.feature && main === d.branch;
    const overQuick = Boolean(taken) && taken.kind === 'quick' && d.kind !== 'quick' && taken.feature !== d.feature;
    if (taken && !sameRecord && !overQuick) throw fail('EEXISTS', `the branch "${d.branch}" already has the feature "${taken.feature}"`);
    if (main && !sameRecord) throw fail('EEXISTS', `the feature "${d.feature}" already exists on branch "${main}"`);
    registry.setRow(reg, d.branch, { feature: d.feature, kind: d.kind, state: d.kind === 'quick' ? 'quick' : 'armed', home: d.home, since: events[0].t });
  });
  try {
    if (replace) setAside(featurePaths, ctx.now());
    const result = appendTo(ctx, d.feature, events);
    noteFeature(ctx.controlRoot, d.feature, result.control, type === 'feature.adopted');
    notePin(ctx, d.feature, result.control, type === 'feature.adopted');
    ctx.reload();
    return { seq: result.seq, feature: d.feature };
  } catch (err) {
    if (!replace) {
      registry.write(ctx.controlRoot, (reg) => {
        if (before && before.kind === 'quick') registry.setRow(reg, d.branch, before);
        else delete reg.branches[d.branch];
      });
    }
    throw err;
  }
}

/**
 * Create the feature folder, append feature.armed and session.bound, write the registry record: { seq, feature }.
 * <remarks>A record of kind quick on the branch does not block a feature or a program: its registry row is replaced, its folder and ledger stay.</remarks>
 */
function arm(ctx, data) {
  return create(ctx, 'feature.armed', data);
}

/** Like arm with feature.adopted (typed only). It may replace a damaged record of the same feature on the same branch. */
function adopt(ctx, data) {
  return create(ctx, 'feature.adopted', data);
}

/** Ledger events with each typed-only event replaced by its sealed copy; an unsealed one is left out. */
function trustedEvents(featureDir, ledgerFile) {
  const read = ledger.read(ledgerFile);
  const verify = protectedStore.verifier(featureDir, read.marks);
  return read.events.map((event) => (eventList.isTypedOnly(event.type) ? verify(event) : event)).filter(Boolean);
}

/**
 * Events of the feature, oldest first. filter: { type, since, where, last }.
 * <remarks>Gate approvals, pauses and the other typed-only events come from the protected store only.</remarks>
 */
function events(ctx, filter) {
  const feature = needFeature(ctx);
  const f = filter || {};
  const types = f.type === undefined ? null : [].concat(f.type);
  let list = trustedEvents(feature.dir, feature.paths.ledger);
  if (types) list = list.filter((event) => types.includes(event.type));
  if (typeof f.since === 'number') list = list.filter((event) => event.seq > f.since);
  if (typeof f.where === 'function') list = list.filter((event) => f.where(event));
  return typeof f.last === 'number' ? list.slice(-f.last) : list;
}

/** The last event of a type (or of any type when type is null), or null. */
function lastEvent(ctx, type, where) {
  const filter = { where };
  if (type) filter.type = type;
  const list = events(ctx, filter);
  return list.length > 0 ? list[list.length - 1] : null;
}

/** The control record, loaded fresh. */
function loadControl(ctx) {
  return control.load(needFeature(ctx).dir, { fresh: true });
}

function inCodePhase(computed) {
  return computed.phase === 'build' || computed.phase === 'finish' || computed.phase === 'done';
}

/** The computed state with live hashes and, in build, finish and done, the live code tree. */
function computed(ctx) {
  const feature = needFeature(ctx);
  const hashes = ctx.live.hashes();
  const first = state.compute(feature.control, { hashes, tree: null });
  if (!inCodePhase(first)) return first;
  return state.compute(feature.control, { hashes, tree: ctx.live.tree() });
}

/** The code lock of this checkout: { code, why, gate, doc }. Starts no git process. */
function lockState(ctx) {
  if (ctx.lookup && ctx.lookup.ambiguous) return { code: 'locked', why: 'ambiguous', gate: null, doc: null };
  if (ctx.lookup && ctx.lookup.error) return { code: 'locked', why: 'damaged', gate: null, doc: null };
  if (ctx.lookup && ctx.lookup.missing) return { code: 'locked', why: 'missing', gate: null, doc: null };
  if (!ctx.feature) return state.lock(null, {});
  return state.lock(ctx.feature.control, ctx.live.hashes());
}

/** Evidence of a scope against the live code tree: 'none', 'red', 'fresh' or 'stale'. */
function evidenceState(ctx, scope) {
  const evidence = needFeature(ctx).control.evidence;
  let record = null;
  if (scope && scope.final) record = evidence.final;
  else if (scope && scope.task !== undefined) record = evidence.task[scope.task] || null;
  else if (scope && scope.milestone !== undefined) record = evidence.milestone[String(scope.milestone)] || null;
  if (!record) return 'none';
  if (record.verdict !== 'green') return 'red';
  const tree = ctx.live.tree();
  return tree !== null && record.tree === tree ? 'fresh' : 'stale';
}

/**
 * The hook fast path: is the checkout of a path armed, and its lock. Throws on any internal error.
 * <remarks>It records the branch of an armed feature in the protected store. A feature whose folder is gone stays locked: lock.why 'missing', control null.
 * A control folder that is not the pinned one is locked: lock.why 'moved' ('replaced' when it holds no record), control null.
 * A ledger that differs from the protected identity of the feature, or a protected armed feature that the ledger no longer arms here, is locked: lock.why 'damaged'.</remarks>
 */
function gateView(startPath) {
  const repo = gitdir.findRepo(startPath);
  if (!repo) return { armed: false };
  const found = registry.lookup(repo);
  if (!found.armed) return { armed: false };
  const controlRoot = gitdir.controlRoot(repo);
  const view = {
    armed: true, ambiguous: found.ambiguous, feature: found.feature, via: found.via, branch: found.branch, top: repo.top, controlRoot,
    featureDir: null, docsRel: null, domainRel: null, control: null,
    lock: { code: 'locked', why: 'ambiguous', gate: null, doc: null }, frozen: {},
  };
  if (found.ambiguous) return view;
  view.featureDir = path.join(controlRoot, found.feature);
  if (found.moved) {
    view.lock = { code: 'locked', why: found.moved.empty ? 'replaced' : 'moved', gate: null, doc: null };
    return view;
  }
  if (found.missing) {
    view.lock = { code: 'locked', why: 'missing', gate: null, doc: null };
    return view;
  }
  if (found.forged) {
    view.lock = { code: 'locked', why: 'damaged', gate: null, doc: null };
    return view;
  }
  view.control = control.load(view.featureDir, { fresh: true });
  if (protectedFeature.disagrees(controlRoot, found.feature, view.control)) {
    view.lock = { code: 'locked', why: 'damaged', gate: null, doc: null };
    return view;
  }
  if (view.control.state === 'armed') noteFeature(controlRoot, found.feature, view.control);
  view.docsRel = view.control.docsPath || null;
  view.domainRel = view.control.domainPath || null;
  view.lock = state.lock(view.control, live.hashesFor(repo.top, view.control));
  view.frozen = state.frozen(view.control);
  return view;
}

const MOVES = {
  paused: { from: 'armed', type: 'feature.paused' },
  armed: { from: 'paused', type: 'feature.resumed' },
  reopened: { from: 'done', type: 'feature.reopened' },
};

/** Move the feature state: 'paused' (typed only), 'armed' (resume) or 'reopened': { seq }. */
function setState(ctx, to, data) {
  const feature = needFeature(ctx);
  const move = MOVES[to];
  if (!move) throw fail('ESTATE', `"${to}" is not a state a feature can be moved to`);
  if (move.type === 'feature.paused' && !isTyped(ctx)) throw fail('ETYPED', 'only a command the user types can pause');
  const current = control.load(feature.dir, { fresh: true });
  if (current.damaged || current.state !== move.from) throw fail('ESTATE', `the feature is "${current.state}", not "${move.from}"`);
  return { seq: append(ctx, move.type, data || {}).seq };
}

function sameDir(a, b) {
  return typeof a === 'string' && typeof b === 'string' && paths.same(a, b);
}

/** Armed features whose home is this checkout: [{ feature, branch, refGone, sameHead }]. */
function homeFeatures(ctx) {
  if (!ctx.repo) return [];
  const reg = registry.read(ctx.controlRoot);
  const head = live.head(ctx.repo);
  return Object.keys(reg.branches)
    .filter((branch) => {
      const record = reg.branches[branch];
      return record.state === 'armed' && (record.kind || 'feature') === 'feature' && sameDir(record.home, ctx.repo.top);
    })
    .map((branch) => {
      const sha = live.refSha(ctx.repo, 'refs/heads/' + branch);
      return { feature: reg.branches[branch].feature, branch, refGone: sha === null, sameHead: sha !== null && sha === head };
    });
}

function movedFeature(ctx) {
  const all = homeFeatures(ctx);
  const gone = all.filter((item) => item.refGone);
  if (gone.length === 1) return gone[0];
  const same = all.filter((item) => item.sameHead);
  return gone.length === 0 && same.length === 1 ? same[0] : null;
}

function moveRecord(controlRoot, from, to) {
  registry.write(controlRoot, (reg) => {
    if (registry.row(reg, to)) throw fail('EEXISTS', `the branch "${to}" already has the feature "${registry.row(reg, to).feature}"`);
    if (!registry.row(reg, from)) throw fail('ENOFEATURE', `the branch "${from}" has no record`);
    registry.setRow(reg, to, registry.row(reg, from));
    delete reg.branches[from];
    for (const name of Object.keys(reg.branches)) {
      if (reg.branches[name].kind === 'child' && reg.branches[name].parent === from) reg.branches[name].parent = to;
    }
  });
}

/**
 * Move the record of the feature to another branch: { seq }. Without a feature on this branch it takes the one whose home is this checkout.
 * A feature found through its protected row (via 'protected') moves from the branch of its registry record.
 * <remarks>The protected branch moves only outside the sandbox. Under the sandbox the PreSkillShellCommand hook of /forge:start moved it first;
 * a move it did not record leaves the protected branch, so both branches stay locked (why 'damaged').</remarks>
 */
function rebranch(ctx, to) {
  if (typeof to !== 'string' || to === '') throw fail('EREPO', 'the target branch is missing');
  if (ctx.lookup && ctx.lookup.moved) throw fail('EMOVED', pins.why(ctx.lookup.moved));
  let target = null;
  if (ctx.feature) {
    const from = ctx.lookup.via === 'protected' ? registry.mainBranchOf(registry.read(ctx.controlRoot), ctx.feature.name) : ctx.lookup.recordBranch;
    if (!from) throw fail('ENOFEATURE', `the feature ${ctx.feature.name} has no branch record to move`);
    target = { feature: ctx.feature.name, branch: from };
  }
  if (!target) target = movedFeature(ctx);
  if (!target) throw fail('ENOFEATURE', 'no single forge feature belongs to this checkout');
  if (target.branch === to) return { seq: control.load(path.join(ctx.controlRoot, target.feature)).ledger.seq };
  const event = makeEvent(ctx, 'feature.rebranched', { from: target.branch, to });
  moveRecord(ctx.controlRoot, target.branch, to);
  try {
    const result = appendTo(ctx, target.feature, [event]);
    protectedFeature.tryMove(ctx.controlRoot, target.feature, target.branch, to);
    ctx.reload();
    return { seq: result.seq };
  } catch (err) {
    moveRecord(ctx.controlRoot, to, target.branch);
    throw err;
  }
}

/** Registry record of kind child for a task or agent branch of this feature. */
function addChild(ctx, branch) {
  const feature = needFeature(ctx);
  registry.write(ctx.controlRoot, (reg) => {
    const taken = registry.row(reg, branch);
    if (taken && !(taken.kind === 'child' && taken.feature === feature.name)) {
      throw fail('EEXISTS', `the branch "${branch}" already has the feature "${taken.feature}"`);
    }
    registry.setRow(reg, branch, { feature: feature.name, kind: 'child', state: 'armed', parent: ctx.lookup.recordBranch, since: ctx.now().toISOString() });
  });
  return true;
}

/** Remove the child record of a branch of this feature. */
function removeChild(ctx, branch) {
  const feature = needFeature(ctx);
  registry.write(ctx.controlRoot, (reg) => {
    const record = registry.row(reg, branch);
    if (!record || record.kind !== 'child' || record.feature !== feature.name) return false;
    delete reg.branches[branch];
    return true;
  });
  return true;
}

/** True when the session was bound to the feature with /forge:start. */
function isBound(record, sessionId) {
  return Boolean(sessionId) && Boolean(record) && Array.isArray(record.sessions) && record.sessions.includes(sessionId);
}

/** Bind this session to the feature (one event per session): { seq }. */
function bindSession(ctx) {
  const feature = needFeature(ctx);
  if (!ctx.sessionId || isBound(feature.control, ctx.sessionId)) return { seq: feature.control.ledger.seq };
  return { seq: append(ctx, 'session.bound', { session: ctx.sessionId }).seq };
}

/** All registry records of a repo: [{ branch, feature, kind, state, home }]. */
function listFeatures(repo) {
  if (!repo) return [];
  const reg = registry.read(gitdir.controlRoot(repo));
  return Object.keys(reg.branches).map((branch) => {
    const record = reg.branches[branch];
    return { branch, feature: record.feature, kind: record.kind || 'feature', state: record.state || null, home: record.home || null };
  });
}

/** After finish: remove the data of other areas from the feature folder; keepLedger: false also removes the ledger and the registry records. */
function removeFeature(ctx, options) {
  const feature = needFeature(ctx);
  const keepLedger = !options || options.keepLedger !== false;
  const current = control.load(feature.dir);
  if (current.state !== 'done') throw fail('ESTATE', `the feature is "${current.state}", not "done"`);
  const removed = [];
  let names = [];
  try {
    names = fs.readdirSync(feature.dir);
  } catch (err) {
    names = [];
  }
  for (const name of names) {
    if (keepLedger && KEPT_FILES.has(name)) continue;
    const target = path.join(feature.dir, name);
    fs.rmSync(target, { recursive: true, force: true, maxRetries: 3 });
    removed.push(target);
  }
  if (!keepLedger) {
    fs.rmSync(feature.dir, { recursive: true, force: true, maxRetries: 3 });
    removed.push(feature.dir);
    registry.write(ctx.controlRoot, (reg) => {
      for (const branch of Object.keys(reg.branches)) {
        if (reg.branches[branch].feature === feature.name) delete reg.branches[branch];
      }
    });
    ctx.reload();
  }
  return { removed };
}

module.exports = {
  arm, adopt, append, events, lastEvent, control: loadControl, computed, lockState, evidenceState, gateView, setState,
  rebranch, addChild, removeChild, bindSession, isBound, listFeatures, removeFeature, homeFeatures, createCtx, trustedEvents,
  readJson: jsonfile.readJson, writeJsonAtomic: jsonfile.writeJsonAtomic, appendLine: jsonfile.appendLine,
  lookup: registry.lookup, effectiveBranch: registry.effectiveBranch,
  gatesFor: state.gatesFor, own: state.own, lock: state.lock, compute: state.compute, frozen: state.frozen, LIMITS: state.LIMITS,
  hashKey: live.hashKey, hashesFor: live.hashesFor,
  paths, registry, ledger, controlLib: control, state, live, alive, config, cache, eventList, jsonfile, protectedStore, pins,
};
