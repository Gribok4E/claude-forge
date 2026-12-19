'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loop = require('./fixtures/05b-task-loop/loop');
const taskloop = require('../scripts/lib/taskloop');
const evidence = require('../scripts/lib/evidence');
const store = require('../scripts/lib/store');

const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const CASES_2 = 'AC-001.1 stores the value | src/value.txt | new\nAC_001_2 refuses an empty text | src/refuse.txt | yes\n';

function make(options) {
  const toy = loop.makeLoop(options);
  toys.push(toy);
  return toy;
}

/** A toy where T-001 is done and T-002 is started. */
async function startedSecond(options) {
  const toy = make(options);
  taskloop.start(toy.ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(toy.ctx, 'T-001');
  toy.commit('T-001 contracts');
  loop.heldFixture(toy.ctx, 1);
  taskloop.start(toy.ctx, 'T-002');
  return toy;
}

/** A toy where T-002 has its red record. */
async function redSecond(options) {
  const toy = await startedSecond(options);
  toy.write('tests/value.cases', CASES_2);
  await taskloop.red(toy.ctx, 'T-002');
  return toy;
}

function writeCode(toy) {
  toy.write('src/value.txt', 'new\n');
  toy.write('src/refuse.txt', 'yes\n');
}

async function message(fn) {
  const err = await loop.refusalOf(fn);
  assert.ok(err, 'the call must be refused');
  assert.ok(['EREFUSED', 'ENOTASK', 'ENOPLAN'].includes(err.code), `${err.code}: ${err.stack}`);
  return err.message;
}

function typesOf(ctx) {
  return store.events(ctx, { type: taskloop.EVENT_TYPES }).map((event) => event.type);
}

test('globMatch: **, *, ?, a trailing slash, no case, a bare name', () => {
  assert.ok(taskloop.globMatch('src/Api/Invoice.cs', ['src/**']));
  assert.ok(taskloop.globMatch('src/api/invoice.cs', ['SRC/API/*.CS']));
  assert.ok(taskloop.globMatch('src/a/b/c.txt', ['src/']));
  assert.ok(taskloop.globMatch('a/b/x1.txt', ['a/b/x?.txt']));
  assert.ok(taskloop.globMatch('deep/down/README.md', ['README.md']));
  assert.ok(!taskloop.globMatch('src/a/b.cs', ['src/*.cs']));
  assert.ok(!taskloop.globMatch('lib/a.cs', ['src/**']));
  assert.ok(!taskloop.globMatch('src/a.cs', []));
});

test('testFiles: the test entries of the "files" line, else the default list', () => {
  const changed = ['src/a.cs', 'spec/a_check.rb', 'tests/Api/InvoiceTests.cs', 'web/src/a.test.ts', 'tools/test_a.py'];
  assert.deepStrictEqual(taskloop.testFiles({ tests: 'the totals of an invoice' }, changed), ['tests/Api/InvoiceTests.cs', 'web/src/a.test.ts', 'tools/test_a.py']);
  assert.deepStrictEqual(taskloop.testFiles({ files: ['src/**', 'web/src/*.test.ts'] }, changed), ['web/src/a.test.ts']);
  assert.deepStrictEqual(taskloop.testFiles({ files: ['spec/**'] }, changed), ['tests/Api/InvoiceTests.cs', 'web/src/a.test.ts', 'tools/test_a.py'], 'spec/** is no test pattern');
  assert.deepStrictEqual(taskloop.testFiles({ tests: null }, ['src/a.cs']), []);
});

test('fold: states, frozen entries, the failure count, retry, reopen and stale', () => {
  const e = (type, data, head) => ({ type, data, head: head || 'h1' });
  const events = [
    e('task.started', { task: 'T-001', milestone: 1, enabling: false, checkout: '.', tests: { 'Tests/Held.cs': 'h-held' } }),
    e('task.red', { task: 'T-001', run: 'r-0001', failed: ['a'], tests: { 'tests/New.cs': 'h-new', 'Tests/Held.cs': 'h-held' } }),
  ];
  let st = taskloop.fold(events);
  assert.strictEqual(st.tasks['T-001'].state, 'red');
  assert.strictEqual(st.tasks['T-001'].head, 'h1');
  assert.deepStrictEqual(Object.keys(st.frozen).sort(), ['tests/held.cs', 'tests/new.cs']);
  assert.strictEqual(st.frozen['tests/held.cs'].kind, 'held');
  assert.strictEqual(st.frozen['tests/new.cs'].kind, 'task');
  assert.strictEqual(st.frozen['tests/held.cs'].path, 'Tests/Held.cs');

  const fails = (n) => Array.from({ length: n }, () => e('task.green', { task: 'T-001', verdict: 'fail', ok: false }));
  st = taskloop.fold(events.concat(fails(2)));
  assert.deepStrictEqual([st.tasks['T-001'].state, st.tasks['T-001'].fails], ['red', 2]);
  st = taskloop.fold(events.concat(fails(3)));
  assert.deepStrictEqual([st.tasks['T-001'].state, st.tasks['T-001'].fails], ['stopped', 3]);
  st = taskloop.fold(events.concat(fails(3), [e('task.retried', { task: 'T-001', decision: 'D-001' })]));
  assert.deepStrictEqual([st.tasks['T-001'].state, st.tasks['T-001'].fails, st.tasks['T-001'].retries], ['red', 0, 1]);

  const green = events.concat([e('task.green', { task: 'T-001', verdict: 'pass', ok: true, tree: 't1', run: 'r-0002' })]);
  st = taskloop.fold(green);
  assert.strictEqual(st.tasks['T-001'].state, 'green');
  assert.deepStrictEqual(Object.keys(st.frozen).sort(), ['tests/held.cs', 'tests/new.cs'], 'new test files stay frozen until the commit');
  st = taskloop.fold(green.concat([e('task.committed', { task: 'T-001', commit: 'abc1234', tree: 't1' })]));
  assert.deepStrictEqual([st.tasks['T-001'].state, st.tasks['T-001'].commit], ['done', 'abc1234']);
  assert.deepStrictEqual(Object.keys(st.frozen), ['tests/held.cs'], 'new test files are released at the commit, held tests stay');
  st = taskloop.fold(green.concat([e('task.committed', { task: 'T-001', commit: 'abc1234' }), e('evidence.staled', { tasks: ['T-001'], milestones: [], reason: 'change' })]));
  assert.deepStrictEqual([st.tasks['T-001'].state, st.tasks['T-001'].stale], ['todo', true]);

  st = taskloop.fold(events.concat([e('test.reopened', { task: 'T-001', file: 'Tests/Held.cs', kind: 'held', reason: 'the spec says 422' })]));
  assert.strictEqual(st.tasks['T-001'].state, 'started');
  assert.deepStrictEqual(Object.keys(st.frozen), ['tests/new.cs']);
  assert.deepStrictEqual(st.reopened.map((item) => [item.file, item.milestone]), [['Tests/Held.cs', 1]]);
  const redIds = [e('task.red', { task: 'T-001', run: 'r-0001', failed: ['a'], acs: ['AC-001.1'], unchanged: ['AC-001.2'], decision: 'D-001', tests: {} })];
  st = taskloop.fold(events.slice(0, 1).concat(redIds, [e('test.reopened', { task: 'T-001', file: 'Tests/Held.cs', kind: 'held', reason: 'the spec says 422' })]));
  assert.deepStrictEqual(st.tasks['T-001'].proven, ['AC-001.1', 'AC-001.2'], 'the IDs red before the reopen stay proven');

  st = taskloop.fold([e('acceptance.held', { milestone: 2, files: [{ path: 'a' }] }), e('rework.started', { milestone: 2 }), e('rework.started', { milestone: 2 })]);
  assert.deepStrictEqual(st.held, { 2: [{ path: 'a' }] });
  assert.deepStrictEqual(st.reworks, { 2: 2 });
  assert.deepStrictEqual(taskloop.fold([]), { tasks: {}, frozen: {}, held: {}, reopened: [], unchanged: [], reworks: {}, openRework: {}, touched: [] });
});

test('testFiles: words of the "tests" line are never globs', () => {
  const card = { tests: 'AC-002.1 div returns 3; AC-003.1 div throws RangeError (BR-001.2, T-002, FD-007)' };
  assert.deepStrictEqual(taskloop.testFiles(card, ['test/div.test.js', 'src/calc.js']), ['test/div.test.js']);
  assert.deepStrictEqual(taskloop.testFiles({ tests: 'AC-002.1 in spec/div_check.rb' }, ['spec/div_check.rb', 'test/div.test.js']), ['test/div.test.js']);
  assert.deepStrictEqual(taskloop.testFiles({ tests: 'see orderTotal.test.js' }, ['test/orderTotal.test.js', 'test/a.test.js']), ['test/orderTotal.test.js', 'test/a.test.js']);
});

test('testFiles: free text in "tests" never makes a production file a test file (run 3)', () => {
  const files = ['src/index.js', 'test/api.test.js'];
  const viaRequire = { tests: "AC-001.1 called through require('../src')", files };
  assert.deepStrictEqual(taskloop.testGlobsOf(viaRequire), ['test/api.test.js']);
  assert.deepStrictEqual(taskloop.testFiles(viaRequire, ['src/index.js', 'test/api.test.js', 'test/other.test.js']), ['test/api.test.js']);
  const viaEntry = { tests: 'AC-001.2 the package entry src/index.js exports run', files };
  assert.deepStrictEqual(taskloop.testGlobsOf(viaEntry), ['test/api.test.js']);
  assert.deepStrictEqual(taskloop.testFiles(viaEntry, ['src/index.js']), []);
  assert.deepStrictEqual(taskloop.testFiles({ tests: 'the package entry src/index.js', files: ['src/index.js'] }, ['src/index.js']), []);
});

test('testAuthorMayWrite: the "tests" free text never opens a production file to the test author (run 3)', () => {
  const cards = [
    loop.card('T-001 Entry', ['milestone: M1', 'covers: AC-001.1', 'files: src/index.js, test/api.test.js', "tests: AC-001.1 called through require('../src')"]),
    loop.card('T-002 Package', ['milestone: M1', 'covers: AC-001.2', 'files: src/index.js', 'tests: AC-001.2 the package entry src/index.js exports run']),
  ].join('\n');
  const toy = make({ cards });
  assert.strictEqual(taskloop.testAuthorMayWrite(toy.ctx, path.join(toy.top, 'src', 'index.js')), false);
  assert.strictEqual(taskloop.testAuthorMayWrite(toy.ctx, path.join(toy.top, 'test', 'api.test.js')), true);
  assert.deepStrictEqual(taskloop.testAuthorGlobs(toy.ctx), ['test/api.test.js']);
});

test('testFiles: a dotted word in prose is no glob (run 2: Object.prototype.coupon)', () => {
  const card = { tests: 'rows BR-003.1..10 (BR-003.1 also with Object.prototype.coupon = "SAVE5", console.log quiet)', files: ['src/orderTotal.js', 'test/coupon.test.js'] };
  assert.deepStrictEqual(taskloop.testFiles(card, ['test/coupon.test.js', 'src/orderTotal.js']), ['test/coupon.test.js']);
});

test('fold: a refused check is no failed run; proven IDs; an open rework', () => {
  const e = (type, data) => ({ type, data, head: 'h1' });
  const refused = (reason) => e('task.green', { task: 'T-001', verdict: 'fail', ok: false, refused: true, reason });
  const start = e('task.started', { task: 'T-001', milestone: 1, checkout: '.' });
  let st = taskloop.fold([start, refused('scope'), refused('tests-changed'), refused('scope'), refused('scope')]);
  assert.deepStrictEqual([st.tasks['T-001'].state, st.tasks['T-001'].fails], ['started', 0]);

  const round = [
    start, e('task.red', { task: 'T-001', run: 'r-0001', acs: ['AC-001.1', 'AC-004.1'] }),
    e('task.green', { task: 'T-001', verdict: 'pass', ok: true }), e('task.committed', { task: 'T-001', commit: 'abc1234' }),
  ];
  st = taskloop.fold(round);
  assert.deepStrictEqual(st.tasks['T-001'].proven, ['AC-001.1', 'AC-004.1']);
  st = taskloop.fold(round.concat([e('evidence.staled', { tasks: ['T-001'] }), start]));
  assert.deepStrictEqual([st.tasks['T-001'].state, st.tasks['T-001'].proven], ['started', ['AC-001.1', 'AC-004.1']], 'a restart keeps the proven IDs');
  st = taskloop.fold(round.concat([e('change.assessed', { id: 'C-001', changed: ['AC-004'], added: ['AC-004.2'], removed: [] }), start]));
  assert.deepStrictEqual(st.tasks['T-001'].proven, ['AC-001.1'], 'a changed criterion needs a new red record');

  st = taskloop.fold(round.concat([e('rework.started', { milestone: 1, reason: 'the total is wrong', count: 1 })]));
  assert.deepStrictEqual(st.openRework, { 1: { count: 1, reason: 'the total is wrong', head: 'h1' } });
  st = taskloop.fold(round.concat([e('rework.started', { milestone: 1, reason: 'x' }), e('rework.started', { milestone: 'finish', reason: 'y' }), e('task.started', { task: 'T-009', milestone: 2 })]));
  assert.deepStrictEqual(Object.keys(st.openRework), ['1'], 'a started task closes the rework of its milestone and of finish');
  st = taskloop.fold(round.concat([e('rework.started', { milestone: 1, reason: 'x' }), e('task.started', { task: 'T-009', milestone: 1 })]));
  assert.deepStrictEqual(st.openRework, {});
});

test('taskloop: full cycle (start, red, green, commit settle, next start)', async () => {
  const toy = make();
  const { ctx } = toy;
  assert.strictEqual(taskloop.nextStep(ctx).line, 'Next task: forgectl task start T-001 (M1, 0 of 3 done)');
  const started = taskloop.start(ctx, 'T-001');
  assert.match(started.lines[0], /^T-001 started \(base [0-9a-f]{7}\)$/);
  assert.ok(started.lines.includes('enabling: T-002 (no red record is needed)'));
  assert.strictEqual(started.lines[started.lines.length - 1], 'next: write the code, then: forgectl task green T-001');
  assert.strictEqual(taskloop.resumeLine(ctx), 'Task T-001 is started (0 failed runs). Next: forgectl task green T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  const first = await taskloop.green(ctx, 'T-001');
  assert.match(first.lines[0], /^T-001 green \(run r-0001, \d+ s\) {3}total 1, passed 1$/);
  assert.match(taskloop.resumeLine(ctx), /^Task T-001 is green .*Next: commit \(subject starts with "T-001"\)$/);
  toy.commit('T-001 contracts');

  assert.strictEqual(taskloop.resumeLine(ctx), null, 'a committed green task has no resume line');
  assert.strictEqual(taskloop.state(ctx).tasks['T-001'].state, 'green', 'the resume line writes nothing');
  assert.strictEqual(taskloop.nextStep(ctx).line, 'M1 has no held acceptance tests. Next: forgectl brief test-author --part M1');
  assert.strictEqual(taskloop.state(ctx).tasks['T-001'].state, 'done', 'the commit of T-001 was settled by the next step');
  assert.match(await message(() => taskloop.start(ctx, 'T-002')), /^M1 has no held acceptance tests\. Run the test author first: forgectl guide build$/);
  assert.strictEqual(taskloop.nextStep(ctx).line, 'M1 has no held acceptance tests. Next: forgectl brief test-author --part M1');
  loop.heldFixture(ctx, 1);
  const second = taskloop.start(ctx, 'T-002');
  assert.strictEqual(second.lines[second.lines.length - 1], 'next: write the failing test, then: forgectl task red T-002');
  assert.strictEqual(taskloop.resumeLine(ctx), 'Task T-002 is started (0 failed runs). Next: forgectl task red T-002');

  toy.write('tests/value.cases', CASES_2);
  const red = await taskloop.red(ctx, 'T-002');
  assert.match(red.lines[0], /^T-002 red \(run r-0002, \d+ s\)$/);
  assert.deepStrictEqual(red.lines.slice(1, 7), [
    'failing: 2 new, 0 known   total 3',
    '  toy :: AC-001.1 stores the value',
    '      wrong value',
    '  toy :: AC_001_2 refuses an empty text',
    '      wrong value',
    'frozen: 1 test files (0 held, 1 new)',
  ]);
  assert.strictEqual(red.lines[red.lines.length - 1], 'log: .git/forge/toy/evidence/r-0002.log');
  const redEvent = store.lastEvent(ctx, 'task.red');
  assert.deepStrictEqual(Object.keys(redEvent.data.tests), ['tests/value.cases']);
  assert.match(redEvent.data.tests['tests/value.cases'], /^sha256:[0-9a-f]{64}$/);
  assert.deepStrictEqual(redEvent.data.acs, ['AC-001.1', 'AC-001.2']);
  assert.deepStrictEqual(store.gateView(toy.top).frozen, redEvent.data.tests, 'the gate hook sees the frozen test');
  assert.strictEqual(evidence.read(ctx, 'r-0002').kind, 'task-red');

  writeCode(toy);
  const green = await taskloop.green(ctx, 'T-002');
  assert.match(green.lines[0], /^T-002 green \(run r-0003, \d+ s\) {3}total 3, passed 3$/);
  assert.strictEqual(green.lines[1], 'scope: 3 files, all in the card');
  assert.strictEqual(green.lines[2], 'next: commit (one commit, subject starts with "T-002"), then: forgectl task start T-003');
  const greenEvent = store.lastEvent(ctx, 'task.green');
  assert.deepStrictEqual(
    [greenEvent.data.verdict, greenEvent.data.ok, greenEvent.data.redRun, greenEvent.data.attempt, greenEvent.data.run],
    ['pass', true, 'r-0002', 1, 'r-0003'],
  );
  assert.strictEqual(greenEvent.data.tree, ctx.live.tree());
  const record = evidence.read(ctx, 'r-0003');
  assert.deepStrictEqual([record.kind, record.status, record.finished, record.task, record.milestone], ['task-green', 'green', true, 'T-002', 1]);
  assert.deepStrictEqual(Object.keys(record.ids).sort(), ['AC-001.1', 'AC-001.2']);
  assert.strictEqual(store.evidenceState(ctx, { task: 'T-002' }), 'fresh');

  const commit = toy.commit('T-002 store the value');
  const third = taskloop.start(ctx, 'T-003');
  assert.match(third.lines[0], /^T-003 started/);
  const st = taskloop.state(ctx);
  assert.deepStrictEqual([st.tasks['T-002'].state, st.tasks['T-002'].commit], ['done', commit.slice(0, 7)]);
  assert.strictEqual(st.tasks['T-003'].head, commit);
  assert.deepStrictEqual(st.frozen, {}, 'the test files of a green task are released');
  assert.deepStrictEqual(typesOf(ctx), [
    'task.started', 'task.green', 'task.committed', 'acceptance.held', 'task.started', 'task.red', 'task.green', 'task.committed', 'task.started',
  ]);
  assert.match(await message(() => taskloop.start(ctx, 'T-002')), /^T-002 is done \(commit [0-9a-f]{7}\)$/);
  assert.deepStrictEqual(taskloop.range(ctx, 'task', 'T-003'), { from: commit, to: null, milestone: 1 });
  assert.strictEqual(taskloop.milestoneBase(ctx, 'M1'), st.tasks['T-001'].head);
  assert.deepStrictEqual(taskloop.range(ctx, 'milestone', 1), { from: st.tasks['T-001'].head, to: commit, milestone: 1 });
});

test('taskloop: green re-checks that every red test passes now', async () => {
  const toy = await redSecond();
  writeCode(toy);
  const file = path.join(toy.ctx.feature.paths.evidence, 'r-0002.json');
  const record = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(record.redFailed, ['toy :: AC-001.1 stores the value', 'toy :: AC_001_2 refuses an empty text']);
  record.redFailed.push('toy :: AC-001.2 a test that was renamed');
  fs.writeFileSync(file, JSON.stringify(record));
  assert.strictEqual(
    await message(() => taskloop.green(toy.ctx, 'T-002')),
    'red tests that do not pass now: toy :: AC-001.2 a test that was renamed',
  );
  assert.strictEqual(taskloop.state(toy.ctx).tasks['T-002'].state, 'red');
});

test('taskloop: a damaged held index stops hold before it replaces earlier entries', async () => {
  const toy = make();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  const author = loop.addWorktree(toy);
  fs.mkdirSync(path.join(author, 'tests', 'held'), { recursive: true });
  fs.writeFileSync(path.join(author, 'tests', 'held', 'accept.cases'), CASES_2 + 'AC-001.3 reads the value | src/read/out.txt | new\n');
  fs.mkdirSync(ctx.feature.paths.held, { recursive: true });
  const index = path.join(ctx.feature.paths.held, 'index.json');
  fs.writeFileSync(index, '{');
  await assert.rejects(taskloop.hold(ctx, 'M1', author), /index.json cannot be parsed/);
  assert.strictEqual(fs.readFileSync(index, 'utf8'), '{');
  assert.strictEqual(store.lastEvent(ctx, 'acceptance.held'), null);
});

test('taskloop: held tests are copied and frozen at start', async () => {
  const toy = make();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  const author = loop.addWorktree(toy);
  fs.mkdirSync(path.join(author, 'tests', 'held'), { recursive: true });
  fs.writeFileSync(path.join(author, 'tests', 'held', 'accept.cases'), CASES_2 + 'AC-001.3 reads the value | src/read/out.txt | new\n');
  const held = await taskloop.hold(ctx, 'M1', author);
  assert.match(held.lines[0], /^M1 held: 1 test files \(run r-0002, \d+ s\)$/);
  assert.ok(held.lines.includes('  tests/held/accept.cases -> T-002, T-003'), 'the file names IDs of both cards');
  assert.ok(held.lines.includes('next: forgectl task start T-002'));
  const index = JSON.parse(fs.readFileSync(path.join(ctx.feature.paths.held, 'index.json'), 'utf8'));
  assert.deepStrictEqual(index.files.map((item) => [item.milestone, item.path, item.task, item.acs]), [[1, 'tests/held/accept.cases', 'T-002', ['AC-001.1', 'AC-001.2']]]);
  assert.ok(fs.existsSync(path.join(ctx.feature.paths.held, 'M1', 'tests', 'held', 'accept.cases')));
  const event = store.lastEvent(ctx, 'acceptance.held');
  assert.deepStrictEqual([event.data.milestone, event.data.run, event.data.files.length, event.data.neverRed], [1, 'r-0002', 1, []]);
  assert.strictEqual(evidence.read(ctx, 'r-0002').kind, 'held-red');

  assert.ok(!fs.existsSync(path.join(toy.top, 'tests', 'held', 'accept.cases')));
  const started = taskloop.start(ctx, 'T-002');
  assert.ok(started.lines.includes('held tests copied and frozen: tests/held/accept.cases'));
  const copy = path.join(toy.top, 'tests', 'held', 'accept.cases');
  assert.strictEqual(fs.readFileSync(copy, 'utf8'), fs.readFileSync(path.join(author, 'tests', 'held', 'accept.cases'), 'utf8'));
  const st = taskloop.state(ctx);
  assert.deepStrictEqual(st.frozen['tests/held/accept.cases'], { task: 'T-002', sha256: index.files[0].hash, kind: 'held', path: 'tests/held/accept.cases' });
  const view = store.gateView(toy.top);
  assert.deepStrictEqual(view.frozen, { 'tests/held/accept.cases': index.files[0].hash });
  const denied = taskloop.isFrozen(view.control, copy, toy.top);
  assert.strictEqual(denied.task, 'T-002');
  assert.strictEqual(denied.message, 'forge: tests/held/accept.cases is a frozen test of T-002. Change the code, not the test. If the test is wrong: forgectl task reopen-test tests/held/accept.cases --reason "<why, 10+ characters>"');
  assert.strictEqual(taskloop.isFrozen(view.control, path.join(toy.top, 'src', 'value.txt'), toy.top), null);

  const red = await taskloop.red(ctx, 'T-002');
  assert.ok(red.lines.includes('frozen: 1 test files (1 held, 0 new)'));
  fs.appendFileSync(copy, 'AC-001.1 extra | src/value.txt | other\n');
  writeCode(toy);
  assert.match(await message(() => taskloop.green(ctx, 'T-002')), /^frozen test changed: tests\/held\/accept\.cases\. Restore it, or run: forgectl task reopen-test /);
});

test('taskloop: hold gives a held file to the card whose covers IDs it names, when two cards share the test globs', async () => {
  const toy = make();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  const author = loop.addWorktree(toy);
  fs.mkdirSync(path.join(author, 'tests', 'held'), { recursive: true });
  fs.writeFileSync(path.join(author, 'tests', 'held', 'accept.cases'), CASES_2);
  fs.writeFileSync(path.join(author, 'tests', 'held', 'read.cases'), 'AC-001.3 reads the value | src/read/out.txt | new\n');
  const held = await taskloop.hold(ctx, 'M1', author);
  assert.ok(held.lines.includes('  tests/held/accept.cases -> T-002'), held.lines.join('\n'));
  assert.ok(held.lines.includes('  tests/held/read.cases -> T-003'), held.lines.join('\n'));
});

test('taskloop: a held test never overwrites a file with other content', async () => {
  const toy = make();
  const { ctx } = toy;
  fs.mkdirSync(path.join(ctx.feature.paths.held, 'M1', 'tests'), { recursive: true });
  fs.writeFileSync(path.join(ctx.feature.paths.held, 'M1', 'tests', 'base.cases'), 'other content\n');
  fs.writeFileSync(path.join(ctx.feature.paths.held, 'index.json'), JSON.stringify({ files: [{ milestone: 1, path: 'tests/base.cases', hash: 'sha256:00', task: 'T-001', acs: [] }] }));
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-001')), 'held test would overwrite tests/base.cases: the file exists with other content. Run the test author again: forgectl brief test-author --part M1');
  assert.deepStrictEqual(typesOf(ctx), []);
});

test('taskloop: a held test that extends a test file of the base commit replaces it at start', async () => {
  const cards = [
    loop.card('T-001 Store the value', ['milestone: M1', 'covers: AC-001.1, AC-001.2, AC-001.3', 'files: src/**, tests/base.cases', 'tests: AC-001.1 stores; AC-001.2 refuses; AC-001.3 reads']),
  ].join('\n');
  const toy = make({ cards });
  const { ctx } = toy;
  const author = loop.addWorktree(toy);
  const extended = 'Base keeps working | src/base.txt | ok\n' + CASES_2 + 'AC-001.3 reads the value | src/read/out.txt | new\n';
  fs.writeFileSync(path.join(author, 'tests', 'base.cases'), extended);
  const held = await taskloop.hold(ctx, 'M1', author);
  assert.match(held.lines[0], /^M1 held: 1 test files/);
  const file = store.lastEvent(ctx, 'acceptance.held').data.files[0];
  assert.strictEqual(file.was, require('../scripts/lib/hash').docHash('Base keeps working | src/base.txt | ok\n'));

  const started = taskloop.start(ctx, 'T-001');
  assert.ok(started.lines.includes('held tests copied and frozen: tests/base.cases'));
  assert.strictEqual(fs.readFileSync(path.join(toy.top, 'tests', 'base.cases'), 'utf8'), extended);
  assert.deepStrictEqual(store.lastEvent(ctx, 'task.started').data.replaced, { 'tests/base.cases': file.was });
  const frozen = taskloop.state(ctx).frozen['tests/base.cases'];
  assert.deepStrictEqual([frozen.kind, frozen.sha256, frozen.was], ['held', file.hash, file.was]);
  await taskloop.red(ctx, 'T-001');

  const late = make({ cards });
  const second = loop.addWorktree(late);
  fs.writeFileSync(path.join(second, 'tests', 'base.cases'), extended);
  await taskloop.hold(late.ctx, 'M1', second);
  late.write('tests/base.cases', 'Base keeps working | src/base.txt | ok\nOne more | src/base.txt | ok\n');
  late.commit('a later change of the test file');
  assert.match(await message(() => taskloop.start(late.ctx, 'T-001')), /^held test would overwrite tests\/base\.cases: the file exists with other content\. Run the test author again/);
});

test('taskloop: files under .claude/worktrees are no uncommitted code', async () => {
  const toy = make();
  const { ctx } = toy;
  const author = path.join(toy.top, '.claude', 'worktrees', 'agent-ta1');
  toy.repo.git(['worktree', 'add', '--detach', '-q', author, 'HEAD']);
  fs.writeFileSync(path.join(author, 'tests', 'accept.cases'), CASES_2);
  const started = taskloop.start(ctx, 'T-001');
  assert.match(started.lines[0], /^T-001 started/);
  toy.write('src/contracts/store.txt', 'contract\n');
  const green = await taskloop.green(ctx, 'T-001');
  assert.strictEqual(green.lines[1], 'scope: 1 file, all in the card');
  toy.repo.git(['add', '--', 'src/contracts/store.txt']);
  toy.repo.git(['commit', '-q', '-m', 'T-001 contracts']);
  assert.deepStrictEqual(taskloop.settleCommit(ctx), { settled: 'T-001', problem: null });
});

test('taskloop: a restarted task needs a failing test only for IDs without an earlier red record', async () => {
  const toy = await redSecond();
  const { ctx } = toy;
  writeCode(toy);
  await taskloop.green(ctx, 'T-002');
  toy.commit('T-002 store the value');
  taskloop.settleCommit(ctx);
  evidence.markStale(ctx, { tasks: ['T-002'], milestones: [1], reason: 'change C-001' });
  const started = taskloop.start(ctx, 'T-002');
  assert.ok(started.lines.includes('restart: a failing test is needed only for new or changed IDs: none (one failing test for the new case). Red before: AC-001.1, AC-001.2'), started.lines.join('\n'));
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-002')), 'T-002 has no test files. Write the failing test first.');
  toy.write('tests/more.cases', 'Keeps a second value | src/second.txt | new\n');
  const red = await taskloop.red(ctx, 'T-002');
  assert.match(red.lines[0], /^T-002 red/);
  assert.deepStrictEqual(store.lastEvent(ctx, 'task.red').data.acs, []);

  const again = await redSecond();
  writeCode(again);
  await taskloop.green(again.ctx, 'T-002');
  again.commit('T-002 store the value');
  taskloop.settleCommit(again.ctx);
  evidence.markStale(again.ctx, { tasks: ['T-002'], milestones: [1], reason: 'change C-001' });
  taskloop.start(again.ctx, 'T-002');
  again.write('tests/more.cases', 'Keeps the value | src/value.txt | new\n');
  const restarted = await taskloop.red(again.ctx, 'T-002');
  assert.ok(restarted.lines.includes('restart: every ID was red before (AC-001.1, AC-001.2); no new failing test is needed'), restarted.lines.join('\n'));
  assert.deepStrictEqual([store.lastEvent(again.ctx, 'task.red').data.acs, store.lastEvent(again.ctx, 'task.red').data.failed], [[], []]);
  assert.match((await taskloop.green(again.ctx, 'T-002')).lines[0], /^T-002 green/, 'green follows a restart with no failing test');

  const changed = await redSecond();
  writeCode(changed);
  await taskloop.green(changed.ctx, 'T-002');
  changed.commit('T-002 store the value');
  taskloop.settleCommit(changed.ctx);
  evidence.markStale(changed.ctx, { tasks: ['T-002'], milestones: [1], reason: 'change C-001' });
  changed.ctx.append('change.assessed', { id: 'C-001', gates: [], changed: ['AC-001.2'], added: [], removed: [], staleTasks: ['T-002'], staleMilestones: ['M1'] });
  taskloop.start(changed.ctx, 'T-002');
  changed.write('tests/more.cases', 'Keeps a second value | src/second.txt | new\n');
  assert.strictEqual(await message(() => taskloop.red(changed.ctx, 'T-002')), 'no failing test for: AC-001.2. If code from before this task already does AC-001.2, ask the user, then: forgectl task red T-002 --unchanged AC-001.2 --decision D-nnn');
});

test('taskloop: after a change that did not change behaviour, red --unchanged with a decision closes the restart (no deadlock)', async () => {
  const toy = await redSecond();
  const { ctx } = toy;
  writeCode(toy);
  await taskloop.green(ctx, 'T-002');
  toy.commit('T-002 store the value');
  taskloop.settleCommit(ctx);
  evidence.markStale(ctx, { tasks: ['T-002'], milestones: [1], reason: 'change C-001' });
  ctx.append('change.assessed', { id: 'C-001', gates: [], changed: ['AC-001.2'], added: [], removed: [], staleTasks: ['T-002'], staleMilestones: ['M1'] });
  const started = taskloop.start(ctx, 'T-002');
  assert.ok(started.lines.includes('if the change did not change the behaviour of an ID, no honest failing test exists. Ask the user, then: forgectl task red T-002 --unchanged <IDs> --decision D-nnn'), started.lines.join('\n'));
  toy.write('tests/more.cases', 'Keeps a second value | src/second.txt | new\n');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-002')), 'no failing test for: AC-001.2. If code from before this task already does AC-001.2, ask the user, then: forgectl task red T-002 --unchanged AC-001.2 --decision D-nnn');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.2'], decision: 'D-009' })), 'D-009 is not an answered decision in decisions.md');
  require('./helpers/store').recordDecision(ctx, 'D-001');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.1'], decision: 'D-001' })), '--unchanged names IDs that need no new failing test here: AC-001.1. New or changed IDs: AC-001.2');
  toy.write('src/refuse.txt', 'no\n');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.2'], decision: 'D-001' })), '--unchanged needs a passing test for each ID. No passing test carries: AC-001.2');
  toy.write('src/refuse.txt', 'yes\n');
  const red = await taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.2'], decision: 'D-001' });
  assert.ok(red.lines.includes('unchanged by decision D-001: AC-001.2. Their passing tests count; the IDs are listed at the gate.'), red.lines.join('\n'));
  const data = store.lastEvent(ctx, 'task.red').data;
  assert.deepStrictEqual([data.acs, data.unchanged, data.decision], [[], ['AC-001.2'], 'D-001']);
  toy.write('src/second.txt', 'new\n');
  assert.match((await taskloop.green(ctx, 'T-002')).lines[0], /^T-002 green/);
  toy.commit('T-002 again');
  taskloop.settleCommit(ctx);
  const st = taskloop.state(ctx);
  assert.strictEqual(st.tasks['T-002'].state, 'done');
  assert.ok(st.tasks['T-002'].proven.includes('AC-001.2'), 'the unchanged ID counts as proven for a later restart');
  assert.deepStrictEqual(st.unchanged, [{ task: 'T-002', milestone: 1, ids: ['AC-001.2'], decision: 'D-001' }]);
});

