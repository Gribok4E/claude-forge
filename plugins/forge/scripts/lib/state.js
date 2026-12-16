'use strict';

const LIMITS = { gateRejections: 3, taskFails: 3, reworkRounds: 3 };
const PHASE_OF = { spec: 'spec', 'ui-kit': 'ui', 'ui-flows': 'ui', design: 'design', plan: 'plan', product: 'product' };
const RULES_HASH_SINCE = '1.2.0';
const FREE_STATES = new Set(['paused', 'done', 'quick']);

/** The document gates of a record, in order. */
function gatesFor(record) {
  const { kind, tier, ui } = record || {};
  if (kind === 'program') return ['product'];
  if (kind === 'quick') return [];
  if (tier === 'S') return ['spec'];
  return ui === true ? ['spec', 'ui-kit', 'ui-flows', 'design', 'plan'] : ['spec', 'design', 'plan'];
}

function sameHashes(recorded, current) {
  const keys = Object.keys(recorded || {});
  if (keys.length === 0) return false;
  return keys.every((key) => typeof recorded[key] === 'string' && Boolean(current) && current[key] === recorded[key]);
}

function firstDiff(recorded, current) {
  const key = Object.keys(recorded || {}).find((k) => !current || current[k] !== recorded[k]);
  return key === undefined ? null : key;
}

function olderThan(version, limit) {
  const parts = (text) => String(text).split('.').map((part) => parseInt(part, 10) || 0);
  const [a, b] = [parts(version || '0'), parts(limit)];
  const at = b.findIndex((n, i) => (a[i] || 0) !== n);
  return at !== -1 && (a[at] || 0) < b[at];
}

/** True when only the hash of domain rules differs and the gate was approved before 1.2.0, which hashes a rule in another way. */
function isUpgrade(gate, current) {
  const recorded = gate.approved.hashes;
  const keys = Object.keys(recorded).filter((key) => !current || current[key] !== recorded[key]);
  return olderThan(gate.approved.forge, RULES_HASH_SINCE) && keys.length > 0 && keys.every((key) => key.includes('#rules:') && Boolean(current) && typeof current[key] === 'string');
}

function hasNewKey(proposed, approved) {
  const known = approved.hashes || {};
  return Object.keys(proposed.hashes || {}).some((key) => !Object.prototype.hasOwnProperty.call(known, key));
}

/**
 * Own state of one document gate: approved, proposed, stale, redo or none.
 * <remarks>A newer proposal that holds a key the approval does not hold wins over the approval: a new document is not approved yet.</remarks>
 */
function own(gate, current) {
  const approved = gate && gate.approved ? gate.approved : null;
  const proposed = gate && gate.proposed && (!approved || gate.proposed.seq > approved.seq) ? gate.proposed : null;
  const same = Boolean(approved) && sameHashes(approved.hashes, current);
  const wider = Boolean(approved) && Boolean(proposed) && hasNewKey(proposed, approved);
  if (same && !wider) return 'approved';
  if (proposed && sameHashes(proposed.hashes, current)) return 'proposed';
  if (approved && !same) return 'stale';
  if (proposed) return 'redo';
  return 'none';
}

/** The new IDs that have no coverage row in the approved plan, from the open change or written by hand. Only gate plan holds them: see the folds of change.assessed and gate.approved. */
function uncoveredIds(control, gate) {
  if (gate !== 'plan' || !control) return [];
  return Object.keys(Object.assign({}, control.added, control.change && control.change.uncovered));
}

/** Own state of a document gate of a record: own(), or uncovered for an approved plan that does not hold every new ID. */
function ownOf(control, gate, current) {
  const value = own(control.gates[gate], current);
  return value === 'approved' && uncoveredIds(control, gate).length > 0 ? 'uncovered' : value;
}

function isNewer(control) {
  return (typeof control.v === 'number' && control.v > 1) || Boolean(control.damaged && control.damaged.code === 'newer');
}

/** The code lock: { code, why, gate, doc }, plus upgrade: true when the approval is older than the hash form of the domain rules. Uses only the control record and the live document hashes. */
function lock(control, hashes) {
  const result = (code, why, gate, doc) => ({ code, why, gate: gate || null, doc: doc || null });
  if (!control || (!control.state && !control.damaged)) return result('free', 'no-feature');
  if (FREE_STATES.has(control.state)) return result('free', control.state);
  if (isNewer(control)) return result('locked', 'newer');
  if (control.damaged || control.state !== 'armed') return result('locked', 'damaged');
  if (control.kind === 'program') return result('free', 'program');
  for (const name of gatesFor(control)) {
    const gate = control.gates[name];
    const current = hashes && hashes[name];
    const state = ownOf(control, name, current);
    if (state !== 'approved') {
      const locked = result('locked', state, name, state === 'stale' ? firstDiff(gate.approved.hashes, current) : null);
      return state === 'stale' && isUpgrade(gate, current) ? Object.assign(locked, { upgrade: true }) : locked;
    }
  }
  return result('open', 'approved');
}

