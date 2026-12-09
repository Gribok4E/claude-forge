'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const evidence = require('../scripts/lib/evidence');
const store = require('../scripts/lib/store');
const { makeToy, resultFiles } = require('./fixtures/05-build-verify/toy');

const CONTRACT = 'sha256:c1';
const BASELINE = 'sha256:b1';

function withToy(options, fn) {
  const toy = makeToy(options);
  try {
    return fn(toy, toy.ctx);
  } finally {
    toy.cleanup();
  }
}

function finished(ctx, fields, change) {
  const run = evidence.newRun(ctx, Object.assign({ kind: 'milestone', scope: 'milestone', milestone: 'M1', contract: CONTRACT, baseline: BASELINE }, fields));
  run.record.status = 'green';
  if (change) change(run.record, run);
  run.finish();
  return run;
}

test('evidence: run ids count up and the first record is written at once', () => withToy({ plan: false }, (toy, ctx) => {
  const a = evidence.newRun(ctx, { kind: 'task-check', scope: 'task', task: 'T-001' });
  const b = evidence.newRun(ctx, { kind: 'milestone', scope: 'milestone', milestone: 'M2', contract: CONTRACT, baseline: BASELINE, clean: false });
  assert.deepStrictEqual([a.run, b.run], ['r-0001', 'r-0002']);
  assert.strictEqual(a.logFile, path.join(ctx.feature.paths.evidence, 'r-0001.log'));
  assert.strictEqual(a.dir, path.join(ctx.feature.paths.evidence, 'r-0001'));

  const first = evidence.read(ctx, 'r-0002');
  assert.strictEqual(first.status, 'running');
  assert.strictEqual(first.finished, false);
  assert.strictEqual(first.kind, 'milestone');
  assert.strictEqual(first.milestone, 2);
  assert.strictEqual(first.task, null);
  assert.strictEqual(first.tree, ctx.live.tree());
  assert.match(first.tree, /^[0-9a-f]{40}$/);
  assert.match(first.head, /^[0-9a-f]{7}$/);
  assert.strictEqual(first.forge, ctx.version);
  assert.strictEqual(first.contract, CONTRACT);
  assert.strictEqual(first.baseline, BASELINE);
  assert.strictEqual(first.seq, store.lastEvent(ctx, null).seq);
  assert.deepStrictEqual([first.steps, first.ids, first.flaky, first.tightened, first.notVerified], [[], {}, [], [], []]);
  assert.strictEqual(evidence.read(ctx, 'r-0001').task, 'T-001');

  const dir = b.resultsDir('6 e2e/run');
  assert.ok(fs.statSync(dir).isDirectory());
  assert.strictEqual(path.dirname(dir), b.dir);
  assert.strictEqual(fs.readdirSync(dir).length, 0);
  assert.ok(!fs.existsSync(path.join(ctx.feature.paths.evidence, 'r.lock')));
}));

test('evidence: bad kind, bad scope, no feature', () => withToy({ plan: false }, (toy, ctx) => {
  assert.throws(() => evidence.newRun(ctx, { kind: 'other', scope: 'task' }), { code: 'EKIND' });
  assert.throws(() => evidence.newRun(ctx, { kind: 'final', scope: 'all' }), { code: 'ESCOPE' });
  assert.throws(() => evidence.list({ feature: null }), { code: 'ENOFEATURE' });
  assert.strictEqual(evidence.read(ctx, 'r-0001'), null);
  assert.strictEqual(evidence.read(ctx, '../control'), null);
  assert.deepStrictEqual(evidence.list(ctx), []);
}));

test('evidence: a record is saved while it runs and never edited after finish', () => withToy({ plan: false }, (toy, ctx) => {
  const run = evidence.newRun(ctx, { kind: 'milestone', scope: 'milestone', milestone: 1 });
  run.record.steps.push({ id: 'state', owner: '05', status: 'green', seconds: 0 });
  run.save();
  assert.strictEqual(evidence.read(ctx, run.run).steps.length, 1);
  assert.strictEqual(evidence.read(ctx, run.run).finished, false);

  run.record.status = 'red';
  const done = run.finish();
  assert.strictEqual(done.finished, true);
  assert.strictEqual(done.treeEnd, done.tree);
  assert.ok(done.seconds >= 0);
  const stored = evidence.read(ctx, run.run);
  assert.strictEqual(stored.status, 'red');

  run.record.status = 'green';
  assert.throws(() => run.save(), { code: 'EFINISHED' });
  assert.throws(() => run.finish(), { code: 'EFINISHED' });
  assert.strictEqual(evidence.read(ctx, run.run).status, 'red');
  assert.deepStrictEqual(fs.readdirSync(ctx.feature.paths.evidence).filter((name) => name.includes('.tmp')), []);

  const killed = evidence.newRun(ctx, { kind: 'final', scope: 'final' });
  assert.strictEqual(killed.finish().status, 'error', 'a run that never got a verdict ends as error');
}));