test('taskloop: red without a failing test, without an AC test, without results is refused', async () => {
  const toy = await startedSecond();
  const { ctx } = toy;
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-003')), 'T-003 is not started');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-009')), 'unknown task T-009');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-002')), 'T-002 has no test files. Write the failing test first.');

  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/base.txt | ok\nAC-001.2 refuses an empty text | src/base.txt | ok\n');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-002')), 'no test failed: a test must fail before the code exists. If code from before this task already does AC-001.1, AC-001.2, ask the user, then: forgectl task red T-002 --unchanged AC-001.1,AC-001.2 --decision D-nnn');

  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/value.txt | new\nRefuses an empty text | src/refuse.txt | yes\n');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-002')), 'no failing test for: AC-001.2');

  toy.write('tests/value.cases', CASES_2);
  const text = await loop.withMode('noresults', () => message(() => taskloop.red(ctx, 'T-002')));
  assert.match(text, /^the run wrote no test results: this is not a red test run\. log: \.git\/forge\/toy\/evidence\/r-\d{4}\.log$/);

  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].state, 'started');
  assert.deepStrictEqual(store.events(ctx, { type: 'task.red' }), []);
  assert.strictEqual(await message(() => taskloop.green(ctx, 'T-002')), 'T-002 has no red record. Run: forgectl task red T-002. When no test fails there, its answer names the way out.');
});

