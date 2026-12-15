'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const control = require('../scripts/lib/control');
const ledger = require('../scripts/lib/ledger');
const state = require('../scripts/lib/state');

const FIX = path.join(__dirname, 'fixtures', '01');
const SPEC = { 'docs/inv-export/spec.md': 'sha256:11' };
let root;
let n = 0;

test.before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge control ')); });
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

function featureDir(fixture) {
  const dir = path.join(root, 'f' + (n += 1));
  fs.mkdirSync(dir);
  if (fixture) fs.copyFileSync(path.join(FIX, fixture), path.join(dir, 'ledger.jsonl'));
  return dir;
}
const good = () => ledger.read(path.join(FIX, 'ledger-good.jsonl'));
const ev = (seq, type, data, by) => ({ v: 1, seq, t: '2026-12-07T10:00:00.000Z', type, by: by || 'cli', cmd: 'test', session: 's1', head: 'abc', forge: '1.0.0', data: data || {} });
/** Test verifier: an event by 'typed' counts as sealed. Production folds use the seals of the protected store. */
const TRUST = (event) => (event.by === 'typed' ? event : null);
const base = () => [ev(1, 'feature.armed', { feature: 'f', branch: 'feature/f', kind: 'feature', tier: 'M', depth: 'standard', docsPath: 'docs/f', home: '/tmp/x', extra: { a: 1 } })];

test('fold is a pure function of the events', () => {
  const { events, size } = good();
  const copy = JSON.parse(JSON.stringify(events));
  const first = control.fold(events, size, null, TRUST);
  assert.deepStrictEqual(first, control.fold(copy, size, null, TRUST));
  assert.deepStrictEqual(events, copy);
});

test('fold of the good fixture gives the record of 4.4', () => {
  const { events, size } = good();
  const c = control.fold(events, size, null, TRUST);
  assert.strictEqual(c.v, 1);
  assert.strictEqual(c.feature, 'inv-export');
  assert.strictEqual(c.branch, 'feature/inv-export');
  assert.strictEqual(c.state, 'armed');
  assert.strictEqual(c.tier, 'M');
  assert.strictEqual(c.ticket, 'SHOP-812');
  assert.strictEqual(c.playback, 2);
  assert.strictEqual(c.ui, false);
  assert.deepStrictEqual(c.gates.spec, { approved: { seq: 4, t: '2026-12-07T09:00:04.000Z', hashes: SPEC, tree: null, forge: '1.0.0', lintSet: '1' }, proposed: null, proposals: 0 });
  assert.deepStrictEqual(c.counters, { denied: 0, incidents: 0, agents: 0, notes: 1 });
  assert.deepStrictEqual(c.ledger, { seq: 5, size });
  assert.strictEqual(c.damaged, null);
  assert.strictEqual(c.forge, '1.0.0');
});

test('gate.approved with by: "cli" is ignored: the typed rule holds for a hand-written line', () => {
  const { events, size, damage } = ledger.read(path.join(FIX, 'ledger-forged-approval.jsonl'));
  assert.strictEqual(damage, null);
  const c = control.fold(events, size, null, TRUST);
  assert.strictEqual(c.gates.spec.approved, null);
  assert.strictEqual(c.gates.spec.proposals, 1);
  assert.strictEqual(c.ledger.seq, 4);
  assert.strictEqual(state.lock(c, { spec: SPEC }).code, 'locked');
  for (const by of ['hook', 'test', undefined]) {
    const forged = control.fold(base().concat([Object.assign(ev(2, 'gate.approved', { gate: 'spec', hashes: SPEC }), { by })]), 0, null, TRUST);
    assert.strictEqual(forged.gates.spec, undefined, String(by));
  }
});

test('the other loosening events also count only with by: "typed"', () => {
  const paused = control.fold(base().concat([ev(2, 'feature.paused', {})]), 0, null, TRUST);
  assert.strictEqual(paused.state, 'armed');
  assert.strictEqual(control.fold(base().concat([ev(2, 'feature.paused', {}, 'typed')]), 0, null, TRUST).state, 'paused');
  const retiered = control.fold(base().concat([ev(2, 'feature.retiered', { tier: 'S' })]), 0, null, TRUST);
  assert.strictEqual(retiered.tier, 'M');
  assert.strictEqual(control.fold(base().concat([ev(2, 'feature.retiered', { tier: 'S', depth: 'deep' }, 'typed')]), 0, null, TRUST).tier, 'S');
  const adopted = control.fold([ev(1, 'feature.adopted', { feature: 'f', branch: 'b', tier: 'S', approvals: [{ gate: 'spec', hashes: SPEC }] })], 0, null, TRUST);
  assert.strictEqual(adopted.state, null);
});