test('evidence: list is newest first and filters', () => withToy({ plan: false }, (toy, ctx) => {
  finished(ctx, { milestone: 'M1' });
  finished(ctx, { milestone: 'M2' });
  finished(ctx, { kind: 'task-check', scope: 'task', task: 'T-001', milestone: undefined });
  finished(ctx, { kind: 'final', scope: 'final', milestone: undefined, tree: 'other-tree' });
  evidence.newRun(ctx, { kind: 'milestone', scope: 'milestone', milestone: 'M2' });
  fs.writeFileSync(path.join(ctx.feature.paths.evidence, 'r-0099.json'), '{ broken');
  fs.writeFileSync(path.join(ctx.feature.paths.evidence, 'coldstart-1.json'), '{}');

  const runs = (filter) => evidence.list(ctx, filter).map((record) => record.run);
  assert.deepStrictEqual(runs(), ['r-0005', 'r-0004', 'r-0003', 'r-0002', 'r-0001']);
  assert.deepStrictEqual(runs({ scope: 'milestone' }), ['r-0005', 'r-0002', 'r-0001']);
  assert.deepStrictEqual(runs({ scope: 'milestone', milestone: 'M2' }), ['r-0005', 'r-0002']);
  assert.deepStrictEqual(runs({ scope: 'milestone', milestone: 2, finished: true }), ['r-0002']);
  assert.deepStrictEqual(runs({ kind: 'task-check' }), ['r-0003']);
  assert.deepStrictEqual(runs({ task: 'T-001' }), ['r-0003']);
  assert.deepStrictEqual(runs({ tree: 'other-tree' }), ['r-0004']);
  assert.deepStrictEqual(runs({ tree: ctx.live.tree(), scope: 'final' }), []);
}));

test('evidence: reuse needs the same tree, contract, baseline, version', () => withToy({ plan: false }, (toy, ctx) => {
  const tree = ctx.live.tree();
  const good = finished(ctx, {});
  const want = { scope: 'milestone', milestone: 'M1', tree, contract: CONTRACT, baseline: BASELINE };
  assert.strictEqual(evidence.findGreen(ctx, want).run, good.run);

  assert.strictEqual(evidence.findGreen(ctx, Object.assign({}, want, { tree: 'f'.repeat(40) })), null);
  assert.strictEqual(evidence.findGreen(ctx, Object.assign({}, want, { contract: 'sha256:c2' })), null);
  assert.strictEqual(evidence.findGreen(ctx, Object.assign({}, want, { baseline: 'sha256:b2' })), null);
  assert.strictEqual(evidence.findGreen(ctx, Object.assign({}, want, { baseline: undefined })), null);
  assert.strictEqual(evidence.findGreen(ctx, Object.assign({}, want, { milestone: 'M2' })), null);
  assert.strictEqual(evidence.findGreen(ctx, Object.assign({}, want, { scope: 'final', milestone: undefined })), null);

  const newer = Object.assign(Object.create(ctx), { version: '9.9.9' });
  assert.strictEqual(evidence.findGreen(newer, want), null);

  toy.repo.write('src/value.txt', 'changed\n');
  ctx.forget();
  assert.notStrictEqual(ctx.live.tree(), tree);
  assert.strictEqual(evidence.findGreen(ctx, Object.assign({}, want, { tree: ctx.live.tree() })), null);
}));

test('evidence: only a green, finished record is reused', () => withToy({ plan: false }, (toy, ctx) => {
  const tree = ctx.live.tree();
  const want = { scope: 'milestone', milestone: 1, tree, contract: CONTRACT, baseline: BASELINE };
  for (const status of ['red', 'mixed', 'invalid', 'error']) finished(ctx, {}, (record) => { record.status = status; });
  const open = evidence.newRun(ctx, { kind: 'milestone', scope: 'milestone', milestone: 1, contract: CONTRACT, baseline: BASELINE });
  open.record.status = 'green';
  open.save();
  assert.strictEqual(evidence.findGreen(ctx, want), null);
  open.finish();
  assert.strictEqual(evidence.findGreen(ctx, want).run, open.run);
}));