test('taskloop: frozen test edited, file outside the card, tree change during the run', async () => {
  const toy = await redSecond();
  const { ctx } = toy;
  writeCode(toy);

  fs.appendFileSync(path.join(toy.top, 'tests', 'value.cases'), 'One more | src/base.txt | ok\n');
  assert.strictEqual(
    await message(() => taskloop.green(ctx, 'T-002')),
    'frozen test changed: tests/value.cases. Restore it, or run: forgectl task reopen-test tests/value.cases --reason "<why, 10+ characters>"',
  );
  toy.write('tests/value.cases', CASES_2);

  toy.write('README.md', 'a formatter touched this file\n');
  toy.write('lib/extra.txt', 'x\n');
  assert.strictEqual(
    await message(() => taskloop.green(ctx, 'T-002')),
    'files outside the card: README.md, lib/extra.txt. Remove the change, or add the path to the card of T-002 in plan.md (card changes are listed at the gate).',
  );
  fs.rmSync(path.join(toy.top, 'README.md'));
  fs.rmSync(path.join(toy.top, 'lib'), { recursive: true });

  assert.strictEqual(await loop.withMode('mutate', () => message(() => taskloop.green(ctx, 'T-002'))), 'the code changed during the run. Run it again.');
  const invalid = evidence.list(ctx, { kind: 'task-green' })[0];
  assert.deepStrictEqual([invalid.status, invalid.finished, invalid.tree === invalid.treeEnd], ['invalid', true, false]);
  const refused = store.events(ctx, { type: 'task.green', where: (event) => event.data.task === 'T-002' }).map((event) => event.data);
  assert.deepStrictEqual(refused.map((d) => [d.verdict, d.ok, d.refused, d.reason, d.attempt]), [['fail', false, true, 'tests-changed', 0], ['fail', false, true, 'scope', 0]]);
  assert.match(refused[1].text, /^files outside the card: README\.md, lib\/extra\.txt\./);
  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].fails, 0, 'no refused check is a failed run');
  const causes = require('../scripts/lib/causes');
  const vocab = causes.load(ctx.pluginRoot);
  const rules = store.events(ctx, { type: 'task.green', where: (event) => event.data.task === 'T-002' }).map((event) => causes.findRule(event, vocab).rule);
  assert.deepStrictEqual(rules, ['task-tests-changed', 'task-scope'], 'the machine rules of rules/causes.json fire');
  assert.strictEqual(toy.fresh().feature.control.tasks['T-002'].fails, 0, 'the control record does not count it');

  const green = await taskloop.green(ctx, 'T-002');
  assert.match(green.lines[0], /^T-002 green/);
});

