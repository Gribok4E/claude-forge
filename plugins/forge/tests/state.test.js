'use strict';
const test = require('node:test');
const assert = require('node:assert');
const control = require('../scripts/lib/control');
const state = require('../scripts/lib/state');

const T = '2026-01-01T00:00:00.000Z';

function number(events) {
  return events.map((event, i) => Object.assign({ v: 1, seq: i + 1, t: T, cmd: 'test', session: null, head: null, forge: '1.0.0' }, event));
}
const ev = (type, data, by) => ({ type, by: by || 'cli', data: data || {} });
const H = (name, value) => ({ ['docs/f/' + name]: value });
const armed = (data) => ev('feature.armed', Object.assign({ feature: 'f', branch: 'feature/f', kind: 'feature', tier: 'M', depth: 'standard', docsPath: 'docs/f' }, data));
const prop = (gate, hashes, extra) => ev('gate.proposed', Object.assign({ gate, hashes, tree: null }, extra));
const appr = (gate, hashes, extra) => ev('gate.approved', Object.assign({ gate, hashes, tree: null, lintSet: '1' }, extra), 'typed');
const verify = (scope, verdict, tree, extra) => ev('verify.recorded', Object.assign({ scope, verdict, tree }, extra));
const TRUST = (event) => (event.by === 'typed' ? event : null);
const fold = (events, damage) => control.fold(number(events), 0, damage || null, TRUST);
const run = (events, live) => state.compute(fold(events), live || {});

const docsM = () => [
  armed(), ev('playback.confirmed'),
  prop('spec', H('spec.md', 's1')), appr('spec', H('spec.md', 's1'), { ui: false }),
  prop('design', H('design.md', 'd1')), appr('design', H('design.md', 'd1')),
  prop('plan', H('plan.md#contract', 'p1')), appr('plan', H('plan.md#contract', 'p1'), { milestones: 2 }),
];
const liveM = (o) => ({
  hashes: Object.assign({ spec: H('spec.md', 's1'), design: H('design.md', 'd1'), plan: H('plan.md#contract', 'p1') }, o && o.hashes),
  tree: o && 'tree' in o ? o.tree : 't1',
});
const m1Green = () => docsM().concat([verify('milestone', 'green', 't1', { milestone: 1 })]);
const m1Proposed = () => m1Green().concat([prop('m1', {}, { tree: 't1' })]);
const allMilestones = () => docsM().concat([appr('m1', {}, { tree: 't1' }), appr('m2', {}, { tree: 't1' })]);
const finished = () => allMilestones().concat([verify('final', 'green', 't1'), prop('finish', {}, { tree: 't1' }), appr('finish', {}, { tree: 't1' })]);
const small = () => [armed({ tier: 'S' }), ev('playback.confirmed'), prop('spec', H('spec.md', 's1')), appr('spec', H('spec.md', 's1'), { ui: false })];
const liveS = { hashes: { spec: H('spec.md', 's1') }, tree: 't1' };
const program = () => [armed({ kind: 'program', tier: 'L' })];

const WRITE = (gate, discover) => ({ who: 'claude', cmd: `${discover ? 'finish discover, write' : 'write'} the documents of gate ${gate}, then forgectl propose ${gate}` });
const TASKS_M = { who: 'claude', cmd: 'finish the open tasks, then forgectl verify --milestone' };
const TASKS_F = { who: 'claude', cmd: 'finish the open tasks, then forgectl verify --final' };
const FINISH_STEPS = { who: 'claude', cmd: 'do the steps of the guide finish, then forgectl verify --final' };
const AFTER_FINISH = { who: 'claude', cmd: 'commit verify.md, then forgectl pr and forgectl pr --body' };
const CHANGE = { who: 'user', cmd: '/forge:change <what changed>, or undo the edit' };
/** The line of the user always carries the id of the proposal (BK-075). */
const USER = (gate, hashes) => ({ who: 'user', cmd: `/forge:approve ${gate} ${state.proposalId(hashes, [])}` });