function freshness(record, tree) {
  if (!record) return 'none';
  if (record.verdict !== 'green') return 'red';
  if (tree === undefined || tree === null) return 'unknown';
  return record.tree === tree ? 'fresh' : 'stale';
}

function limitsOf(control) {
  const lines = [];
  for (const name of Object.keys(control.gates || {})) {
    const n = control.gates[name].proposals || 0;
    if (n - 1 >= LIMITS.gateRejections) {
      lines.push(`gate ${name}: proposed ${n} times without approval. Stop patching. Ask the user what is wrong at the root.`);
    }
  }
  for (const id of Object.keys(control.tasks || {})) {
    const task = control.tasks[id];
    if (task.fails >= LIMITS.taskFails && task.state !== 'green' && task.state !== 'done') lines.push(`task ${id}: 3 failed green runs. Stop and ask the user.`);
  }
  for (const m of Object.keys(control.rework || {})) {
    if (control.rework[m] >= LIMITS.reworkRounds) lines.push(`milestone ${m}: 3 rework rounds. Ask the user.`);
  }
  return lines;
}

function documentWalk(control, hashes, out) {
  const names = gatesFor(control);
  let first = null;
  for (const name of names) {
    const state = ownOf(control, name, hashes[name]);
    out.gates.push({ gate: name, own: state, effective: state === 'approved' && !first });
    if (state === 'stale') out.stale.push(name);
    if (state === 'approved' && first) out.blocked.push(name);
    if (state !== 'approved' && !first) first = { name, own: state, isFirst: name === names[0] };
  }
  return first;
}

function milestoneWalk(control, out) {
  const count = control.tier === 'S' ? 0 : control.milestones || 0;
  let current = null;
  for (let k = 1; k <= count; k += 1) {
    const gate = control.gates['m' + k];
    const approved = Boolean(gate && gate.approved);
    const state = approved ? 'approved' : gate && gate.proposed ? 'proposed' : 'none';
    out.gates.push({ gate: 'm' + k, own: state, effective: approved && current === null });
    if (!approved && current === null) current = k;
  }
  const finish = control.gates.finish;
  const state = finish && finish.approved ? 'approved' : finish && finish.proposed ? 'proposed' : 'none';
  out.gates.push({ gate: 'finish', own: state, effective: state === 'approved' && current === null });
  return current;
}

/** The way back for new IDs without a coverage row in the approved plan.md. With no open change there is no impact run. */
function rowText(ids, byHand) {
  return `write the coverage row and the task of ${ids.slice(0, 8).join(', ')}${ids.length > 8 ? ` (+${ids.length - 8} more)` : ''} in plan.md, commit it, ${byHand ? '' : 'run forgectl change impact, '}then forgectl propose plan`;
}

function documentPhase(control, first, out) {
  const gate = control.gates[first.name];
  const changeId = control.change && control.change.id;
  const untouched = !gate || (!gate.approved && !gate.proposed && gate.proposals === 0);
  out.phase = first.isFirst && first.own === 'none' && untouched && !control.playback ? 'discover' : PHASE_OF[first.name];
  if (first.own === 'proposed') {
    out.awaited = first.name;
    out.next = { who: 'user', cmd: approveLine(gate, first.name) };
  } else if (first.own === 'stale') {
    out.reopened = first.name;
    out.next = changeId
      ? { who: 'claude', cmd: `forgectl change impact, then forgectl propose ${first.name} (change ${control.change.id} is open)` }
      : out.lock.upgrade || uncoveredIds(control, first.name).length > 0
        ? { who: 'claude', cmd: `forgectl propose ${first.name}, then the user types the line that it prints` }
        : { who: 'user', cmd: '/forge:change <what changed>, or undo the edit' };
  } else if (first.own === 'uncovered') {
    out.reopened = first.name;
    out.next = { who: 'claude', cmd: rowText(uncoveredIds(control, first.name), !changeId) + (changeId ? ` (change ${changeId} is open)` : '') };
  } else if (first.own === 'redo') {
    out.next = { who: 'claude', cmd: 'forgectl propose ' + first.name };
  } else {
    const start = out.phase === 'discover' ? 'finish discover, write' : 'write';
    out.next = { who: 'claude', cmd: `${start} the documents of gate ${first.name}, then forgectl propose ${first.name}` };
  }
}