test('taskloop: held tests of a later card of the same milestone may fail at green; a test of this card or of another milestone may not', async () => {
  const toy = await redSecond();
  const { ctx } = toy;
  writeCode(toy);
  toy.write('tests/later.cases', 'AC-001.3 reads the value | src/read/value.txt | yes\n');
  const green = await taskloop.green(ctx, 'T-002');
  assert.match(green.lines[0], /^T-002 green/);
  assert.ok(green.lines.some((line) => /^expected to fail: 1 held tests of later cards of M1 \(.*AC-001\.3 reads the value\)$/.test(line)), green.lines.join('\n'));

  const mixed = await redSecond();
  writeCode(mixed);
  mixed.write('tests/later.cases', 'AC-001.3 and AC-001.1 together | src/read/value.txt | yes\nAC-003.1 exports | src/export/value.txt | yes\n');
  const text = await message(() => taskloop.green(mixed.ctx, 'T-002'));
  assert.match(text, /^T-002 green failed: 2 failed\. /);
});

test('taskloop: a held test named by a rule row of a later card ("rules: BR-003") may fail at green (run 2: one test file for two cards)', async () => {
  const cards = loop.CARDS.replace("'covers: AC-001.3, AC-002.1'", '').replace('- covers: AC-001.3, AC-002.1\n', '- covers: AC-001.3, AC-002.1\n- rules: BR-003\n');
  assert.ok(cards.includes('- rules: BR-003'));
  const toy = await redSecond({ cards });
  writeCode(toy);
  toy.write('tests/later.cases', 'BR-003.5 a read row of the later card | src/read/value.txt | yes\n');
  const green = await taskloop.green(toy.ctx, 'T-002');
  assert.match(green.lines[0], /^T-002 green/);
  assert.ok(green.lines.some((line) => /^expected to fail: 1 held tests of later cards of M1 \(.*BR-003\.5/.test(line)), green.lines.join('\n'));

  const own = await redSecond({ cards });
  writeCode(own);
  own.write('tests/later.cases', 'BR-001.5 a row of the own rule | src/read/value.txt | yes\n');
  assert.match(await message(() => taskloop.green(own.ctx, 'T-002')), /^T-002 green failed: 1 failed\. /);
});

test('taskloop: a later card owns a held test whose sentence only tells about a rule of this card', async () => {
  const toy = await redSecond();
  writeCode(toy);
  toy.write('tests/later.cases', 'AC-001.3 a text that breaks BR-001 is read as it is | src/read/value.txt | yes\n');
  const green = await taskloop.green(toy.ctx, 'T-002');
  assert.match(green.lines[0], /^T-002 green/);
  assert.ok(green.lines.some((line) => /^expected to fail: 1 held tests/.test(line)), green.lines.join('\n'));

  const own = await redSecond();
  writeCode(own);
  own.write('tests/later.cases', 'BR-001.2 a filled text, read back as in AC-001.3 | src/read/value.txt | yes\nAC-001.3 reads | src/read/value.txt | yes\n');
  const text = await message(() => taskloop.green(own.ctx, 'T-002'));
  assert.match(text, /^T-002 green failed: 1 failed\. toy :: BR-001\.2 a filled text/);
  assert.ok(!text.includes('AC-001.3 reads') && text.includes('(1 tests of later cards also fail: they do not count)'), text);
});

test('taskloop: a rule on two cards: the "tests" lines say which card owns a row; a row that nobody names stays with the first card', async () => {
  const shared = loop.CARDS.replace('- covers: AC-001.3, AC-002.1\n', '- covers: AC-001.3, AC-002.1\n- rules: BR-001\n');
  const rows = (first, second) => shared.replace('- rules: BR-001\n- files: src/**, tests/**\n- tests: tests/**', `- rules: BR-001\n- files: src/**, tests/**\n- tests: ${first}`)
    .replace('- files: src/read/**, tests/**\n- tests: tests/**', `- files: src/read/**, tests/**\n- tests: ${second}`);
  const greenWith = async (cards, name) => {
    const toy = await redSecond({ cards });
    writeCode(toy);
    toy.write('tests/later.cases', `${name} | src/read/value.txt | yes\n`);
    return () => taskloop.green(toy.ctx, 'T-002');
  };
  assert.notStrictEqual(rows('a', 'b'), shared);
  for (const cards of [rows('unit tests', 'BR-001.4 to BR-001.7 as rows'), rows('BR-001.1..3', 'unit tests')]) {
    assert.match((await (await greenWith(cards, 'BR-001.5 a row'))()).lines[0], /^T-002 green/);
    assert.match(await message(await greenWith(rows('BR-001.1..5', 'BR-001.4 to BR-001.7'), 'BR-001.5 a row')), /^T-002 green failed: 1 failed\./);
  }
  assert.match(await message(await greenWith(rows('unit tests', 'unit tests'), 'BR-001.5 a row')), /^T-002 green failed: 1 failed\./);
  assert.match(await message(await greenWith(rows('BR-001.1..3', 'BR-001.4..7'), 'BR-001.2 a row')), /^T-002 green failed: 1 failed\./);
});

test('taskloop: second failure prints the debug hint, third stops, retry needs a decision', async () => {
  const toy = await redSecond();
  const { ctx } = toy;
  toy.write('src/value.txt', 'new\n');

  const first = await message(() => taskloop.green(ctx, 'T-002'));
  assert.match(first, /^T-002 green failed: 1 failed\. toy :: AC_001_2 refuses an empty text log: \.git\/forge\/toy\/evidence\/r-0003\.log$/);
  assert.strictEqual(taskloop.nextStep(ctx).guide, 'build');
  const second = await message(() => taskloop.green(toy.fresh(), 'T-002'));
  assert.match(second, /^T-002 green failed: 1 failed\. .* Second failed run: read the debug guide: forgectl guide debug log: /);
  assert.deepStrictEqual(taskloop.nextStep(toy.fresh()), {
    guide: 'debug', line: 'Task T-002 is red (2 failed runs). Next: forgectl task green T-002. Read first: forgectl guide debug',
  });
  const third = await message(() => taskloop.green(toy.fresh(), 'T-002'));
  assert.match(third, /^T-002 green failed: 1 failed\. .* STOP: three failed runs on T-002\. Ask the user\. After the answer: forgectl task retry T-002 --decision D-nnn log: /);

  const later = toy.fresh();
  assert.deepStrictEqual([taskloop.state(later).tasks['T-002'].state, taskloop.state(later).tasks['T-002'].fails], ['stopped', 3]);
  assert.deepStrictEqual(store.events(later, { type: 'task.green', where: (event) => event.data.task === 'T-002' }).map((event) => [event.data.verdict, event.data.attempt, event.data.ok]), [
    ['fail', 1, false], ['fail', 2, false], ['fail', 3, false],
  ]);
  const failed = store.lastEvent(later, 'task.green', (event) => event.data.task === 'T-002').data;
  assert.deepStrictEqual([failed.reason, failed.text], ['1 failed', '1 failed']);
  toy.write('src/refuse.txt', 'yes\n');
  const stop = 'STOP: three failed runs on T-002. Ask the user. After the answer: forgectl task retry T-002 --decision D-nnn';
  assert.strictEqual(await message(() => taskloop.green(later, 'T-002')), stop, 'right code does not get past the stop');
  assert.strictEqual(await message(() => taskloop.red(later, 'T-002')), stop);
  assert.strictEqual(taskloop.resumeLine(later), 'Task T-002 is stopped (3 failed runs). Next: ask the user, then forgectl task retry T-002 --decision D-nnn');
  assert.strictEqual(taskloop.commitCheck(later, ['src/value.txt']).ok, false);

  assert.strictEqual(await message(() => taskloop.retry(later, 'T-001', 'D-001')), 'T-001 is not stopped');
  assert.strictEqual(await message(() => taskloop.retry(later, 'T-002', 'D-009')), 'D-009 is not an answered decision in decisions.md');
  assert.strictEqual(await message(() => taskloop.retry(later, 'T-002', 'D-002')), 'D-002 is not an answered decision in decisions.md', 'a default is not an answer of the user');
  assert.strictEqual(await message(() => taskloop.retry(later, 'T-002', 'D-003')), 'D-003 is not an answered decision in decisions.md', 'an open decision');
  assert.match(await message(() => taskloop.retry(later, 'T-002', 'D-001')), /^D-001 is not recorded by the user\. Show the user its text and stop\. The user types alone on one line: \/forge:approve D-001 [0-9a-f]{6}$/);
  require('./helpers/store').recordDecision(later, 'D-001');
  const retried = taskloop.retry(later, 'T-002', 'D-001');
  assert.strictEqual(retried.lines[1], 'next: forgectl task green T-002');
  assert.deepStrictEqual(store.lastEvent(later, 'task.retried').data, { task: 'T-002', decision: 'D-001' });
  assert.deepStrictEqual([taskloop.state(later).tasks['T-002'].state, taskloop.state(later).tasks['T-002'].fails], ['red', 0]);
  const green = await taskloop.green(later, 'T-002');
  assert.match(green.lines[0], /^T-002 green/);
  assert.strictEqual(store.lastEvent(later, 'task.green').data.attempt, 1);
});

test('taskloop: a run that cannot start does not count, two in a row say STOP', async () => {
  const toy = make({ taskLine: './missing-launcher check' });
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  const refused = await loop.refusalOf(() => taskloop.green(ctx, 'T-001'));
  const first = refused.message;
  assert.ok(refused.details.some((line) => line.includes('missing-launcher')), 'the output of the run is on the screen');
  assert.match(first, /^T-001 error: .*\. The run does not count\. Run it again\. log: /);
  const second = await message(() => taskloop.green(ctx, 'T-001'));
  assert.match(second, /^STOP: the environment fails twice\. Run \/forge:doctor and tell the user\. log: /);
  assert.deepStrictEqual(store.events(ctx, { type: 'task.green' }), []);
  assert.deepStrictEqual(evidence.list(ctx, { task: 'T-001' }).map((record) => record.status), ['error', 'error']);
  assert.strictEqual(taskloop.state(ctx).tasks['T-001'].fails, 0);
});

test('taskloop: mixed, then flaky', async () => {
  const toy = await redSecond();
  const { ctx } = toy;
  writeCode(toy);
  const red = await loop.withMode('failfirst', () => message(() => taskloop.green(ctx, 'T-002')));
  assert.match(red, /^T-002 green failed: 1 failed\. toy :: Base keeps working log: /);
  const mixed = await message(() => taskloop.green(ctx, 'T-002'));
  assert.strictEqual(mixed, 'T-002 mixed: 1 tests failed in r-0003 and pass now with no code change. Run it once more. Two passes in a row count as green with the mark "flaky".');
  assert.strictEqual(evidence.read(ctx, 'r-0004').status, 'mixed');
  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].fails, 1, 'a mixed run is not a failed run and not a green one');
  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].state, 'red');
  const green = await taskloop.green(ctx, 'T-002');
  assert.ok(green.lines.includes('flaky: toy :: Base keeps working (listed at the gate)'));
  assert.deepStrictEqual(store.lastEvent(ctx, 'task.green').data.flaky, ['toy :: Base keeps working']);
  assert.deepStrictEqual(taskloop.state(ctx).tasks['T-002'].flaky, ['toy :: Base keeps working']);
});