const rows = [
  [1, 'no record', null, {}, { phase: 'none', lock: 'free', why: 'no-feature', awaited: null, next: { who: 'user', cmd: '/forge:start <idea>' } }],
  [2, 'armed, nothing else', [armed()], {}, { phase: 'discover', lock: 'locked', awaited: null, next: WRITE('spec', true), armed: true }],
  [3, 'playback confirmed', [armed(), ev('playback.confirmed')], {}, { phase: 'spec', lock: 'locked', awaited: null, next: WRITE('spec') }],
  [4, 'spec proposed, same text', [armed(), prop('spec', H('spec.md', 's1'))], { hashes: { spec: H('spec.md', 's1') } },
    { phase: 'spec', lock: 'locked', why: 'proposed', awaited: 'spec', next: USER('spec', H('spec.md', 's1')) }],
  [5, 'spec proposed, text changed', [armed(), prop('spec', H('spec.md', 's1'))], { hashes: { spec: H('spec.md', 's2') } },
    { phase: 'spec', lock: 'locked', why: 'redo', awaited: null, next: { who: 'claude', cmd: 'forgectl propose spec' } }],
  [6, 'spec approved, ui false, M', [armed(), prop('spec', H('spec.md', 's1')), appr('spec', H('spec.md', 's1'), { ui: false })],
    { hashes: { spec: H('spec.md', 's1') } }, { phase: 'design', lock: 'locked', awaited: null, next: WRITE('design') }],
  [7, 'spec approved, ui true, M', [armed(), appr('spec', H('spec.md', 's1'), { ui: true })],
    { hashes: { spec: H('spec.md', 's1') } }, { phase: 'ui', lock: 'locked', gate: 'ui-kit', awaited: null, next: WRITE('ui-kit') }],
  [8, 'all document gates approved', docsM(), liveM(), { phase: 'build', milestone: 1, milestones: 2, lock: 'open', why: 'approved', awaited: null, next: TASKS_M }],
  [9, 'as 8, spec text changed', docsM(), liveM({ hashes: { spec: H('spec.md', 's9') } }),
    { phase: 'spec', reopened: 'spec', stale: ['spec'], blocked: ['design', 'plan'], lock: 'locked', why: 'stale', gate: 'spec', doc: 'docs/f/spec.md', awaited: null, next: CHANGE }],
  [10, 'as 9, edit undone', docsM(), liveM(), { phase: 'build', lock: 'open', stale: [], blocked: [], reopened: null, next: TASKS_M }],
  [11, 'as 8, task cards changed, contract part same', docsM(), liveM({ hashes: { plan: H('plan.md#contract', 'p1') } }), { phase: 'build', lock: 'open', next: TASKS_M }],
  [12, 'as 8, a document is missing', docsM(), liveM({ hashes: { design: H('design.md', null) } }),
    { phase: 'design', lock: 'locked', why: 'stale', gate: 'design', blocked: ['plan'], awaited: null, next: CHANGE }],
  [13, 'as 8 + paused', docsM().concat([ev('feature.paused', {}, 'typed')]), liveM(),
    { phase: 'build', armed: false, state: 'paused', lock: 'free', why: 'paused', awaited: null, next: { who: 'user', cmd: '/forge:start' } }],
  [14, 'm1 evidence green', m1Green(), liveM(), { phase: 'build', milestone: 1, evidence: 'fresh', lock: 'open', awaited: null, next: { who: 'claude', cmd: 'forgectl propose m1' } }],
  [15, 'm1 green and proposed', m1Proposed(), liveM(), { phase: 'build', lock: 'open', evidence: 'fresh', awaited: 'm1', next: USER('m1', {}) }],
  [16, 'as 15, code changed', m1Proposed(), liveM({ tree: 't2' }), { phase: 'build', evidence: 'stale', lock: 'open', awaited: null, next: { who: 'claude', cmd: 'forgectl verify --milestone' } }],
  [17, 'm1 red', docsM().concat([verify('milestone', 'red', 't1', { milestone: 1 })]), liveM(),
    { phase: 'build', evidence: 'red', lock: 'open', awaited: null, next: { who: 'claude', cmd: 'forgectl verify --milestone' } }],
  [18, 'as 15 + rework.started 1', m1Proposed().concat([ev('rework.started', { milestone: 1, reason: 'wrong totals' })]), liveM(),
    { phase: 'build', milestone: 1, evidence: 'none', lock: 'open', awaited: null, next: TASKS_M }],
  [19, 'm1 approved', docsM().concat([appr('m1', {}, { tree: 't1' })]), liveM(), { phase: 'build', milestone: 2, lock: 'open', awaited: null, next: TASKS_M }],
  [20, 'all milestones approved', allMilestones(), liveM(), { phase: 'finish', milestone: null, lock: 'open', awaited: null, next: FINISH_STEPS }],
  [21, 'final green and finish proposed', allMilestones().concat([verify('final', 'green', 't1'), prop('finish', {}, { tree: 't1' })]), liveM(),
    { phase: 'finish', lock: 'open', awaited: 'finish', next: USER('finish', {}) }],
  [22, 'finish approved', finished(), liveM(), { phase: 'done', state: 'done', evidence: 'fresh', lock: 'free', why: 'done', awaited: null, next: AFTER_FINISH }],
  ['22b', 'as 22 + pr.printed', finished().concat([ev('pr.printed', { mode: 'command' })]), liveM(),
    { phase: 'done', evidence: 'fresh', awaited: null, next: { who: 'user', cmd: 'push and open the pull request' } }],
  ['22c', 'as 22b + feature.reopened: the pull request text is asked again after the next finish', finished().concat([ev('pr.printed', { mode: 'command' }), ev('feature.reopened', {})]), liveM({ tree: null }),
    { phase: 'finish', next: FINISH_STEPS }],
  ['22d', 'as 22c + finish approved again: the fix asks pr --update for the reply table',
    finished().concat([ev('pr.printed', { mode: 'command' }), ev('feature.reopened', {}), prop('finish', {}, { tree: 't1' }), appr('finish', {}, { tree: 't1' })]), liveM(),
    { phase: 'done', evidence: 'fresh', awaited: null, next: { who: 'claude', cmd: 'commit verify.md, then forgectl pr --update and forgectl pr --body' } }],
  [23, 'as 22, code changed', finished(), liveM({ tree: 't5' }), { phase: 'done', evidence: 'stale', lock: 'free', awaited: null, next: { who: 'user', cmd: '/forge:fix' } }],
  [24, 'as 22 + feature.reopened', finished().concat([ev('feature.reopened', { reason: 'review comment' })]), liveM({ tree: null }),
    { phase: 'finish', state: 'armed', lock: 'open', awaited: null, next: FINISH_STEPS }],
  [25, 'tier S, spec approved', small(), liveS, { phase: 'build', milestone: null, lock: 'open', awaited: null, next: TASKS_F }],
  [26, 'tier S, final green', small().concat([verify('final', 'green', 't1')]), liveS, { phase: 'finish', lock: 'open', awaited: null, next: { who: 'claude', cmd: 'forgectl done; when it prints READY: forgectl propose finish' } }],
  ['27a', 'program, nothing yet', program(), {}, { phase: 'discover', lock: 'free', why: 'program', awaited: null, next: WRITE('product', true) }],
  ['27b', 'program, playback confirmed', program().concat([ev('playback.confirmed')]), {}, { phase: 'product', lock: 'free', awaited: null, next: WRITE('product') }],
  ['27c', 'program, product proposed', program().concat([prop('product', H('product.md', 'x'))]), { hashes: { product: H('product.md', 'x') } },
    { phase: 'product', lock: 'free', awaited: 'product', next: USER('product', H('product.md', 'x')) }],
  ['27d', 'program, product changed after it was presented', program().concat([prop('product', H('product.md', 'x'))]), { hashes: { product: H('product.md', 'y') } },
    { phase: 'product', lock: 'free', awaited: null, next: { who: 'claude', cmd: 'forgectl propose product' } }],
  [28, 'program, product approved', program().concat([appr('product', H('product.md', 'x'))]), { hashes: { product: H('product.md', 'x') } },
    { phase: 'program', lock: 'free', awaited: null, next: { who: 'user', cmd: '/forge:start <feature idea> on a new branch' } }],
  [30, 'quick record', [armed({ kind: 'quick', tier: 'S' })], {}, { phase: 'quick', state: 'quick', lock: 'free', why: 'quick', awaited: null, next: { who: 'claude', cmd: 'make the change, then forgectl quick check' } }],
];