test('feature.adopted (typed) arms and applies its approvals', () => {
  const c = control.fold([ev(1, 'feature.adopted', {
    feature: 'f', branch: 'feature/f', kind: 'feature', tier: 'M', docsPath: 'docs/f',
    approvals: [{ gate: 'spec', hashes: SPEC, ui: false }, { gate: 'design', hashes: { d: 'x' } }, { gate: 'plan', hashes: { p: 'y' }, milestones: 2 }],
  }, 'typed')], 0, null, TRUST);
  assert.strictEqual(c.state, 'armed');
  assert.strictEqual(c.milestones, 2);
  assert.strictEqual(c.ui, false);
  assert.strictEqual(state.lock(c, { spec: SPEC, design: { d: 'x' }, plan: { p: 'y' } }).code, 'open');
});

test('a second feature.armed does not re-arm or change the record', () => {
  const events = base().concat([ev(2, 'feature.paused', {}, 'typed'), ev(3, 'feature.armed', { feature: 'g', tier: 'S', kind: 'feature' })]);
  const c = control.fold(events, 0, null, TRUST);
  assert.strictEqual(c.state, 'paused');
  assert.strictEqual(c.feature, 'f');
  assert.strictEqual(c.tier, 'M');
});

test('state moves: paused, resumed, done by the finish approval, reopened', () => {
  const events = base().concat([
    ev(2, 'feature.resumed'), ev(3, 'feature.paused', {}, 'typed'), ev(4, 'feature.reopened', { reason: 'x' }), ev(5, 'feature.resumed'),
    ev(6, 'gate.proposed', { gate: 'finish', hashes: {}, tree: 't1' }), ev(7, 'gate.approved', { gate: 'finish', hashes: {}, tree: 't1' }, 'typed'),
  ]);
  const steps = events.map((_, i) => control.fold(events.slice(0, i + 1), 0, null, TRUST).state);
  assert.deepStrictEqual(steps, ['armed', 'armed', 'paused', 'paused', 'armed', 'armed', 'done']);
  const reopened = control.fold(events.concat([ev(8, 'feature.reopened', { reason: 'fix' })]), 0, null, TRUST);
  assert.strictEqual(reopened.state, 'armed');
  assert.strictEqual(reopened.gates.finish.approved, null);
  assert.strictEqual(control.fold([ev(1, 'feature.armed', { feature: 'q', kind: 'quick' })], 0, null, TRUST).state, 'quick');
});

test('sessions keep the last 5; extra is merged; rebranch, change and playback are stored', () => {
  const events = base();
  for (let i = 1; i <= 7; i += 1) events.push(ev(events.length + 1, 'session.bound', { session: 's' + i }));
  events.push(ev(events.length + 1, 'session.bound', { session: 's4' }));
  events.push(ev(events.length + 1, 'feature.updated', { extra: { b: 2 }, tier: 'S' }));
  events.push(ev(events.length + 1, 'feature.rebranched', { from: 'feature/f', to: 'feature/g' }));
  events.push(ev(events.length + 1, 'change.requested', { text: 'add a column' }));
  const c = control.fold(events, 0, null, TRUST);
  assert.deepStrictEqual(c.sessions, ['s3', 's5', 's6', 's7', 's4']);
  assert.deepStrictEqual(c.extra, { a: 1, b: 2 });
  assert.strictEqual(c.tier, 'M');
  assert.strictEqual(c.branch, 'feature/g');
  assert.deepStrictEqual(c.change, { seq: events.length, text: 'add a column', id: null });
  const withId = control.fold(events.concat([ev(events.length + 1, 'change.requested', { text: 'drop it', id: 'D-007', approved: ['spec'] })]), 0, null, TRUST);
  assert.deepStrictEqual(withId.change, { seq: events.length + 1, text: 'drop it', id: 'D-007' });
});

