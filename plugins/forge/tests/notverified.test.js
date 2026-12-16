'use strict';
const test = require('node:test');
const assert = require('node:assert');
const evidence = require('../scripts/lib/evidence');
const notverified = require('../scripts/lib/notverified');
const store = require('../scripts/lib/store');
const { makeToy } = require('./fixtures/05-build-verify/toy');

const NONE = { baseline: null, signals: null, donelist: null };

function withToy(options, fn) {
  const toy = makeToy(options);
  try {
    return fn(toy, toy.ctx);
  } finally {
    toy.cleanup();
  }
}

function record(ctx, fields, change) {
  const run = evidence.newRun(ctx, Object.assign({ kind: 'milestone', scope: 'milestone', milestone: 'M1' }, fields));
  run.record.status = 'green';
  change(run.record);
  run.finish();
  return run;
}

test('notverified: the fixed lines are always there', () => withToy({ plan: false }, (toy, ctx) => {
  const list = notverified.list(ctx, { modules: NONE });
  assert.deepStrictEqual(list.map((item) => item.text), [
    'The CI run: forge does not push.',
    'A clean machine: caches of this machine were warm.',
    'Other operating systems than this one.',
  ]);
  assert.ok(list.every((item) => item.source === 'fixed' && item.check === null && Array.isArray(item.ids)));
  assert.deepStrictEqual(notverified.FIXED, list.map((item) => item.text));
  assert.strictEqual(notverified.list(ctx).filter((item) => item.source === 'fixed').length, 3, 'with the real modules of this stage');
  assert.throws(() => notverified.list({ feature: null }), { code: 'ENOFEATURE' });
}));

test('notverified: fixed lines and each source', () => withToy({}, (toy, ctx) => {
  record(ctx, { milestone: 'M1' }, (r) => {
    r.steps = [
      { id: 'state', status: 'green' },
      { id: 'stacklint', status: 'skipped', notVerified: ['stacklint is not installed'] },
      { id: 'check', status: 'green', notVerified: ['the export of 50,000 rows was not measured'] },
    ];
    r.flaky = ['old :: this record is replaced'];
  });
  record(ctx, { milestone: 'M1' }, (r) => {
    r.steps = [
      { id: 'state', status: 'green' },
      { id: 'stacklint', status: 'skipped', notVerified: ['stacklint is not installed'] },
      { id: 'coverage', status: 'skipped', notVerified: ['coverage is not installed', 'stacklint is not installed'] },
    ];
    r.flaky = ['e2e :: AC-003.1 export'];
    r.notVerified = ['the verify budget was used up'];
  });
  record(ctx, { kind: 'final', scope: 'final', milestone: undefined }, (r) => {
    r.steps = [{ id: 'coldstart', status: 'skipped', notVerified: ['clean machine (tool caches are reused)', 'other operating systems'] }];
    r.flaky = ['e2e :: AC-003.1 export', 'a :: b'];
  });
  record(ctx, { kind: 'task-check', scope: 'task', task: 'T-001', milestone: undefined }, (r) => {
    r.steps = [{ id: 'check', status: 'skipped', notVerified: ['a task record is not read'] }];
  });
  const open = evidence.newRun(ctx, { kind: 'milestone', scope: 'milestone', milestone: 'M2' });
  open.record.steps = [{ id: 'x', status: 'skipped' }];
  open.save();

  notverified.add(ctx, '  the export of 50,000 rows\n was not measured  ', 'AC-003.1, AC-004.1');
  notverified.add(ctx, 'mail delivery was not checked', ['AC-001.2']);

  const calls = [];
  const modules = {
    baseline: { read: () => ({ kind: 'run', failed: ['Old.Tests.fails since 2020'], skipped: ['Old.Tests.skipped'], cannotRun: ['tests/Slow'] }) },
    signals: { notVerifiedEntries: (c) => { calls.push(c === ctx); return ['Production telemetry backend, sampling and alert delivery.', 'Other operating systems than this one.', 'clean machine (tool caches are reused)', 'other operating systems', '']; } },
    donelist: {
      load: () => [{ key: 'cold-start', title: 'One command starts the whole product' }, { key: 'ac-tests', title: 'Every AC has a test' }],
      itemsFor: (list, options) => { calls.push(options.tier); return list.map((item) => ({ item, mode: 'yes' })); },
      proofState: (item) => (item.key === 'cold-start' ? 'not-verified' : 'open'),
    },
  };
  const list = notverified.list(ctx, { modules });
  assert.deepStrictEqual(calls, [true, 'M']);
  assert.deepStrictEqual(list.map((item) => `${item.source}|${item.text}`), [
    'mark|AC-002.1 has no automated test: it is checked by hand.',
    'mark|AC-004.1 cannot be verified on this machine.',
    'skipped-step|M1: the step "stacklint" did not run (r-0002).',
    'skipped-step|M1: the step "coverage" did not run (r-0002).',
    'skipped-step|final: the step "coldstart" did not run (r-0003).',
    'flaky|Flaky test (failed, then passed on the same code): a :: b',
    'flaky|Flaky test (failed, then passed on the same code): e2e :: AC-003.1 export',
    'baseline|Known failing test of the baseline: Old.Tests.fails since 2020',
    'baseline|Could not run at the baseline: tests/Slow',
    'step|stacklint is not installed',
    'step|coverage is not installed',
    'step|the verify budget was used up',
    'area|Production telemetry backend, sampling and alert delivery.',
    'done|Done list "cold-start": One command starts the whole product.',
    'note|the export of 50,000 rows was not measured',
    'note|mail delivery was not checked',
    'fixed|The CI run: forge does not push.',
    'fixed|A clean machine: caches of this machine were warm.',
    'fixed|Other operating systems than this one.',
  ]);
  const order = list.map((item) => notverified.SOURCES.indexOf(item.source));
  assert.deepStrictEqual(order, order.slice().sort((a, b) => a - b));
  assert.deepStrictEqual(list[0].ids, ['AC-002.1']);
  assert.strictEqual(list[0].check, 'docs/toy/test-guide.md');
  assert.strictEqual(list[1].check, null);
  assert.deepStrictEqual(list.find((item) => item.source === 'note').ids, ['AC-003.1', 'AC-004.1']);
}));