function assertRow(got, want) {
  for (const [key, value] of Object.entries(want)) {
    if (key === 'lock') assert.strictEqual(got.lock.code, value, 'lock.code');
    else if (key === 'why' || key === 'gate' || key === 'doc') assert.strictEqual(got.lock[key], value, 'lock.' + key);
    else assert.deepStrictEqual(got[key], value, key);
  }
}

for (const [n, name, events, live, want] of rows) {
  test(`row ${n}: ${name}`, () => {
    const record = events === null ? null : fold(events);
    assertRow(state.compute(record, live), want);
  });
}

test('row 29: a damaged ledger keeps the code locked, with any live facts', () => {
  const record = control.fold(number(docsM()), 0, { line: 3, why: 'line 3 cannot be read' }, TRUST);
  for (const live of [liveM(), {}, liveM({ tree: 't9' })]) {
    const got = state.compute(record, live);
    assertRow(got, { phase: 'damaged', lock: 'locked', why: 'damaged', awaited: null, next: { who: 'claude', cmd: `forgectl propose adopt ${record.feature || '<feature>'}, then the user types /forge:approve adopt` } });
    assert.match(got.next.cmd, /^forgectl propose adopt \S+, then the user types \/forge:approve adopt$/);
    assert.strictEqual(state.lock(record, live.hashes).code, 'locked');
  }
});