test('evidence: a stale record is not reused', () => withToy({ plan: false }, (toy, ctx) => {
  const tree = ctx.live.tree();
  const m1 = finished(ctx, { milestone: 'M1' });
  const m2 = finished(ctx, { milestone: 'M2' });
  const task = finished(ctx, { kind: 'task-green', scope: 'task', task: 'T-001', milestone: undefined });
  const final = finished(ctx, { kind: 'final', scope: 'final', milestone: undefined });
  const want = (milestone) => ({ scope: 'milestone', milestone, tree, contract: CONTRACT, baseline: BASELINE });
  const stale = (run) => evidence.isStale(ctx, evidence.read(ctx, run.run));

  const marked = evidence.markStale(ctx, { milestones: ['M2'], tasks: ['T-001'], reason: 'change C-001' });
  assert.ok(marked.seq > 0);
  const event = store.lastEvent(ctx, 'evidence.staled');
  assert.deepStrictEqual(event.data, { tasks: ['T-001'], milestones: [2], reason: 'change C-001' });
  assert.deepStrictEqual([stale(m1), stale(m2), stale(task), stale(final)], [false, true, true, false]);
  assert.strictEqual(evidence.findGreen(ctx, want('M2')), null);
  assert.strictEqual(evidence.findGreen(ctx, want('M1')).run, m1.run);

  const again = finished(ctx, { milestone: 'M2' });
  assert.strictEqual(stale(again), false, 'a record made after the event is fresh');
  assert.strictEqual(evidence.findGreen(ctx, want('M2')).run, again.run);

  ctx.append('rework.started', { milestone: 1, reason: 'step 4 shows the old total', count: 1 });
  assert.strictEqual(stale(m1), true);
  assert.strictEqual(evidence.findGreen(ctx, want('M1')), null);
  assert.strictEqual(stale(final), false);

  evidence.markStale(ctx, { final: true, reason: 'a fix after the review' });
  assert.strictEqual(store.lastEvent(ctx, 'evidence.staled').data.final, true);
  assert.strictEqual(stale(final), true);
  ctx.append('rework.started', { milestone: 'finish', reason: 'r', count: 1 });
  assert.strictEqual(evidence.isStale(ctx, null), false);
}));

test('evidence: resume skips green steps only', () => withToy({ plan: false }, (toy, ctx) => {
  const tree = ctx.live.tree();
  const want = { scope: 'milestone', milestone: 'M1', tree, contract: CONTRACT, baseline: BASELINE };
  assert.deepStrictEqual(evidence.resumeSteps(ctx, want), { from: null, skip: [] });

  const killed = evidence.newRun(ctx, { kind: 'milestone', scope: 'milestone', milestone: 'M1', contract: CONTRACT, baseline: BASELINE });
  killed.record.steps = [
    { id: 'state', status: 'green' }, { id: 'frozen', status: 'green' }, { id: 'check', status: 'red' }, { id: 'down', status: 'green' }, { id: 'trace', status: 'not-run' },
  ];
  killed.save();
  assert.deepStrictEqual(evidence.resumeSteps(ctx, want), { from: killed.run, skip: ['state', 'frozen'] });
  assert.deepStrictEqual(evidence.resumeSteps(ctx, Object.assign({}, want, { tree: 'x' })).skip, []);
  assert.deepStrictEqual(evidence.resumeSteps(ctx, Object.assign({}, want, { contract: 'sha256:c2' })).skip, []);
  assert.deepStrictEqual(evidence.resumeSteps(ctx, Object.assign({}, want, { milestone: 'M2' })).skip, []);

  killed.record.status = 'red';
  killed.finish();
  assert.deepStrictEqual(evidence.resumeSteps(ctx, want), { from: null, skip: [] }, 'a finished red run is run again in full');

  const broke = finished(ctx, {}, (record) => {
    record.status = 'error';
    record.steps = [{ id: 'state', status: 'green' }, { id: 'check', status: 'error' }];
  });
  assert.deepStrictEqual(evidence.resumeSteps(ctx, want), { from: broke.run, skip: ['state'] });
  evidence.markStale(ctx, { milestones: [1], reason: 'rework' });
  assert.deepStrictEqual(evidence.resumeSteps(ctx, want).skip, []);
}));