test('a gate approval keeps the open change; change.closed clears it (only its own id)', () => {
  const events = base().concat([
    ev(2, 'change.requested', { text: 'drop it', id: 'D-007', approved: ['spec', 'design'] }),
    ev(3, 'gate.approved', { gate: 'spec', hashes: SPEC }, 'typed'),
  ]);
  const approved = control.fold(events, 0, null, TRUST);
  assert.deepStrictEqual(approved.change, { seq: 2, text: 'drop it', id: 'D-007' });
  const other = control.fold(events.concat([ev(4, 'change.closed', { id: 'D-001', reason: 'approved' })]), 0, null, TRUST);
  assert.deepStrictEqual(other.change, { seq: 2, text: 'drop it', id: 'D-007' });
  const closed = control.fold(events.concat([ev(4, 'change.closed', { id: 'D-007', reason: 'approved' })]), 0, null, TRUST);
  assert.strictEqual(closed.change, null);
});

test('tasks, evidence, rework and counters', () => {
  const events = base().concat([
    ev(2, 'task.started', { task: 'T-001', milestone: 1 }),
    ev(3, 'task.red', { task: 'T-001', milestone: 1, tests: { 'tests/A.cs': 'sha256:9c' } }),
    ev(4, 'task.green', { task: 'T-001', verdict: 'fail', tree: 't0' }),
    ev(5, 'task.green', { task: 'T-001', verdict: 'pass', tree: 't1' }),
    ev(6, 'verify.recorded', { scope: 'milestone', milestone: 1, verdict: 'green', tree: 't1', counts: { total: 3 }, log: 'logs/x' }),
    ev(7, 'gate.proposed', { gate: 'm1', hashes: {}, tree: 't1' }),
    ev(8, 'verify.recorded', { scope: 'final', verdict: 'red', tree: 't1' }),
    ev(9, 'gate.denied', { tool: 'Write', path: 'src/a.cs', rule: 'G-LOCKED' }, 'hook'),
    ev(10, 'incident.recorded', { cause: 'c', text: 't' }),
    ev(11, 'agent.started', { role: 'builder' }, 'hook'),
    ev(12, 'note.added', { text: 'n' }),
  ]);
  const c = control.fold(events, 0, null, TRUST);
  assert.deepStrictEqual(c.tasks['T-001'], { m: 1, state: 'green', fails: 1, tests: { 'tests/A.cs': 'sha256:9c' } }, 'a green task keeps its frozen tests until the commit');
  const committed = control.fold(events.concat([ev(13, 'task.committed', { task: 'T-001', commit: 'abc1234' })]), 0, null, TRUST);
  assert.deepStrictEqual(committed.tasks['T-001'], { m: 1, state: 'done', fails: 1, tests: {} });
  const red = control.fold(events.slice(0, 4), 0, null, TRUST);
  assert.deepStrictEqual(red.tasks['T-001'], { m: 1, state: 'red', fails: 1, tests: { 'tests/A.cs': 'sha256:9c' } });
  const held = control.fold(base().concat([
    ev(2, 'task.started', { task: 'T-002', milestone: 1, tests: { 'tests/Held.cs': 'sha256:1a' } }),
    ev(3, 'task.red', { task: 'T-002', milestone: 1, tests: { 'tests/Held.cs': 'sha256:1a', 'tests/B.cs': 'sha256:2b' } }),
    ev(4, 'task.green', { task: 'T-002', verdict: 'fail', tree: 't0' }),
    ev(5, 'task.retried', { task: 'T-002', decision: 'D-003' }),
    ev(6, 'task.green', { task: 'T-002', verdict: 'pass', tree: 't1' }),
    ev(7, 'task.committed', { task: 'T-002', commit: 'abc1234' }),
  ]), 0, null, TRUST);
  assert.deepStrictEqual(held.tasks['T-002'], { m: 1, state: 'done', fails: 0, tests: { 'tests/Held.cs': 'sha256:1a' }, held: ['tests/Held.cs'] });
  assert.deepStrictEqual(c.evidence.task['T-001'], { verdict: 'green', tree: 't1', seq: 5 });
  assert.deepStrictEqual(c.evidence.milestone['1'], { verdict: 'green', tree: 't1', seq: 6, t: '2026-12-07T10:00:00.000Z' });
  assert.strictEqual(c.evidence.final.verdict, 'red');
  assert.deepStrictEqual(c.counters, { denied: 1, incidents: 1, agents: 1, notes: 1 });
  assert.strictEqual(c.gates.m1.proposals, 1);
  const after = control.fold(events.concat([ev(13, 'rework.started', { milestone: 1, reason: 'r' }), ev(14, 'rework.started', { milestone: 'finish', reason: 'r' })]), 0, null, TRUST);
  assert.deepStrictEqual(after.rework, { 1: 1, finish: 1 });
  assert.strictEqual(after.evidence.milestone['1'], undefined);
  assert.strictEqual(after.evidence.final, null);
  assert.strictEqual(after.gates.m1.proposed, null);
});