test('a record of a newer schema is locked with why "newer"', () => {
  const record = fold(docsM());
  record.v = 2;
  assert.deepStrictEqual(state.lock(record, liveM().hashes), { code: 'locked', why: 'newer', gate: null, doc: null });
  const byLine = control.fold(number(docsM()), 0, { line: 9, why: 'newer', code: 'newer', forge: '2.0.0' }, TRUST);
  assert.strictEqual(state.lock(byLine, liveM().hashes).why, 'newer');
  assert.strictEqual(state.compute(byLine, liveM()).phase, 'damaged');
});

test('a registry record without events is locked, not free', () => {
  const record = control.fold([], 0, { line: 0, why: 'the ledger is missing' });
  assert.strictEqual(state.lock(record, {}).code, 'locked');
  assert.strictEqual(state.compute(record, {}).phase, 'damaged');
});

test('an unknown state is locked', () => {
  const record = fold(docsM());
  record.state = 'whatever';
  assert.strictEqual(state.lock(record, liveM().hashes).code, 'locked');
});

const A = { 'docs/f/spec.md': 'a' };
const B = { 'docs/f/spec.md': 'b' };
const ownRows = [
  ['approved, hashes equal, any proposal', { approved: { seq: 2, hashes: A }, proposed: { seq: 5, hashes: B } }, A, 'approved'],
  ['approved, changed, newer proposal equal to live', { approved: { seq: 2, hashes: A }, proposed: { seq: 5, hashes: B } }, B, 'proposed'],
  ['approved, changed, no proposal or proposal not equal', { approved: { seq: 2, hashes: A }, proposed: null }, B, 'stale'],
  ['not approved, proposal equal', { approved: null, proposed: { seq: 3, hashes: A } }, A, 'proposed'],
  ['not approved, proposal changed', { approved: null, proposed: { seq: 3, hashes: A } }, B, 'redo'],
  ['not approved, no proposal', { approved: null, proposed: null }, A, 'none'],
];
for (const [name, gate, live, want] of ownRows) {
  test(`own: ${name}`, () => assert.strictEqual(state.own(gate, live), want));
}