test('taskloop: uncommitted code and a commit with other code are refused at the next start', async () => {
  const toy = await redSecond();
  const { ctx } = toy;
  writeCode(toy);
  await taskloop.green(ctx, 'T-002');

  assert.strictEqual(
    await message(() => taskloop.start(ctx, 'T-003')),
    'uncommitted code: src/refuse.txt, src/value.txt, tests/value.cases. Commit the green task first.',
  );
  assert.deepStrictEqual(taskloop.settleCommit(ctx), { settled: null, problem: 'uncommitted code: src/refuse.txt, src/value.txt, tests/value.cases. Commit the green task first.' });

  toy.write('src/value.txt', 'new and more\n');
  toy.commit('T-002 store the value');
  assert.strictEqual(
    await message(() => taskloop.start(ctx, 'T-003')),
    'the commit of T-002 does not hold the code that was green. Run: forgectl task green T-002',
  );
  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].state, 'green');
  assert.deepStrictEqual(store.events(ctx, { type: 'task.committed', where: (event) => event.data.task === 'T-002' }), []);

  toy.write('src/value.txt', 'new\n');
  toy.commit('T-002 fix');
  toy.write('docs/toy/notes.md', 'a docs change does not count\n');
  assert.deepStrictEqual(taskloop.settleCommit(ctx), { settled: 'T-002', problem: null });

  toy.write('src/read/later.txt', 'not committed\n');
  toy.write('docs/domain.md', '# Domain\n');
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-003')), 'uncommitted changes outside the task: src/read/later.txt. Commit them first.');
  assert.strictEqual(taskloop.state(ctx).tasks['T-003'], undefined);
});

test('taskloop: one open task per checkout, an incomplete card, no cards', async () => {
  const toy = await startedSecond();
  assert.strictEqual(await message(() => taskloop.start(toy.ctx, 'T-003')), 'task T-002 is open (started). Finish it first: forgectl task red T-002');
  assert.strictEqual(await message(() => taskloop.start(toy.ctx, 'T-002')), 'task T-002 is open (started). Finish it first: forgectl task red T-002');
  assert.strictEqual(await message(() => taskloop.start(toy.ctx, 'T-777')), 'unknown task T-777');

  const stub = make({ cards: '### T-001 A stub\n- milestone: M1\n- covers: AC-001.1\n' });
  assert.strictEqual(
    await message(() => taskloop.start(stub.ctx, 'T-001')),
    'the card of T-001 is not complete: no files; no tests (the tests to write first); size is not S, M or L; risk is not low or high; parallel-safe is not yes or no',
  );
  const none = make({ cards: '' });
  assert.strictEqual(await message(() => taskloop.start(none.ctx, 'T-001')), 'the plan has no task cards');
});

test('taskloop: task start takes a new test file of the card that is not committed yet; every other file is still refused', async () => {
  const toy = make();
  const { ctx } = toy;
  toy.commit('docs: plan');
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/api.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  taskloop.settleCommit(ctx);
  loop.heldFixture(ctx, 1);
  toy.write('tests/value.cases', CASES_2);
  toy.write('src/early.txt', 'new\n');
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-002')), 'uncommitted changes outside the task: src/early.txt. Commit them first.', 'code before the red run');
  fs.rmSync(path.join(toy.top, 'src', 'early.txt'));
  toy.write('tests/base.cases', 'Base keeps working | src/base.txt | changed\n');
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-002')), 'uncommitted changes outside the task: tests/base.cases. Commit them first.', 'a committed test that changed');
  toy.write('tests/base.cases', 'Base keeps working | src/base.txt | ok\n');
  const started = taskloop.start(ctx, 'T-002');
  assert.ok(started.lines.includes('new test files taken into the task: tests/value.cases'), started.lines.join('\n'));
  await taskloop.red(ctx, 'T-002');
  assert.ok(Object.keys(taskloop.state(ctx).frozen).includes('tests/value.cases'), 'the red run freezes it');
});

test('taskloop: a new test file of the next card, written after the commit of the green task and before its settle: the start settles and takes it', async () => {
  const toy = make();
  const { ctx } = toy;
  toy.commit('docs: plan');
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/api.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  loop.heldFixture(ctx, 1);
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-002')), 'uncommitted code: src/contracts/api.txt. Commit the green task first.', 'the green code is not committed yet');
  toy.commit('T-001 contracts');
  toy.write('tests/value.cases', CASES_2);
  const started = taskloop.start(ctx, 'T-002');
  assert.strictEqual(taskloop.state(ctx).tasks['T-001'].state, 'done');
  assert.ok(started.lines.includes('new test files taken into the task: tests/value.cases'), started.lines.join('\n'));
});

test('taskloop: milestone N+1 is locked', async () => {
  const toy = make();
  const { ctx } = toy;
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-004')), 'T-004 belongs to M2. M1 is not approved. Run: forgectl propose m1, then the user types the line that it prints');
  assert.deepStrictEqual(typesOf(ctx), []);
  loop.approveMilestone(ctx, 1);
  loop.heldFixture(ctx, 2);
  const started = taskloop.start(ctx, 'T-004');
  assert.match(started.lines[0], /^T-004 started/);
  assert.strictEqual(store.lastEvent(ctx, 'task.started').data.milestone, 2);
});

test('task hold: only test files, must fail, must build', async () => {
  const toy = make();
  const { ctx } = toy;
  assert.match(await message(() => taskloop.hold(ctx, 'M1', toy.top)), / is not a linked worktree of this repo$/);
  assert.match(await message(() => taskloop.hold(ctx, 'M1', path.join(toy.repo.root, 'nowhere'))), / is not a linked worktree of this repo$/);

  const author = loop.addWorktree(toy);
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(author, rel)), { recursive: true });
    fs.writeFileSync(path.join(author, rel), text);
  };
  put('tests/accept.cases', CASES_2 + 'AC-001.3 reads the value | src/read/out.txt | new\n');
  put('src/product.txt', 'new\n');
  assert.strictEqual(
    await message(() => taskloop.hold(ctx, 'M1', author)),
    'the test author changed files that are no test files of a card of M1: src/product.txt',
  );
  fs.rmSync(path.join(author, 'src', 'product.txt'));

  put('tests/accept.cases', CASES_2);
  assert.strictEqual(await message(() => taskloop.hold(ctx, 'M1', author)), 'no failing test for: AC-001.3. If code that exists already does this, ask the user, then: forgectl task hold M1 --from <dir> --unchanged <IDs> --decision D-nnn');

  put('tests/accept.cases', CASES_2 + 'AC-001.3 reads the value | src/read/out.txt | new\n');
  const unbuilt = await loop.withMode('noresults', () => loop.refusalOf(() => taskloop.hold(ctx, 'M1', author)));
  assert.ok(unbuilt.details.includes('  toy: the build failed'), unbuilt.details.join('\n'));
  assert.match(unbuilt.message, /^the run wrote no test results \(do the tests build\?\)\. log: /);

  put('tests/base.cases', 'Base keeps working | src/base.txt | broken\n');
  assert.strictEqual(await message(() => taskloop.hold(ctx, 'M1', author)), 'tests that passed before fail now: toy :: Base keeps working');
  assert.deepStrictEqual((await loop.refusalOf(() => taskloop.hold(ctx, 'M1', author))).details.slice(1), ['  toy :: Base keeps working', '      wrong value']);
  put('tests/base.cases', 'Base keeps working | src/base.txt | broken\nA new helper case | src/read/out.txt | new\n');
  assert.strictEqual(
    await message(() => taskloop.hold(ctx, 'M1', author)),
    'tests that passed before fail now: toy :: Base keeps working. new tests that fail and carry no ID of M1: toy :: A new helper case. Put the ID of M1 that the test proves first in its name, or remove the test: no task of M1 would make it pass',
  );
  put('tests/base.cases', 'Base keeps working | src/base.txt | ok\n');
  assert.ok(!fs.existsSync(path.join(ctx.feature.paths.held, 'index.json')), 'a refused hold stores nothing');
  assert.deepStrictEqual(store.events(ctx, { type: 'acceptance.held' }), []);

  put('tests/accept.cases', CASES_2 + 'AC-001.3 reads the value | src/read/out.txt | new\nAC-001.3 the base is there | src/base.txt | ok\n');
  const held = await taskloop.hold(ctx, 'm1', author);
  assert.ok(held.lines.some((line) => line === 'never red (shown at the gate): toy :: AC-001.3 the base is there'));
  assert.deepStrictEqual(store.lastEvent(ctx, 'acceptance.held').data.neverRed, ['toy :: AC-001.3 the base is there']);
  assert.deepStrictEqual(Object.keys(taskloop.state(ctx).held), ['1']);

  toy.write('src/more.txt', 'a new commit on the feature branch\n');
  toy.commit('more');
  assert.match(
    await message(() => taskloop.hold(ctx, 'M1', author)),
    /^the worktree is at [0-9a-f]{7}, the feature branch is at [0-9a-f]{7}\. The test author must start with: forgectl wt sync [0-9a-f]{40}$/,
  );
});