test('an unknown event type changes only seq, head and forge', () => {
  const before = control.fold(base(), 0, null, TRUST);
  const after = control.fold(base().concat([Object.assign(ev(2, 'wave.started', { gate: 'spec', state: 'done' }), { head: 'def', forge: '1.1.0' })]), 0, null, TRUST);
  assert.deepStrictEqual(Object.assign({}, after, { head: 'abc', forge: '1.0.0', ledger: before.ledger }), before);
  assert.strictEqual(after.head, 'def');
  assert.strictEqual(after.forge, '1.1.0');
  assert.strictEqual(after.ledger.seq, 2);
});

test('load: always a fresh fold; a control.json with the right sizes and a forged approval is ignored', () => {
  const dir = featureDir('ledger-good.jsonl');
  const first = control.loadInfo(dir);
  assert.strictEqual(first.refolded, false);
  assert.strictEqual(first.control.feature, 'inv-export');
  assert.strictEqual(first.control.ledger.size, fs.statSync(path.join(dir, 'ledger.jsonl')).size);
  const forged = Object.assign({}, first.control, {
    idea: 'from the cache', state: 'done',
    gates: Object.assign({}, first.control.gates, { spec: { approved: { seq: 1, t: 'x', hashes: {} }, proposed: null, proposals: 0 } }),
  });
  fs.writeFileSync(path.join(dir, 'control.json'), JSON.stringify(forged));
  const info = control.loadInfo(dir);
  assert.strictEqual(info.refolded, false);
  assert.strictEqual(info.control.idea, 'Export invoices as CSV');
  assert.strictEqual(info.control.state, first.control.state);
  assert.deepStrictEqual(info.control.gates, first.control.gates);
});

test('load: a broken or older control.json is rebuilt from the ledger', () => {
  const dir = featureDir('ledger-good.jsonl');
  const fresh = control.load(dir);
  fs.writeFileSync(path.join(dir, 'control.json'), '{ "v": 1, "state": "paus');
  assert.deepStrictEqual(control.load(dir), fresh);
  const older = Object.assign({}, fresh, { state: 'paused', ledger: { seq: 3, size: 10 } });
  fs.writeFileSync(path.join(dir, 'control.json'), JSON.stringify(older));
  const info = control.loadInfo(dir);
  assert.strictEqual(info.refolded, true);
  assert.deepStrictEqual(info.control, fresh);
  fs.writeFileSync(path.join(dir, 'control.json'), JSON.stringify(Object.assign({}, fresh, { v: 2, state: 'paused' })));
  assert.strictEqual(control.load(dir).state, 'armed');
});

test('load: a missing or empty ledger is damage, never "no feature"', () => {
  const missing = control.load(featureDir(null));
  assert.strictEqual(missing.state, null);
  assert.match(missing.damaged.why, /ledger is missing/);
  assert.strictEqual(state.lock(missing, {}).code, 'locked');
  const dir = featureDir(null);
  fs.writeFileSync(path.join(dir, 'ledger.jsonl'), '');
  fs.writeFileSync(path.join(dir, 'control.json'), JSON.stringify(control.fold([], 0, null, TRUST)));
  const emptyLedger = control.load(dir);
  assert.ok(emptyLedger.damaged);
  assert.strictEqual(state.lock(emptyLedger, {}).code, 'locked');
});

test('load: damage of the ledger is carried into the record', () => {
  const c = control.load(featureDir('ledger-gap.jsonl'));
  assert.strictEqual(c.damaged.line, 3);
  assert.strictEqual(state.lock(c, { spec: SPEC }).why, 'damaged');
  const newer = control.load(featureDir('ledger-newer.jsonl'));
  assert.strictEqual(newer.damaged.code, 'newer');
  assert.strictEqual(newer.damaged.forge, '2.3.0');
});