test('own: more cases that must not approve', () => {
  assert.strictEqual(state.own(undefined, A), 'none');
  assert.strictEqual(state.own({ approved: { seq: 1, hashes: {} }, proposed: null }, {}), 'stale');
  assert.strictEqual(state.own({ approved: { seq: 1, hashes: { k: null } }, proposed: null }, { k: null }), 'stale');
  assert.strictEqual(state.own({ approved: { seq: 1, hashes: A }, proposed: null }, undefined), 'stale');
  assert.strictEqual(state.own({ approved: { seq: 2, hashes: A }, proposed: { seq: 5, hashes: { 'docs/f/spec.md': 'c' } } }, B), 'stale');
  assert.strictEqual(state.own({ approved: { seq: 9, hashes: A }, proposed: { seq: 5, hashes: B } }, B), 'stale');
});

test('design edited only: a gate with two keys is stale when the second key differs', () => {
  const two = { 'docs/f/design.md': 'd1', 'docs/f/contracts/': 'c1' };
  const events = docsM();
  events[4] = prop('design', two);
  events[5] = appr('design', two);
  const same = liveM({ hashes: { design: two } });
  assert.strictEqual(run(events, same).lock.code, 'open');
  const edited = liveM({ hashes: { design: { 'docs/f/design.md': 'd1', 'docs/f/contracts/': 'c2' } } });
  const got = run(events, edited);
  assertRow(got, { phase: 'design', reopened: 'design', stale: ['design'], blocked: ['plan'], lock: 'locked', why: 'stale', gate: 'design', doc: 'docs/f/contracts/' });
  assert.strictEqual(state.own(fold(events).gates.design, edited.hashes.design), 'stale');
});

test('a changed approved document with a new proposal of the same gate awaits the re-approval', () => {
  const events = docsM().concat([prop('design', H('design.md', 'd9'))]);
  const live = liveM({ hashes: { design: H('design.md', 'd9') } });
  assertRow(run(events, live), { phase: 'design', awaited: 'design', lock: 'locked', why: 'proposed' });
  assertRow(run(events.concat([appr('design', H('design.md', 'd9'))]), live), { phase: 'build', lock: 'open' });
});

test('an event with model-set fields cannot approve', () => {
  const record = fold([armed(), ev('note.added', { gate: 'spec', approved: true, hashes: H('spec.md', 's1'), text: 'x' })]);
  assert.strictEqual(state.lock(record, { spec: H('spec.md', 's1') }).code, 'locked');
  assert.strictEqual(record.gates.spec, undefined);
});

test('gatesFor: the table of 4.5', () => {
  assert.deepStrictEqual(state.gatesFor({ kind: 'program', tier: 'L' }), ['product']);
  assert.deepStrictEqual(state.gatesFor({ kind: 'quick' }), []);
  assert.deepStrictEqual(state.gatesFor({ kind: 'feature', tier: 'S', ui: true }), ['spec']);
  assert.deepStrictEqual(state.gatesFor({ kind: 'feature', tier: 'M', ui: false }), ['spec', 'design', 'plan']);
  assert.deepStrictEqual(state.gatesFor({ kind: 'feature', tier: 'L', ui: null }), ['spec', 'design', 'plan']);
  assert.deepStrictEqual(state.gatesFor({ kind: 'feature', tier: 'M', ui: true }), ['spec', 'ui-kit', 'ui-flows', 'design', 'plan']);
});