test('task reopen-test: not frozen, the reason, the open task goes back, the third one stops', async () => {
  const toy = await redSecond();
  const { ctx } = toy;
  assert.strictEqual(await message(() => taskloop.reopenTest(ctx, 'tests/value.cases', { reason: 'short' })), '--reason is required (10 characters or more)');
  assert.strictEqual(await message(() => taskloop.reopenTest(ctx, 'src/base.txt', { reason: 'the spec says 422, not 400' })), 'src/base.txt is not frozen');

  const opened = taskloop.reopenTest(ctx, path.join(toy.top, 'tests', 'VALUE.cases'), { reason: 'the spec says 422, the test expects 400' });
  assert.match(opened.lines[0], /^tests\/value\.cases is open again \(task test of T-002, reopened tests in M1: 1\)/);
  assert.strictEqual(opened.lines[1], 'T-002 is back at "started". Change the test, then: forgectl task red T-002 (the IDs that were red before need no new failing test)');
  assert.deepStrictEqual(store.lastEvent(ctx, 'test.reopened').data, {
    task: 'T-002', file: 'tests/value.cases', reason: 'the spec says 422, the test expects 400', kind: 'task', decision: null,
  });
  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].state, 'started');
  assert.deepStrictEqual(store.gateView(toy.top).frozen, {}, 'the gate hook lets the file go');
  assert.strictEqual(await message(() => taskloop.green(ctx, 'T-002')), 'T-002 has no red record. Run: forgectl task red T-002. When no test fails there, its answer names the way out.');

  await taskloop.red(ctx, 'T-002');
  taskloop.reopenTest(ctx, 'tests/value.cases', { reason: 'the second reason is long enough' });
  await taskloop.red(ctx, 'T-002');
  const third = { reason: 'the third reason is long enough' };
  assert.strictEqual(await message(() => taskloop.reopenTest(ctx, 'tests/value.cases', third)), 'STOP: third reopened test in M1. Ask the user. Then add: --decision D-nnn');
  assert.strictEqual(await message(() => taskloop.reopenTest(ctx, 'tests/value.cases', Object.assign({ decision: 'D-002' }, third))), 'D-002 is not an answered decision in decisions.md');
  assert.match(await message(() => taskloop.reopenTest(ctx, 'tests/value.cases', Object.assign({ decision: 'D-001' }, third))), /^D-001 is not recorded by the user\. Show the user its text and stop\. The user types alone on one line: \/forge:approve D-001 [0-9a-f]{6}$/);
  require('./helpers/store').recordDecision(ctx, 'D-001');
  taskloop.reopenTest(ctx, 'tests/value.cases', Object.assign({ decision: 'D-001' }, third));
  assert.strictEqual(store.lastEvent(ctx, 'test.reopened').data.decision, 'D-001');
  assert.strictEqual(taskloop.state(ctx).reopened.length, 3);
});

test('task reopen-test after the code: red and green work without removing the code', async () => {
  const toy = await redSecond();
  const { ctx } = toy;
  toy.write('src/value.txt', 'new\n');
  toy.write('src/refuse.txt', 'no\n');
  assert.match(await message(() => taskloop.green(ctx, 'T-002')), /^T-002 green failed: 1 failed\. /);
  taskloop.reopenTest(ctx, 'tests/value.cases', { reason: 'the spec says the store answers no' });
  toy.write('tests/value.cases', CASES_2.replace('| yes', '| no'));
  const red = await taskloop.red(ctx, 'T-002');
  assert.ok(red.lines.includes('restart: every ID was red before (AC-001.1, AC-001.2); no new failing test is needed'), red.lines.join('\n'));
  const green = await taskloop.green(ctx, 'T-002');
  assert.match(green.lines[0], /^T-002 green/);
  assert.deepStrictEqual(taskloop.state(ctx).reopened.map((item) => item.file), ['tests/value.cases'], 'the gate lists the file under Weakened');
});

test('taskloop: the verify commands must be the approved ones', async () => {
  const toy = await startedSecond();
  toy.write('tests/value.cases', CASES_2);
  const file = path.join(toy.top, 'docs', 'toy', 'plan.md');
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace('task: ./dev check', 'task: ./dev check --fast'));
  assert.strictEqual(await message(() => taskloop.red(toy.fresh(), 'T-002')), 'docs/toy/plan.md (the part above the marker) changed after the approval of gate plan. Wanted: forgectl propose plan, then the user types the line that it prints. By mistake: forgectl change revert docs/toy/plan.md');
  fs.writeFileSync(file, text.replace('- tests: tests/**\n- size: S', '- tests: tests/**, more/**\n- size: S'));
  const red = await taskloop.red(toy.fresh(), 'T-002');
  assert.match(red.lines[0], /^T-002 red/, 'a card may change below the marker');

  const none = make({ plan: false });
  assert.match(await message(() => taskloop.start(none.ctx, 'T-001')), /^docs\/toy\/plan\.md does not exist$/);
});

test('taskloop: tier S short tasks need a red record and no held tests', async () => {
  const spec = `${loop.SPEC}\n## Plan\n\n### Coverage\n\n| covers | level | note |\n|---|---|---|\n| AC-001.1 | unit | |\n\n### Verify commands\n\n\`\`\`forge-verify\ntask: ./dev check\nmilestone: ./dev check\nfinal: ./dev check\nresults: out/**/*.xml junit\n\`\`\`\n\n### Tasks\n\n- [ ] T-001 Store the value (files: src/**, tests/**)\n`;
  const toy = make({ plan: false, tier: 'S', docs: false });
  const { ctx } = toy;
  const rel = 'docs/toy/spec.md';
  toy.write(rel, spec);
  const copy = path.join(ctx.feature.paths.approved, 'spec', ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, spec);
  require('./helpers/store').approveFixture(ctx, 'spec', [rel]);
  ctx.reload();
  assert.strictEqual(taskloop.nextStep(ctx).line, 'Next task: forgectl task start T-001 (0 of 1 done)');
  const started = taskloop.start(ctx, 'T-001');
  assert.strictEqual(started.lines[started.lines.length - 1], 'next: write the failing test, then: forgectl task red T-001');
  assert.strictEqual(store.lastEvent(ctx, 'task.started').data.milestone, null);
  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/value.txt | new\n');
  await taskloop.red(ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  const green = await taskloop.green(ctx, 'T-001');
  assert.strictEqual(green.lines[2], 'next: commit (one commit, subject starts with "T-001"), then: forgectl verify --final');
  toy.write('other/file.txt', 'x\n');
  assert.strictEqual(
    await message(() => taskloop.green(ctx, 'T-001')),
    'files outside the card: other/file.txt. Remove the change, or the user types /forge:change (the plan part of spec.md is approved).',
  );
  fs.rmSync(path.join(toy.top, 'other'), { recursive: true });
  assert.strictEqual(await message(() => taskloop.retry(ctx, 'T-001', 'D-001')), 'T-001 is not stopped');
  toy.commit('T-001 store the value');
  assert.deepStrictEqual(taskloop.settleCommit(ctx), { settled: 'T-001', problem: null });
  assert.deepStrictEqual(taskloop.nextStep(ctx), { guide: 'build', line: 'All tasks are done. Next: forgectl verify --final' });
});

function tierS(card) {
  const spec = `${loop.SPEC}\n## Plan\n\n### Coverage\n\n| covers | level | note |\n|---|---|---|\n| AC-001.1 | unit | |\n\n### Verify commands\n\n\`\`\`forge-verify\ntask: ./dev check\nmilestone: ./dev check\nfinal: ./dev check\nresults: out/**/*.xml junit\n\`\`\`\n\n### Tasks\n\n${card}\n`;
  const toy = make({ plan: false, tier: 'S', docs: false });
  const rel = 'docs/toy/spec.md';
  toy.write(rel, spec);
  const copy = path.join(toy.ctx.feature.paths.approved, 'spec', ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, spec);
  require('./helpers/store').approveFixture(toy.ctx, 'spec', [rel]);
  toy.ctx.reload();
  return toy;
}

test('BK-010: task green refuses a card with no files line', async () => {
  const toy = tierS('- [ ] T-001 Store the value');
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/value.txt | new\n');
  await taskloop.red(ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  assert.strictEqual(await message(() => taskloop.green(ctx, 'T-001')), 'card T-001 has no files line: add it below the plan marker');
  assert.strictEqual(store.lastEvent(ctx, 'task.green').data.reason, 'scope');
});

test('BK-060: task start refuses when the tier no longer fits', async () => {
  const toy = tierS('- [ ] T-001 Store the value (files: src/**, tests/**)');
  const tiercheck = require('../scripts/lib/tiercheck');
  const real = tiercheck.recheck;
  tiercheck.recheck = () => ({ tier: 'S', ok: false, reasons: [], suggest: 'M', message: 'Tier S does not fit: 13 acceptance criteria (at most 12). Ask the user, then run forgectl change tier M.' });
  try {
    assert.strictEqual(await message(() => taskloop.start(toy.ctx, 'T-001')), 'Tier S does not fit: 13 acceptance criteria (at most 12). Ask the user, then run forgectl change tier M.');
  } finally {
    tiercheck.recheck = real;
  }
  assert.strictEqual(store.lastEvent(toy.ctx, 'task.started'), null, 'no task starts');
  assert.match(taskloop.start(toy.ctx, 'T-001').lines[0], /^T-001 started/);
});

test('BK-044: taskloop green refuses a red task that a change hit after its red run', async () => {
  const toy = await redSecond();
  writeCode(toy);
  store.append(toy.ctx, 'change.assessed', { id: 'D-014', redTasks: ['T-002'] });
  toy.ctx.reload();
  assert.match(await message(() => taskloop.green(toy.ctx, 'T-002')), /^forgectl task green T-002: change D-014 changed the IDs of T-002 after its red run\. .*forgectl task reopen-test tests\/value\.cases /);
  assert.strictEqual(taskloop.state(toy.ctx).tasks['T-002'].state, 'red');
});

test('taskloop: tier S fix cards live in fixes.md, and task start refuses while gate spec is stale', async () => {
  const spec = `${loop.SPEC}\n## Plan\n\n### Coverage\n\n| covers | level | note |\n|---|---|---|\n| AC-001.1 | unit | |\n\n### Verify commands\n\n\`\`\`forge-verify\ntask: ./dev check\nmilestone: ./dev check\nfinal: ./dev check\nresults: out/**/*.xml junit\n\`\`\`\n\n### Tasks\n\n- [ ] T-001 Store the value (files: src/**, tests/**)\n`;
  const toy = make({ plan: false, tier: 'S', docs: false });
  const { ctx } = toy;
  const rel = 'docs/toy/spec.md';
  toy.write(rel, spec);
  const copy = path.join(ctx.feature.paths.approved, 'spec', ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, spec);
  require('./helpers/store').approveFixture(ctx, 'spec', [rel]);
  ctx.reload();
  taskloop.start(ctx, 'T-001');
  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/value.txt | new\n');
  await taskloop.red(ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 store the value');
  taskloop.settleCommit(ctx);

  const card = (id, keys) => `### ${id} Fix\n- milestone: finish\n${keys}- files: src/**, tests/**\n- tests: the empty text is refused\n- size: S\n- risk: low\n- parallel-safe: no\n`;
  const fixes = (text) => toy.write('docs/toy/fixes.md', `# Fixes\n\n${text}`);
  fixes(`${card('T-001', '- covers: FD-001\n')}\n${card('T-002', '- covers: AC-001.1\n')}\n${card('T-003', '- enabling: T-001\n')}\n- [ ] T-004 Short (files: src/**)\n`);
  assert.match(await message(() => taskloop.start(ctx, 'T-001')), /^T-001 is done/);
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-002')),
    'the card of T-002 is not complete: a card of fixes.md covers only findings FD-nnn, not AC-001.1. New behaviour: the user types /forge:change; a card of fixes.md names its finding: "covers: FD-nnn", or "finding: FD-nnn" for an enabling card');
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-003')),
    'the card of T-003 is not complete: a card of fixes.md names its finding: "covers: FD-nnn", or "finding: FD-nnn" for an enabling card');
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-004')),
    'the card of T-004 is not complete: a card of fixes.md is a full card "### T-nnn" with the keys of a plan card');

  fixes(`${card('T-001', '- covers: FD-001\n')}`);
  assert.strictEqual(await message(() => taskloop.start(ctx, 'T-001')), 'T-001 is done (commit ' + taskloop.state(ctx).tasks['T-001'].commit.slice(0, 7) + ')');

  fixes(`${card('T-002', '- covers: FD-001\n')}\n${card('T-003', '- enabling: T-001\n- finding: FD-002\n')}`);
  toy.commit('docs fixes');
  assert.strictEqual(taskloop.nextStep(ctx).line, 'Next task: forgectl task start T-002 (1 of 3 done)');
  toy.write(rel, spec + '- [ ] T-005 More (files: src/**)\n');
  const refused = await message(() => taskloop.start(toy.fresh(), 'T-002'));
  assert.match(refused, /^forge: code is locked again\. docs\/toy\/spec\.md changed after the user approved gate spec\./);
  assert.strictEqual(store.lastEvent(ctx, 'task.started').data.task, 'T-001', 'no task starts while code is locked');
  toy.write(rel, spec);
  const started = taskloop.start(toy.fresh(), 'T-002');
  assert.deepStrictEqual(started.lines.slice(1, 3), ['T-002 Fix', 'milestone: finish']);
  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/value.txt | new\nFD-001 refuses empty | src/refuse.txt | yes\n');
  toy.write(rel, spec + '\n');
  assert.strictEqual(await message(() => taskloop.red(toy.fresh(), 'T-002')),
    'docs/toy/spec.md changed after the approval of gate spec. Wanted: forgectl propose spec, then the user types the line that it prints. By mistake: forgectl change revert docs/toy/spec.md');
  toy.write(rel, spec);
  toy.write('other/file.txt', 'x\n');
  const red = await loop.refusalOf(() => taskloop.red(toy.fresh(), 'T-002'));
  assert.ok(!red || !/changed after the approval/.test(red.message), 'fixes.md does not reopen gate spec');
  fs.rmSync(path.join(ctx.repo.top, 'other'), { recursive: true, force: true });
  if (red) await taskloop.red(toy.fresh(), 'T-002');
  toy.write('src/refuse.txt', 'yes\n');
  await taskloop.green(toy.fresh(), 'T-002');
  assert.strictEqual(taskloop.state(toy.fresh()).tasks['T-002'].state, 'green', 'diffcheck finds the card in fixes.md');
  assert.deepStrictEqual(taskloop.commitCheck(toy.fresh(), ['src/refuse.txt', 'tests/value.cases']), { ok: true, message: null });
});