test('evidence: acStatus joins IDs with both spellings', () => withToy({}, (toy, ctx) => {
  const none = evidence.acStatus(ctx, { upTo: 'all' });
  assert.deepStrictEqual(none.map((row) => [row.ac, row.milestone, row.level, row.state]), [
    ['AC-001.1', 'M1', 'unit', 'no-test'], ['AC-001.2', 'M1', 'unit', 'no-test'], ['AC-002.1', 'M1', 'manual', 'manual'],
    ['AC-003.1', 'M2', 'e2e', 'no-test'], ['AC-004.1', 'M2', 'nv', 'nv'],
  ]);
  assert.deepStrictEqual(evidence.counts(none), { automatedGreen: 0, manual: 1, nv: 1, withoutProof: 3, deferred: 0 });

  const run = finished(ctx, { milestone: 'M2' }, (record) => {
    record.ids = {
      'AC-001.1': [{ test: 'toy :: AC-001.1 the value is stored', status: 'passed', step: 'check' }],
      'AC-001.2': [{ test: 'toy :: AC_001_2 the value is read', status: 'passed', step: 'check' }, { test: 'toy :: AC-001.2 again', status: 'skipped', step: 'check' }],
      'AC-002.1': [{ test: 'toy :: AC-002.1 a test for a manual row', status: 'failed', step: 'check' }],
      'AC-003.1': [{ test: 'e2e :: AC-003.1 export', status: 'failed', step: 'e2e' }],
    };
  });
  const rows = evidence.acStatus(ctx, { upTo: 'all' });
  assert.deepStrictEqual(rows.map((row) => row.state), ['green', 'red', 'manual', 'red', 'nv']);
  assert.deepStrictEqual(rows[0].tests, [{ test: 'toy :: AC-001.1 the value is stored', status: 'passed', run: run.run }]);
  assert.deepStrictEqual([rows[2].mark, rows[2].tests, rows[4].mark, rows[0].mark], ['manual', [], 'nv', null]);
  assert.deepStrictEqual(evidence.counts(rows), { automatedGreen: 1, manual: 1, nv: 1, withoutProof: 2, deferred: 0 });

  assert.deepStrictEqual(evidence.acStatus(ctx, { upTo: 'M1' }).map((row) => row.ac), ['AC-001.1', 'AC-001.2', 'AC-002.1']);
  assert.deepStrictEqual(evidence.acStatus(ctx, { upTo: 1 }).length, 3);
  assert.deepStrictEqual(evidence.acStatus(ctx, { upTo: 'M2' }).length, 5);
  assert.deepStrictEqual(evidence.acStatus(ctx).length, 5);

  assert.deepStrictEqual(evidence.formatTrace(rows), [
    'AC-001.2  M1  unit  red      toy :: AC-001.2 again skipped (r-0001)',
    'AC-003.1  M2  e2e   red      e2e :: AC-003.1 export (r-0001)',
    'ACs: 1 automated green, 1 manual, 1 not verifiable here, 2 without proof',
  ]);
  assert.deepStrictEqual(evidence.formatTrace(none).slice(0, 1), ['AC-001.1  M1  unit  no-test  no test name carries this ID']);
  assert.deepStrictEqual(evidence.formatTrace([]), ['ACs: 0 automated green, 0 manual, 0 not verifiable here, 0 without proof']);
}));

test('evidence: acStatus reads only a record of the current code tree, and never a task record', () => withToy({}, (toy, ctx) => {
  const ids = { 'AC-001.1': [{ test: 'toy :: AC-001.1 the value is stored', status: 'passed', step: 'check' }] };
  finished(ctx, { milestone: 'M1' }, (record) => { record.ids = ids; });
  assert.strictEqual(evidence.acStatus(ctx, { upTo: 'M1' })[0].state, 'green');

  toy.repo.write('src/value.txt', 'new code\n');
  ctx.forget();
  assert.strictEqual(evidence.acStatus(ctx, { upTo: 'M1' })[0].state, 'no-test');

  finished(ctx, { kind: 'task-green', scope: 'task', task: 'T-001', milestone: undefined }, (record) => { record.ids = ids; });
  assert.strictEqual(evidence.acStatus(ctx, { upTo: 'M1' })[0].state, 'no-test');

  finished(ctx, { kind: 'final', scope: 'final', milestone: undefined }, (record) => { record.ids = ids; });
  assert.strictEqual(evidence.acStatus(ctx, { upTo: 'M1' })[0].state, 'green');
}));