test('compute lists every gate with own and effective', () => {
  const got = run(docsM().concat([appr('m1', {}, { tree: 't1' })]), liveM());
  assert.deepStrictEqual(got.gates, [
    { gate: 'spec', own: 'approved', effective: true }, { gate: 'design', own: 'approved', effective: true },
    { gate: 'plan', own: 'approved', effective: true }, { gate: 'm1', own: 'approved', effective: true },
    { gate: 'm2', own: 'none', effective: false }, { gate: 'finish', own: 'none', effective: false },
  ]);
  const stale = run(docsM(), liveM({ hashes: { spec: H('spec.md', 's9') } }));
  assert.deepStrictEqual(stale.gates.slice(0, 3), [
    { gate: 'spec', own: 'stale', effective: false }, { gate: 'design', own: 'approved', effective: false }, { gate: 'plan', own: 'approved', effective: false },
  ]);
});

test('evidence is unknown without a live tree, and nothing is awaited then', () => {
  const got = run(m1Proposed(), liveM({ tree: null }));
  assert.strictEqual(got.evidence, 'unknown');
  assert.strictEqual(got.awaited, null);
});

test('limits: proposals without approval, failed green runs, rework rounds', () => {
  const four = [armed(), prop('spec', H('spec.md', 'a')), prop('spec', H('spec.md', 'b')), prop('spec', H('spec.md', 'c')), prop('spec', H('spec.md', 'd'))];
  assert.deepStrictEqual(run(four, { hashes: { spec: H('spec.md', 'd') } }).limits,
    ['gate spec: proposed 4 times without approval. Stop patching. Ask the user what is wrong at the root.']);
  assert.deepStrictEqual(run(four.slice(0, 4), {}).limits, []);
  const failing = docsM().concat([ev('task.started', { task: 'T-001', milestone: 1 }), ev('task.green', { task: 'T-001', verdict: 'fail' }),
    ev('task.green', { task: 'T-001', verdict: 'fail' }), ev('task.green', { task: 'T-001', verdict: 'fail' })]);
  assert.deepStrictEqual(run(failing, liveM()).limits, ['task T-001: 3 failed green runs. Stop and ask the user.']);
  assert.deepStrictEqual(run(failing.concat([ev('task.green', { task: 'T-001', verdict: 'pass', tree: 't1' })]), liveM()).limits, []);
  const rework = docsM().concat([1, 2, 3].map(() => ev('rework.started', { milestone: 1, reason: 'r' })));
  const got = run(rework, liveM());
  assert.deepStrictEqual(got.limits, ['milestone 1: 3 rework rounds. Ask the user.']);
  assert.strictEqual(got.lock.code, 'open');
  assert.deepStrictEqual(state.LIMITS, { gateRejections: 3, taskFails: 3, reworkRounds: 3 });
});

test('frozen: the test hashes of all tasks', () => {
  const record = fold(docsM().concat([
    ev('task.red', { task: 'T-001', milestone: 1, tests: { 'tests/A.cs': 'sha256:1' } }),
    ev('task.red', { task: 'T-002', milestone: 1, tests: { 'tests/B.cs': 'sha256:2', 'tests/C.cs': 'sha256:3' } }),
    ev('test.reopened', { task: 'T-002', file: 'tests/C.cs', reason: 'wrong assert' }),
  ]));
  assert.deepStrictEqual(state.frozen(record), { 'tests/A.cs': 'sha256:1', 'tests/B.cs': 'sha256:2' });
  assert.deepStrictEqual(state.frozen(null), {});
});

test('compute and lock do not change their input', () => {
  const record = fold(m1Proposed());
  const before = JSON.stringify(record);
  state.compute(record, liveM());
  state.lock(record, liveM().hashes);
  assert.strictEqual(JSON.stringify(record), before);
});