test('hook helpers: commitCheck, builderStop, testAuthorMayWrite, nextStep at the end of a milestone', async () => {
  const toy = make();
  const { ctx } = toy;
  assert.deepStrictEqual(taskloop.commitCheck(ctx, ['src/a.txt']), { ok: true, message: null }, 'no open task');
  assert.strictEqual(taskloop.builderStop(ctx, toy.top), null);
  assert.strictEqual(taskloop.resumeLine(ctx), null);

  taskloop.start(ctx, 'T-001');
  assert.deepStrictEqual(taskloop.commitCheck(ctx, ['src/contracts/a.txt']), {
    ok: false, message: 'forge: T-001 is started. Only green code is committed. Run: forgectl task green T-001',
  });
  assert.deepStrictEqual(taskloop.commitCheck(ctx, ['docs/toy/plan.md', 'docs/toy/spec.md']), { ok: true, message: null });
  assert.deepStrictEqual(taskloop.builderStop(ctx, toy.top), {
    task: 'T-001', message: 'forge: T-001 has no green record. Run forgectl task green T-001 and commit, or report why you stop.',
  });
  assert.strictEqual(taskloop.builderStop(ctx, path.join(toy.repo.root, 'elsewhere')), null, 'another checkout has no open task');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  assert.deepStrictEqual(taskloop.commitCheck(ctx, ['src/contracts/store.txt']), { ok: true, message: null });
  assert.strictEqual(taskloop.builderStop(ctx, toy.top), null);

  assert.strictEqual(taskloop.testAuthorMayWrite(ctx, path.join(toy.top, 'tests', 'new', 'accept.cases')), true);
  assert.strictEqual(taskloop.testAuthorMayWrite(ctx, path.join(toy.top, 'src', 'value.txt')), false);
  assert.strictEqual(taskloop.testAuthorMayWrite(ctx, path.join(toy.top, 'docs', 'toy', 'tests', 'a.cases')), false);
  assert.strictEqual(taskloop.testAuthorMayWrite(ctx, path.join(toy.repo.root, 'outside', 'tests', 'a.cases')), false);
  const author = loop.addWorktree(toy);
  assert.strictEqual(taskloop.testAuthorMayWrite(ctx, path.join(author, 'tests', 'accept.cases')), true);
  assert.strictEqual(taskloop.testAuthorMayWrite(ctx, path.join(author, 'dev')), false);
  assert.ok(Array.isArray(taskloop.testAuthorGlobs(ctx)) && taskloop.testAuthorGlobs(ctx).length > 0, 'the deny text names the globs');
  assert.deepStrictEqual(taskloop.testAuthorGlobs(null), []);

  const only = make({ cards: loop.card('T-001 Contracts', ['milestone: M1', 'enabling: T-002', 'files: src/contracts/**', 'tests: none']) });
  taskloop.start(only.ctx, 'T-001');
  only.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(only.ctx, 'T-001');
  only.commit('T-001 contracts');
  assert.deepStrictEqual(taskloop.nextStep(only.ctx), { guide: 'milestone', line: 'All tasks of M1 are done. Next: forgectl guide milestone' });
  assert.strictEqual(taskloop.state(only.ctx).tasks['T-001'].state, 'done', 'the next step recorded the commit');
  assert.deepStrictEqual(taskloop.settleCommit(only.ctx), { settled: null, problem: null });
  assert.deepStrictEqual(taskloop.range(only.ctx, 'final'), { from: only.ctx.feature.control.base.sha, to: require('../scripts/lib/git').headSha(only.top), milestone: null });

  only.ctx.append('rework.started', { milestone: 1, reason: 'the stored value is cut after 10 characters', count: 1 });
  assert.deepStrictEqual(taskloop.nextStep(only.ctx), {
    guide: 'milestone',
    line: 'Rework 1 of M1: "the stored value is cut after 10 characters". Next: add a task card for the case of the user (below the marker of plan.md, milestone M1), then: forgectl task start <T>',
  });
});

test('taskloop: the next step stays in the milestone and names a stub card', async () => {
  const cards = [
    loop.card('T-001 Contracts', ['milestone: M1', 'enabling: T-002', 'files: src/contracts/**', 'tests: none']),
    '### T-002 Export the value\n- milestone: M2\n',
  ].join('\n');
  const toy = make({ cards });
  const { ctx } = toy;
  require('./helpers/store').approveFixture(ctx, 'plan', ['docs/toy/plan.md'], { milestones: 2 });
  ctx.reload();
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  const green = await taskloop.green(ctx, 'T-001');
  assert.strictEqual(green.lines[2], 'next: commit (one commit, subject starts with "T-001"), then: forgectl next', 'T-002 belongs to M2');
  toy.commit('T-001 contracts');
  assert.strictEqual(taskloop.nextStep(ctx).line, 'All tasks of M1 are done. Next: forgectl guide milestone');
  loop.approveMilestone(ctx, 1);
  assert.strictEqual(
    taskloop.nextStep(ctx).line,
    'T-002: the card is a stub. Write the full cards of M2 first, below the marker of plan.md (templates/task-card.md). Then: forgectl next',
  );
});

test('taskloop: a task of a linked worktree has its own open task and is settled after the merge', async () => {
  const toy = make({ cards: [
    loop.card('T-001 Contracts', ['milestone: M1', 'enabling: T-002', 'files: src/contracts/**', 'tests: none']),
    loop.card('T-002 More contracts', ['milestone: M1', 'enabling: T-003', 'files: src/more/**', 'tests: none']),
  ].join('\n') });
  const { ctx } = toy;
  toy.repo.git(['commit', '-q', '--allow-empty', '-m', 'T-002 earlier round']);
  const other = loop.addWorktree(toy, 'builder');
  fs.mkdirSync(path.join(other, 'docs', 'toy'), { recursive: true });
  fs.copyFileSync(path.join(toy.top, 'docs', 'toy', 'plan.md'), path.join(other, 'docs', 'toy', 'plan.md'));
  toy.repo.git(['-C', other, 'switch', '-q', '-c', 'forge/toy/T-002']);
  store.addChild(ctx, 'forge/toy/T-002');
  const { ctxFor } = require('./helpers/store');
  const inner = ctxFor(toy.repo, { cwd: other });
  assert.strictEqual(inner.feature.name, 'toy');
  taskloop.start(ctx, 'T-001');
  taskloop.start(inner, 'T-002');
  const st = taskloop.state(ctx);
  assert.deepStrictEqual([st.tasks['T-001'].checkout, st.tasks['T-002'].checkout], ['.', '../builder']);
  assert.strictEqual(taskloop.openTask(ctx).id, 'T-001');
  assert.strictEqual(taskloop.openTask(inner).id, 'T-002');
  assert.strictEqual(taskloop.openTask(ctx, other).id, 'T-002');
  assert.strictEqual(taskloop.builderStop(ctx, other).task, 'T-002');

  fs.mkdirSync(path.join(other, 'src', 'more'), { recursive: true });
  fs.writeFileSync(path.join(other, 'src', 'more', 'a.txt'), 'more\n');
  await taskloop.green(inner, 'T-002');
  toy.repo.git(['-C', other, 'add', '--', 'src/more/a.txt']);
  toy.repo.git(['-C', other, 'commit', '-q', '-m', 'T-002 more contracts']);
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  assert.deepStrictEqual(taskloop.settleCommit(ctx), { settled: 'T-001', problem: null });
  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].state, 'green', 'not merged yet');
  toy.repo.git(['merge', '-q', '--no-edit', 'forge/toy/T-002']);
  assert.deepStrictEqual(taskloop.settleCommit(ctx), { settled: null, problem: null });
  const after = taskloop.state(ctx);
  assert.strictEqual(after.tasks['T-002'].state, 'done', 'the merged task is done by its commit subject');
  assert.strictEqual(store.lastEvent(ctx, 'task.committed').data.merged, true);
});