test('notverified: a provider that throws or is not installed leaves the list whole', () => withToy({ plan: false }, (toy, ctx) => {
  const boom = () => { throw new Error('boom'); };
  const modules = { baseline: { read: boom }, signals: { notVerifiedEntries: boom }, donelist: { load: boom, itemsFor: boom, proofState: boom } };
  assert.strictEqual(notverified.list(ctx, { modules }).length, 3);
  assert.strictEqual(notverified.list(ctx, { modules: { baseline: {}, signals: {}, donelist: null } }).length, 3);
  assert.strictEqual(notverified.list(ctx, { modules: { signals: { notVerifiedEntries: () => 'not a list' } } }).filter((item) => item.source === 'area').length, 0);
}));

test('notverified: long lists are cut with a count', () => withToy({ plan: false }, (toy, ctx) => {
  const failed = [];
  for (let i = 0; i < 25; i++) failed.push(`Old.Tests.case ${String(i).padStart(2, '0')}`);
  const list = notverified.list(ctx, { modules: Object.assign({}, NONE, { baseline: { read: () => ({ failed, cannotRun: [] }) } }) });
  const base = list.filter((item) => item.source === 'baseline');
  assert.strictEqual(base.length, 21);
  assert.strictEqual(base[20].text, '5 more known failing tests');
}));

test('notverified: add appends an event, and nothing removes a line', () => withToy({ plan: false }, (toy, ctx) => {
  const { seq } = notverified.add(ctx, 'the export was not measured', ['AC-014.5']);
  const event = store.lastEvent(ctx, 'notverified.added');
  assert.strictEqual(event.seq, seq);
  assert.deepStrictEqual(event.data, { text: 'the export was not measured', ids: ['AC-014.5'] });
  notverified.add(ctx, 'x'.repeat(1000));
  assert.strictEqual(store.lastEvent(ctx, 'notverified.added').data.text.length, 300);
  assert.deepStrictEqual(store.lastEvent(ctx, 'notverified.added').data.ids, []);
  for (const empty of ['', '   ', null, undefined]) {
    assert.throws(() => notverified.add(ctx, empty), (err) => err.code === 'EREFUSED' && err.message === 'the not-verified text is empty');
  }
  assert.strictEqual(store.events(ctx, { type: 'notverified.added' }).length, 2);
  assert.deepStrictEqual(Object.keys(notverified).sort(), ['FIXED', 'SOURCES', 'add', 'list']);
}));

test('notverified: a skipped step is one line with its milestones, runs, reason and topic; other facts of the step stay', () => withToy({ plan: false }, (toy, ctx) => {
  const observe = { id: 'observe', status: 'skipped', notVerified: ['signals in the tap (the stack is not up)', 'the step "observe" did not measure: signals observe: the stack is not up, so there is no tap. Not verified.'] };
  const drill = (why) => ({ id: 'drill', status: 'skipped', notVerified: [`drill: signals drill: ${why}`] });
  record(ctx, { milestone: 'M1' }, (r) => {
    r.steps = [observe, drill('not for a library.')];
    r.notVerified = observe.notVerified.concat('the verify budget was used up');
  });
  record(ctx, { kind: 'final', scope: 'final', milestone: undefined }, (r) => {
    r.steps = [observe, drill('no stack'), { id: 'guide', status: 'skipped', notVerified: ['the step "guide" did not measure'] },
      { id: 'coldstart', status: 'skipped', notVerified: ['git submodules and LFS files in the clean clone', 'the step "coldstart" did not measure: no launcher'] }];
  });
  const modules = Object.assign({}, NONE, { signals: { notVerifiedEntries: () => ['git submodules and LFS files in the clean clone', 'signals in the tap (signals observe was skipped)', 'health drill (signals drill was skipped)', 'alerts (signals trace was skipped)'] } });
  assert.deepStrictEqual(notverified.list(ctx, { modules }).map((item) => item.text).slice(0, -3), [
    'M1, final: the step "observe" did not run (r-0001, r-0002): signals observe: the stack is not up, so there is no tap. Not checked by it: signals in the tap (the stack is not up).',
    'M1, final: the step "drill" did not run (r-0001, r-0002): signals drill: not for a library; signals drill: no stack. Not checked by it: health drill.',
    'final: the step "guide" did not run (r-0002).',
    'final: the step "coldstart" did not run (r-0002): no launcher.',
    'the verify budget was used up',
    'git submodules and LFS files in the clean clone',
    'alerts (signals trace was skipped)',
  ]);
}));

test('notverified: a step that ran keeps its own lines, also next to an area line about a skip', () => withToy({ plan: false }, (toy, ctx) => {
  record(ctx, { milestone: 'M1' }, (r) => {
    r.steps = [{ id: 'observe', status: 'green', notVerified: ['signals in the tap (only stdout)', 'observe: one signal was late'] }];
  });
  const modules = Object.assign({}, NONE, { signals: { notVerifiedEntries: () => ['signals in the tap (signals observe was skipped)'] } });
  assert.deepStrictEqual(notverified.list(ctx, { modules }).map((item) => item.text).slice(0, -3), ['signals in the tap (only stdout)', 'observe: one signal was late', 'signals in the tap (signals observe was skipped)']);
}));