test('own: a newer proposal with a key that the approval does not hold wins over the approval', () => {
  const ui = 'docs/f/ui/#ui:s';
  const both = Object.assign(H('spec.md', 's1'), { [ui]: 'u1' });
  const events = [armed({ tier: 'S' }), ev('playback.confirmed'), prop('spec', H('spec.md', 's1')), appr('spec', H('spec.md', 's1'), { ui: false })];
  const wider = events.concat([prop('spec', both)]);
  const gate = (list) => fold(list).gates.spec;
  assert.strictEqual(state.own(gate(events), both), 'approved', 'no proposal: the approval holds');
  assert.strictEqual(state.own(gate(wider), both), 'proposed');
  assert.strictEqual(state.own(gate(wider), Object.assign({}, both, { [ui]: 'u2' })), 'redo', 'the new document changed after it was presented');
  assert.strictEqual(state.own(gate(wider), { 'docs/f/spec.md': 's2', [ui]: 'u1' }), 'stale');
  assert.strictEqual(state.own(gate(events.concat([prop('spec', H('spec.md', 's1'))])), both), 'approved', 'the same key set: the approval holds');
  const got = run(wider, { hashes: { spec: both }, tree: 't1' });
  assert.deepStrictEqual([got.phase, got.awaited, got.lock.code, got.lock.why], ['spec', 'spec', 'locked', 'proposed']);
  assert.deepStrictEqual(got.next, USER('spec', both));
  const again = run(wider.concat([appr('spec', both, { ui: true })]), { hashes: { spec: both }, tree: 't1' });
  assert.deepStrictEqual([again.phase, again.lock.code], ['build', 'open']);
});

test('limits: task.started resets the failed runs, and a refused check is no failed run', () => {
  const fail = ev('task.green', { task: 'T-001', verdict: 'fail' });
  const start = ev('task.started', { task: 'T-001', milestone: 1 });
  const again = docsM().concat([start, fail, fail, ev('task.green', { task: 'T-001', verdict: 'pass', tree: 't1' }),
    ev('evidence.staled', { tasks: ['T-001'], milestones: [] }), start, fail]);
  assert.strictEqual(fold(again).tasks['T-001'].fails, 1);
  assert.deepStrictEqual(run(again, liveM()).limits, []);
  const refused = ev('task.green', { task: 'T-001', verdict: 'fail', ok: false, refused: true, reason: 'scope' });
  const scope = docsM().concat([start, refused, refused, refused, fail]);
  assert.strictEqual(fold(scope).tasks['T-001'].fails, 1);
  assert.deepStrictEqual(run(scope, liveM()).limits, []);
  assert.deepStrictEqual(run(scope.concat([fail, fail]), liveM()).limits, ['task T-001: 3 failed green runs. Stop and ask the user.']);
  const pass = ev('task.green', { task: 'T-001', verdict: 'pass', tree: 't1' });
  const committed = scope.concat([fail, fail, pass, ev('task.committed', { task: 'T-001', commit: 'abc1234', tree: 't1' })]);
  assert.strictEqual(fold(committed).tasks['T-001'].state, 'done');
  assert.deepStrictEqual(run(committed, liveM()).limits, [], 'a committed task is no stop');
});

test('an adopted done feature with no final evidence on this machine: next is verify --final, not pr', () => {
  const adopted = finished().filter((event) => !(event.type === 'verify.recorded' && event.data.scope === 'final'));
  adopted[0] = armed({ extra: { adopted: true } });
  const out = run(adopted, liveM());
  assert.deepStrictEqual([out.phase, out.evidence, out.next], ['done', 'none', { who: 'claude', cmd: 'no final evidence on this machine: forgectl verify --final' }]);
  assert.deepStrictEqual(run(finished().filter((event) => !(event.type === 'verify.recorded' && event.data.scope === 'final')), liveM()).next, AFTER_FINISH);
});