test('feature.raised only raises: a higher tier, and the depth deep', () => {
  const fold = (list) => control.fold(base().concat(list.map((item, i) => ev(i + 2, item[0], item[1], item[2]))), 0, null, TRUST);
  assert.strictEqual(fold([['feature.raised', { tier: 'L', from: 'M', reasons: ['new screens'] }]]).tier, 'L');
  assert.strictEqual(fold([['feature.raised', { tier: 'S' }]]).tier, 'M', 'a lower tier is ignored');
  assert.strictEqual(fold([['feature.raised', { tier: 'M' }]]).tier, 'M');
  assert.strictEqual(fold([['feature.raised', { tier: 'XL' }]]).tier, 'M', 'an unknown tier is ignored');
  assert.strictEqual(fold([['feature.raised', { tier: 'L' }], ['feature.raised', { tier: 'M' }]]).tier, 'L');
  const deep = fold([['feature.raised', { depth: 'deep' }]]);
  assert.deepStrictEqual([deep.tier, deep.depth], ['M', 'deep']);
  assert.strictEqual(fold([['feature.raised', { depth: 'deep' }], ['feature.raised', { depth: 'standard' }]]).depth, 'deep', 'the depth never goes back');
  assert.strictEqual(fold([['feature.raised', { depth: 'huge' }]]).depth, 'standard');
  const fromNone = control.fold([ev(1, 'feature.armed', { feature: 'f', branch: 'b', kind: 'feature' }), ev(2, 'feature.raised', { tier: 'S' })], 0, null, TRUST);
  assert.strictEqual(fromNone.tier, 'S', 'a first tier counts as a raise');
  const lowered = fold([['feature.raised', { tier: 'L' }], ['feature.retiered', { tier: 'S' }, 'typed']]);
  assert.strictEqual(lowered.tier, 'S', 'only the typed event lowers');
});

test('task.committed marks a task done; a refused green run is no failed run; a reopened test starts the task again', () => {
  const events = base().concat([
    ev(2, 'task.started', { task: 'T-001', milestone: 1 }),
    ev(3, 'task.red', { task: 'T-001', milestone: 1, tests: { 'tests/A.cs': 'sha256:9c' } }),
    ev(4, 'task.green', { task: 'T-001', verdict: 'fail', ok: false, refused: true, reason: 'scope' }),
    ev(5, 'task.green', { task: 'T-001', verdict: 'pass', tree: 't1' }),
    ev(6, 'task.committed', { task: 'T-001', commit: 'abc1234', tree: 't1' }),
    ev(7, 'task.committed', { task: 'T-404', commit: 'abc1234' }),
  ]);
  const c = control.fold(events, 0, null, TRUST);
  assert.deepStrictEqual(c.tasks['T-001'], { m: 1, state: 'done', fails: 0, tests: {} });
  assert.strictEqual(c.tasks['T-404'], undefined);
  const held = control.fold(base().concat([
    ev(2, 'task.started', { task: 'T-002', milestone: 1, tests: { 'tests/Held.cs': 'sha256:1a' } }),
    ev(3, 'task.green', { task: 'T-002', verdict: 'pass', tree: 't1' }),
    ev(4, 'task.committed', { task: 'T-002', commit: 'abc1234' }),
    ev(5, 'test.reopened', { task: 'T-002', file: 'tests/Held.cs', reason: 'wrong' }),
  ]), 0, null, TRUST);
  assert.strictEqual(held.tasks['T-002'].state, 'done', 'a done task stays done (run 2)');
  assert.deepStrictEqual(held.tasks['T-002'].tests, {});
});