test('evidence: a rule row belongs to the lowest milestone of the cards and ACs that name its rule; M1 does not want the rules of M2', (t) => {
  const rules = require('../scripts/lib/rules');
  t.mock.method(rules, 'requiredIds', () => ['BR-009.1', 'BR-009.2', 'BR-010.1', 'BR-011.1', 'BR-012.1']);
  const { PLAN } = require('./fixtures/05-build-verify/toy');
  const plan = PLAN + '\n### T-002 Export the value\n\n- milestone: M2\n- covers: AC-003.1\n- rules: BR-009, BR-012\n- files: src/**\n\n### T-003 Read early\n\n- milestone: M1\n- covers: AC-001.2\n- rules: BR-012\n- files: src/**\n';
  withToy({ plan }, (toy, ctx) => {
    toy.repo.write(`docs/${ctx.feature.name}/spec.md`, '# Spec\n\n## Requirements\n\n### R-003 Export\n\n- AC-003.1: Given a value, when exported, then BR-010 holds.\n');
    const rows = evidence.acStatus(ctx, { upTo: 'all' }).filter((row) => row.level === 'rule');
    assert.deepStrictEqual(rows.map((row) => [row.ac, row.milestone]), [
      ['BR-009.1', 'M2'], ['BR-009.2', 'M2'], ['BR-010.1', 'M2'], ['BR-011.1', null], ['BR-012.1', 'M1'],
    ]);
    const m1 = evidence.acStatus(ctx, { upTo: 'M1' }).map((row) => row.ac);
    assert.deepStrictEqual(m1.filter((id) => id.startsWith('BR-')), ['BR-011.1', 'BR-012.1'], 'a rule no card names stays wanted at every milestone');
    assert.strictEqual(evidence.acStatus(ctx, { upTo: 'M2' }).filter((row) => row.level === 'rule').length, 5);
  });
});

test('evidence: a rule named by cards of M1 and M2 is deferred at M1 for rows without a test; tested rows still count; trace names a card edit it does not read', (t) => {
  const rules = require('../scripts/lib/rules');
  t.mock.method(rules, 'requiredIds', () => ['BR-012.1', 'BR-012.2']);
  const { PLAN } = require('./fixtures/05-build-verify/toy');
  const plan = PLAN + '\n### T-002 Export the value\n\n- milestone: M2\n- covers: AC-003.1\n- rules: BR-012\n- files: src/**\n\n### T-003 Read early\n\n- milestone: M1\n- covers: AC-001.2\n- rules: BR-012\n- files: src/**\n';
  withToy({ plan }, (toy, ctx) => {
    assert.deepStrictEqual(evidence.ruleMilestones(ctx, {}).get('BR-012'), { first: 'M1', last: 'M2' });
    const rule = (upTo) => evidence.acStatus(ctx, { upTo }).filter((row) => row.level === 'rule').map((row) => [row.ac, row.state]);
    assert.deepStrictEqual(rule('M1'), [['BR-012.1', 'deferred'], ['BR-012.2', 'deferred']], 'M2 may still prove the rows');
    assert.deepStrictEqual(rule('M2'), [['BR-012.1', 'no-test'], ['BR-012.2', 'no-test']]);
    assert.deepStrictEqual(rule('all'), [['BR-012.1', 'no-test'], ['BR-012.2', 'no-test']]);
    finished(ctx, {}, (record) => { record.ids = { 'BR-012.1': [{ test: 'toy :: BR-012.1 the unit name', status: 'failed', step: 'check' }] }; });
    const m1 = evidence.acStatus(ctx, { upTo: 'M1' });
    assert.deepStrictEqual(rule('M1'), [['BR-012.1', 'red'], ['BR-012.2', 'deferred']], 'a row with a test is checked at M1');
    assert.match(evidence.formatTrace(m1).pop(), /without proof, 1 rule rows wait for a later milestone$/);
    assert.strictEqual(evidence.counts(m1).deferred, 1);
    assert.strictEqual(evidence.planNote(ctx), null);
    toy.repo.write(`docs/${ctx.feature.name}/plan.md`, plan.replace('- rules: BR-012\n- files: src/**\n\n### T-003', '- rules: BR-013\n- files: src/**\n\n### T-003'));
    assert.match(String(evidence.planNote(ctx)), /^trace reads the "rules:" lines of the approved plan\. The working plan\.md differs for T-002: /);
  });
});