function buildPhase(control, tree, out) {
  const current = milestoneWalk(control, out);
  const finish = control.gates.finish;
  const scope = current !== null
    ? { gate: 'm' + current, record: control.evidence.milestone[String(current)] || null, verify: 'forgectl verify --milestone' }
    : { gate: 'finish', record: control.evidence.final, verify: 'forgectl verify --final' };
  const smallBuild = control.tier === 'S' && !control.evidence.final && !(finish && finish.proposed);
  out.phase = current !== null || smallBuild ? 'build' : 'finish';
  out.milestone = current;
  out.evidence = freshness(scope.record, tree);
  const proposed = control.gates[scope.gate] && control.gates[scope.gate].proposed;
  if (out.evidence === 'fresh' && proposed && proposed.tree === tree) {
    out.awaited = scope.gate;
    out.next = { who: 'user', cmd: approveLine(control.gates[scope.gate], scope.gate) };
  } else if (out.evidence === 'fresh') {
    const cmd = scope.gate === 'finish' ? 'forgectl done; when it prints READY: forgectl propose finish' : 'forgectl propose ' + scope.gate;
    out.next = { who: 'claude', cmd };
  } else if (out.evidence === 'stale' || out.evidence === 'red') {
    out.next = { who: 'claude', cmd: scope.verify };
  } else {
    const work = out.phase === 'finish' ? 'do the steps of the guide finish' : 'finish the open tasks';
    out.next = { who: 'claude', cmd: `${work}, then ${scope.verify}` };
  }
}

/** Pure: (control record, live facts) -> computed state. live = { hashes: { gate: { key: hash } }, tree }. */
function compute(control, live) {
  const hashes = (live && live.hashes) || {};
  const tree = live && live.tree !== undefined ? live.tree : null;
  const out = {
    state: 'none', armed: false, phase: 'none', milestone: null, milestones: null, awaited: null, reopened: null,
    lock: lock(control, hashes), gates: [], stale: [], blocked: [], evidence: null, limits: [],
    next: { who: 'user', cmd: '/forge:start <idea>' },
  };
  if (!control || (!control.state && !control.damaged)) return out;
  out.state = control.state || 'none';
  out.armed = control.state === 'armed';
  out.milestones = control.milestones === undefined ? null : control.milestones;
  out.limits = limitsOf(control);
  if (isNewer(control)) {
    out.phase = 'damaged';
    out.next = { who: 'user', cmd: 'claude plugin update forge@forge' };
    return out;
  }
  if (control.damaged || !control.state) {
    out.phase = 'damaged';
    out.next = { who: 'claude', cmd: `forgectl propose adopt ${control.feature || '<feature>'}, then the user types /forge:approve adopt` };
    return out;
  }
  if (control.state === 'quick' || control.kind === 'quick') {
    out.phase = 'quick';
    out.next = { who: 'claude', cmd: 'make the change, then forgectl quick check' };
    return out;
  }
  const first = documentWalk(control, hashes, out);
  if (control.state === 'done') {
    milestoneWalk(control, out);
    out.phase = 'done';
    out.evidence = freshness(control.evidence.final, tree);
    const finish = control.gates.finish && control.gates.finish.approved;
    const moved = Boolean(finish && finish.tree) && tree !== null && finish.tree !== tree;
    if (out.evidence === 'stale' || moved) out.next = { who: 'user', cmd: '/forge:fix' };
    else if (out.evidence === 'none' && !control.pr && control.extra && control.extra.adopted === true) out.next = { who: 'claude', cmd: 'no final evidence on this machine: forgectl verify --final' };
    else if (!control.pr && control.counters && control.counters.reopens > 0) {
      out.next = { who: 'claude', cmd: 'commit verify.md, then forgectl pr --update and forgectl pr --body' };
    } else if (!control.pr) out.next = { who: 'claude', cmd: 'commit verify.md, then forgectl pr and forgectl pr --body' };
    else out.next = { who: 'user', cmd: 'push and open the pull request' };
    return out;
  }
  if (first) documentPhase(control, first, out);
  else if (control.kind === 'program') {
    out.phase = 'program';
    out.next = { who: 'user', cmd: '/forge:start <feature idea> on a new branch' };
  } else buildPhase(control, tree, out);
  if (first && control.kind !== 'program') milestoneWalk(control, out);
  if (control.state === 'paused') {
    out.awaited = null;
    out.next = { who: 'user', cmd: '/forge:start' };
  }
  return out;
}

/** Frozen test files of all tasks: { relPath: hash }. */
function frozen(control) {
  const out = {};
  for (const task of Object.values((control && control.tasks) || {})) Object.assign(out, task.tests || {});
  return out;
}

/**
 * Short id of a proposal: 6 hex characters of the hash of its document hashes and its arguments.
 * <remarks>The user types it with the approval. A changed document or argument gives another id, so an approval cannot pass to a proposal the user did not see.</remarks>
 */
function proposalId(hashes, args) {
  const keys = Object.keys(hashes || {}).sort();
  const text = JSON.stringify([keys.map((key) => [key, String(hashes[key])]), (Array.isArray(args) ? args : []).map(String)]);
  return require('node:crypto').createHash('sha256').update(text).digest('hex').slice(0, 6);
}

/** The line the user types to approve the open proposal of a gate record: /forge:approve <gate> <id>. */
function approveLine(gate, name) {
  return `/forge:approve ${name} ${proposalId(gate.proposed.hashes, [])}`;
}

module.exports = { gatesFor, own, ownOf, uncoveredIds, rowText, isUpgrade, proposalId, approveLine, lock, compute, frozen, LIMITS };