test('test.reopened frees the file for every task that holds it, once (run 2: one file of two tasks)', () => {
  const c = control.fold(base().concat([
    ev(2, 'task.started', { task: 'T-001', milestone: 1, tests: { 'test/orderTotal.test.js': 'sha256:1a' } }),
    ev(3, 'task.green', { task: 'T-001', verdict: 'pass', tree: 't1' }),
    ev(4, 'task.committed', { task: 'T-001', commit: 'abc1234' }),
    ev(5, 'task.started', { task: 'T-002', milestone: 1, tests: { 'test/orderTotal.test.js': 'sha256:1a' } }),
    ev(6, 'task.green', { task: 'T-002', verdict: 'pass', tree: 't2' }),
    ev(7, 'task.committed', { task: 'T-002', commit: 'def5678' }),
    ev(8, 'test.reopened', { task: 'T-002', file: 'test/orderTotal.test.js', reason: 'change D-009 new case', also: ['T-001'] }),
  ]), 0, null, TRUST);
  assert.deepStrictEqual([c.tasks['T-001'].tests, c.tasks['T-002'].tests], [{}, {}]);
  assert.deepStrictEqual([c.tasks['T-001'].state, c.tasks['T-002'].state], ['done', 'done']);
  assert.strictEqual(c.reopened.length, 1);
  assert.deepStrictEqual(state.frozen(c), {});
});

test('task.started merges its held tests into the frozen tests of the task', () => {
  const c = control.fold(base().concat([
    ev(2, 'task.started', { task: 'T-001', milestone: 1, tests: { 'tests/Held.cs': 'sha256:aa' } }),
    ev(3, 'task.red', { task: 'T-001', milestone: 1, tests: { 'tests/A.cs': 'sha256:bb' } }),
    ev(4, 'task.started', { task: 'T-001', milestone: 1, tests: { 'tests/Held2.cs': 'sha256:cc' } }),
    ev(5, 'task.started', { task: 'T-002', milestone: 1, tests: ['not', 'an', 'object'] }),
  ]), 0, null, TRUST);
  assert.deepStrictEqual(c.tasks['T-001'].tests, { 'tests/Held.cs': 'sha256:aa', 'tests/A.cs': 'sha256:bb', 'tests/Held2.cs': 'sha256:cc' });
  assert.deepStrictEqual(c.tasks['T-002'].tests, {});
  assert.deepStrictEqual(Object.keys(state.frozen(c)).sort(), ['tests/A.cs', 'tests/Held.cs', 'tests/Held2.cs']);
});

test('evidence.staled removes the named evidence and the open milestone proposal, and counts nothing', () => {
  const before = base().concat([
    ev(2, 'task.green', { task: 'T-001', verdict: 'pass', tree: 't1' }),
    ev(3, 'task.green', { task: 'T-002', verdict: 'pass', tree: 't1' }),
    ev(4, 'verify.recorded', { scope: 'milestone', milestone: 1, verdict: 'green', tree: 't1' }),
    ev(5, 'verify.recorded', { scope: 'milestone', milestone: 2, verdict: 'green', tree: 't1' }),
    ev(6, 'verify.recorded', { scope: 'final', verdict: 'green', tree: 't1' }),
    ev(7, 'gate.proposed', { gate: 'm1', hashes: {}, tree: 't1' }),
    ev(8, 'gate.proposed', { gate: 'm2', hashes: {}, tree: 't1' }),
  ]);
  const start = control.fold(before, 0, null, TRUST);
  const c = control.fold(before.concat([ev(9, 'evidence.staled', { tasks: ['T-001', 'T-404'], milestones: [1, 3], reason: 'change D-007' })]), 0, null, TRUST);
  assert.deepStrictEqual(Object.keys(c.evidence.task), ['T-002']);
  assert.deepStrictEqual(Object.keys(c.evidence.milestone), ['2']);
  assert.notStrictEqual(c.evidence.final, null, 'final stays without final: true');
  assert.strictEqual(c.gates.m1.proposed, null);
  assert.notStrictEqual(c.gates.m2.proposed, null);
  assert.strictEqual(c.gates.m1.proposals, 1, 'the proposal count stays');
  assert.strictEqual(c.gates.m3, undefined, 'no gate record is made');
  assert.deepStrictEqual(c.counters, start.counters);
  assert.deepStrictEqual(c.rework, {});
  assert.strictEqual(c.tasks['T-001'].state, 'green', 'the task state is not touched');
  const all = control.fold(before.concat([ev(9, 'evidence.staled', { final: true, reason: 'x' })]), 0, null, TRUST);
  assert.strictEqual(all.evidence.final, null);
  assert.deepStrictEqual(Object.keys(all.evidence.milestone), ['1', '2']);
  assert.doesNotThrow(() => control.fold(before.concat([ev(9, 'evidence.staled', { tasks: 'T-001', milestones: 2 })]), 0, null, TRUST));
});