test('evidence: acStatus without an approved plan is ENOPLAN', () => withToy({ plan: false }, (toy, ctx) => {
  assert.throws(() => evidence.acStatus(ctx, { upTo: 'all' }), { code: 'ENOPLAN' });
}));

test('evidence: testPassed reads the result files kept in the run folder', () => withToy({ plan: false }, (toy, ctx) => {
  assert.strictEqual(evidence.testPassed(ctx, 'AC-001.1 adds two numbers'), false);
  const outside = path.join(toy.repo.root, 'TestResults');
  fs.mkdirSync(outside);
  fs.copyFileSync(resultFiles('trx-v1')[0].path, path.join(outside, 'forge.trx'));
  const run = finished(ctx, {}, (record, handle) => {
    const own = path.join(handle.resultsDir('check'), 'own.trx');
    fs.copyFileSync(resultFiles('trx-v2')[0].path, own);
    const kept = handle.keep('check', [{ path: path.join(outside, 'forge.trx'), format: 'trx' }, own]);
    assert.strictEqual(kept.length, 2);
    assert.ok(kept.every((file) => file.startsWith(handle.dir + path.sep)));
  });
  assert.deepStrictEqual(fs.readdirSync(path.join(run.dir, 'check')).sort(), ['01-forge.trx', 'own.trx']);
  fs.rmSync(outside, { recursive: true });

  assert.strictEqual(evidence.testPassed(ctx, 'AC-001.1 adds two numbers'), true);
  assert.strictEqual(evidence.testPassed(ctx, 'Tests.A.InvoiceTests :: AC-001.1 adds two numbers'), true);
  assert.strictEqual(evidence.testPassed(ctx, 'Tests.A.InvoiceTests.AC-001.1 adds two numbers'), true);
  assert.strictEqual(evidence.testPassed(ctx, 'AC-005.1 second project passes'), true);
  assert.strictEqual(evidence.testPassed(ctx, 'AC-001.2 rejects a negative amount <b> & "q"'), false);
  assert.strictEqual(evidence.testPassed(ctx, 'AC-002.1 skipped by attribute'), false);
  assert.strictEqual(evidence.testPassed(ctx, 'no such test'), false);
  assert.strictEqual(evidence.testPassed(ctx, ''), false);

  evidence.markStale(ctx, { milestones: [1], reason: 'rework' });
  assert.strictEqual(evidence.testPassed(ctx, 'AC-001.1 adds two numbers'), false);
}));

test('evidence: milestoneNumber', () => {
  assert.deepStrictEqual(['M2', 'm10', 3, '4', 'finish', null, undefined, '', 'x'].map(evidence.milestoneNumber), [2, 10, 3, 4, 'finish', null, null, null, null]);
});

test('evidence: two processes never get the same run id', async () => {
  const toy = makeToy({ plan: false });
  try {
    const { spawn } = require('node:child_process');
    const script = `
      const { createCtx } = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'ctx.js'))});
      const evidence = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'evidence.js'))});
      const ctx = createCtx({ cwd: process.argv[1], origin: 'test', command: 'test', env: JSON.parse(process.argv[2]), stream: { write() { return true; } } });
      const ids = [];
      for (let i = 0; i < 5; i++) ids.push(evidence.newRun(ctx, { kind: 'task-check', scope: 'task', task: 'T-001', tree: 't' }).run);
      console.log(ids.join(','));
    `;
    const env = JSON.stringify({ FORGE_HOME: path.join(toy.repo.root, 'forge-home'), CLAUDE_CODE_SESSION_ID: 'test-session-0001' });
    const one = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, toy.top, env], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('close', (code) => (code === 0 ? resolve(out.trim().split(',')) : reject(new Error(err))));
    });
    const all = (await Promise.all([one(), one(), one()])).flat();
    assert.strictEqual(all.length, 15);
    assert.strictEqual(new Set(all).size, 15);
    assert.strictEqual(evidence.list(toy.ctx).length, 15);
  } finally {
    toy.cleanup();
  }
});