test('isFrozen: the tests of a green or committed task are of kind held', () => {
  const top = path.join(path.sep, 'repo');
  const control = { tasks: { 'T-001': { state: 'done', tests: { 'tests/a.cases': 'x' } }, 'T-002': { state: 'green', tests: { 'tests/b.cases': 'y' } }, 'T-003': { state: 'red', tests: { 'tests/c.cases': 'z' } } } };
  const kinds = ['a', 'b', 'c'].map((name) => taskloop.isFrozen(control, path.join(top, 'tests', name + '.cases'), top).kind);
  assert.deepStrictEqual(kinds, ['held', 'held', 'task']);
});

test('taskloop: a result file that the run writes in the repo is git-ignored; the domain file is no code', async () => {
  const run = 'process.env.FORGE_RESULTS_DIR = "";\nrequire("./dev");\n';
  const toy = make({ taskLine: 'node run.js', files: { 'run.js': run, '.gitignore': '.dev/\n' } });
  const { ctx } = toy;
  toy.commit('runner');
  const exclude = path.join(toy.repo.git(['rev-parse', '--git-common-dir']).trim(), 'info', 'exclude');
  const excludeFile = path.isAbsolute(exclude) ? exclude : path.join(toy.top, exclude);
  const started = taskloop.start(ctx, 'T-001');
  assert.ok(started.lines.includes('result files git-ignored (.git/info/exclude): /out/**/*.xml'), started.lines.join('\n'));
  assert.ok(fs.readFileSync(excludeFile, 'utf8').split('\n').includes('/out/**/*.xml'));
  toy.write('src/contracts/store.txt', 'contract\n');
  toy.write('docs/domain.md', '# Domain\n');
  const green = await taskloop.green(ctx, 'T-001');
  assert.ok(fs.existsSync(path.join(toy.top, 'out', 'toy.xml')), 'the run wrote its result file in the repo');
  assert.ok(green.lines.includes('scope: 1 file, all in the card'), green.lines.join('\n'));
  assert.deepStrictEqual(taskloop.commitCheck(ctx, ['docs/domain.md']), { ok: true, message: null });
  toy.commit('T-001 contracts');
  assert.strictEqual(taskloop.settleCommit(ctx).settled, 'T-001');
});

test('task hold: IDs of done cards need no failing test, so the hold can run again after a task is done', async () => {
  const toy = make();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  const author = loop.addWorktree(toy, 'author1');
  fs.mkdirSync(path.join(author, 'tests', 'held'), { recursive: true });
  fs.writeFileSync(path.join(author, 'tests', 'held', 'accept.cases'), CASES_2);
  fs.writeFileSync(path.join(author, 'tests', 'held', 'read.cases'), 'AC-001.3 reads the value | src/read/out.txt | new\n');
  await taskloop.hold(ctx, 'M1', author);
  taskloop.start(ctx, 'T-002');
  await taskloop.red(ctx, 'T-002');
  writeCode(toy);
  await taskloop.green(ctx, 'T-002');
  toy.commit('T-002 store the value');
  taskloop.settleCommit(ctx);
  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].state, 'done');

  const again = loop.addWorktree(toy, 'author2');
  fs.mkdirSync(path.join(again, 'tests', 'held'), { recursive: true });
  fs.writeFileSync(path.join(again, 'tests', 'held', 'read.cases'), 'AC-001.3 reads the value | src/read/out.txt | new\nAC-001.3 reads it twice | src/read/out.txt | new\n');
  const held = await taskloop.hold(ctx, 'M1', again);
  assert.match(held.lines[0], /^M1 held: 1 test files/, 'AC-001.1 and AC-001.2 pass now, but only the done T-002 covers them');
  assert.ok(held.lines.includes('next: forgectl task start T-003'), held.lines.join('\n'));
});

test('task hold --unchanged: IDs that earlier code already does need a decision, and the red run of the card needs no failing test for them', async () => {
  const toy = make();
  const { ctx } = toy;
  toy.write('src/read/out.txt', 'new\n');
  toy.commit('code of an earlier milestone reads the value');
  const author = loop.addWorktree(toy);
  fs.mkdirSync(path.join(author, 'tests', 'held'), { recursive: true });
  fs.writeFileSync(path.join(author, 'tests', 'held', 'accept.cases'), CASES_2);
  fs.writeFileSync(path.join(author, 'tests', 'held', 'read.cases'), 'AC-001.3 reads the value | src/read/out.txt | new\n');
  assert.strictEqual(
    await message(() => taskloop.hold(ctx, 'M1', author)),
    'no failing test for: AC-001.3. If code that exists already does this, ask the user, then: forgectl task hold M1 --from <dir> --unchanged <IDs> --decision D-nnn',
  );
  assert.strictEqual(await message(() => taskloop.hold(ctx, 'M1', author, { unchanged: ['AC-001.3'], decision: 'D-009' })), 'D-009 is not an answered decision in decisions.md');
  assert.match(await message(() => taskloop.hold(ctx, 'M1', author, { unchanged: ['AC-001.3'], decision: 'D-001' })), /^D-001 is not recorded by the user\. Show the user its text and stop\. The user types alone on one line: \/forge:approve D-001 [0-9a-f]{6}$/);
  require('./helpers/store').recordDecision(ctx, 'D-001');
  assert.match(await message(() => taskloop.hold(ctx, 'M1', author, { unchanged: ['AC-001.1'], decision: 'D-001' })), /^--unchanged needs a passing test for each ID\. No passing test carries: AC-001\.1$/);
  const held = await taskloop.hold(ctx, 'M1', author, { unchanged: ['AC-001.3'], decision: 'D-001' });
  assert.ok(held.lines.includes('unchanged by decision D-001: AC-001.3. Their passing tests count; the IDs are listed at the gate.'), held.lines.join('\n'));
  const data = store.lastEvent(ctx, 'acceptance.held').data;
  assert.deepStrictEqual([data.unchanged, data.decision], [['AC-001.3'], 'D-001']);
  assert.deepStrictEqual(taskloop.state(ctx).unchanged, [{ task: 'task hold', milestone: 1, ids: ['AC-001.3'], decision: 'D-001' }]);

  taskloop.start(ctx, 'T-003');
  const red = await taskloop.red(ctx, 'T-003');
  assert.match(red.lines[0], /^T-003 red/);
  assert.deepStrictEqual(store.lastEvent(ctx, 'task.red').data.acs, []);
});

test('task hold: a test file that names IDs of two cards goes to both; next names a card that gets it (no deadlock)', async () => {
  const cards = [
    loop.card('T-001 Read the value', ['milestone: M1', 'covers: AC-001.3', 'files: src/**, tests/shared.cases', 'tests: tests/shared.cases']),
    loop.card('T-002 Store the value', ['milestone: M1', 'covers: AC-001.1, AC-001.2', 'files: src/**, tests/shared.cases', 'tests: tests/shared.cases']),
  ].join('\n');
  const toy = make({ cards });
  const { ctx } = toy;
  const author = loop.addWorktree(toy);
  fs.writeFileSync(path.join(author, 'tests', 'shared.cases'), 'AC-001.1 stores the value | src/value.txt | new\nAC-001.2 refuses an empty text | src/refuse.txt | yes\nAC-001.3 reads the value | src/read/out.txt | new\n');
  const held = await taskloop.hold(ctx, 'M1', author);
  assert.ok(held.lines.includes('  tests/shared.cases -> T-002, T-001'), held.lines.join('\n'));
  assert.ok(held.lines.includes('next: forgectl task start T-001'));

  const first = taskloop.start(ctx, 'T-001');
  assert.ok(first.lines.includes('held tests copied and frozen: tests/shared.cases'), first.lines.join('\n'));
  await taskloop.red(ctx, 'T-001');
  toy.write('src/read/out.txt', 'new\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 read the value');
  const second = taskloop.start(ctx, 'T-002');
  assert.match(second.lines[0], /^T-002 started/);
  assert.strictEqual(taskloop.state(ctx).frozen['tests/shared.cases'].task, 'T-002');
  await taskloop.red(ctx, 'T-002');
  writeCode(toy);
  assert.match((await taskloop.green(ctx, 'T-002')).lines[0], /^T-002 green/);
  toy.commit('T-002 store the value');
  taskloop.settleCommit(ctx);

  const opened = taskloop.reopenTest(ctx, 'tests/shared.cases', { reason: 'change D-009: an empty text is refused' });
  assert.match(opened.lines[0], /reopened tests in M1: 1\)/);
  assert.deepStrictEqual(store.lastEvent(ctx, 'test.reopened').data.also, ['T-001'], 'one reopen frees the file of both tasks (run 2)');
  assert.deepStrictEqual(store.gateView(toy.top).frozen, {}, 'the hook lets the file go after one reopen');
  const after = taskloop.state(ctx);
  assert.deepStrictEqual([after.tasks['T-001'].state, after.tasks['T-002'].state, after.reopened.length], ['done', 'done', 1]);
  assert.deepStrictEqual([ctx.feature.control.tasks['T-001'].state, ctx.feature.control.tasks['T-002'].state], ['done', 'done']);
});

test('rework: next names the stale tasks, and task start keeps a reopened held test instead of the old copy', async () => {
  const toy = make();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  const author = loop.addWorktree(toy);
  fs.mkdirSync(path.join(author, 'tests', 'held'), { recursive: true });
  fs.writeFileSync(path.join(author, 'tests', 'held', 'accept.cases'), CASES_2);
  fs.writeFileSync(path.join(author, 'tests', 'held', 'read.cases'), 'AC-001.3 reads the value | src/read/out.txt | new\n');
  await taskloop.hold(ctx, 'M1', author);
  taskloop.start(ctx, 'T-002');
  await taskloop.red(ctx, 'T-002');
  writeCode(toy);
  await taskloop.green(ctx, 'T-002');
  toy.commit('T-002 store the value');
  taskloop.settleCommit(ctx);

  evidence.markStale(ctx, { tasks: ['T-002'], milestones: [1], reason: 'change C-001' });
  assert.strictEqual(taskloop.nextStep(ctx).line, 'A change made done tasks stale. Build them again: T-002. Next task: forgectl task start T-002');
  const opened = taskloop.reopenTest(ctx, 'tests/held/accept.cases', { reason: 'change C-001: the value is now refused' });
  assert.match(opened.lines[0], /^tests\/held\/accept\.cases is open again/);
  assert.strictEqual(opened.lines[1], 'No task is open. Start its task and change the test there: the red run freezes the file again.');
  const edited = CASES_2 + 'AC-001.1 keeps the value | src/value.txt | new\n';
  toy.write('tests/held/accept.cases', edited);
  toy.commit('change the reopened test');
  const started = taskloop.start(ctx, 'T-002');
  assert.ok(started.lines.includes('reopened tests kept as they are and frozen: tests/held/accept.cases'), started.lines.join('\n'));
  assert.strictEqual(fs.readFileSync(path.join(toy.top, 'tests', 'held', 'accept.cases'), 'utf8'), edited);
  const frozen = taskloop.state(ctx).frozen['tests/held/accept.cases'];
  assert.deepStrictEqual([frozen.task, frozen.kind, frozen.sha256], ['T-002', 'held', require('../scripts/lib/hash').docHash(edited)]);
});
