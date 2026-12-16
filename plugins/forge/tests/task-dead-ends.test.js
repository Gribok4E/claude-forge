'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loop = require('./fixtures/05b-task-loop/loop');
const taskloop = require('../scripts/lib/taskloop');
const baseline = require('../scripts/lib/baseline');
const evidence = require('../scripts/lib/evidence');
const guides = require('../scripts/lib/guides');
const rules = require('../scripts/lib/rules');
const store = require('../scripts/lib/store');
const { approveFixture, recordDecision } = require('./helpers/store');

const PLUGIN = path.join(__dirname, '..');
const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const STORE = 'AC-001.1 stores the value | src/value.txt | new\n';
const REFUSE = 'AC-001.2 refuses an empty text | src/refuse.txt | yes\n';
const READ = 'AC-001.3 reads the value | src/read/out.txt | new\n';

function make(options) {
  const toy = loop.makeLoop(options);
  toys.push(toy);
  return toy;
}

async function message(fn) {
  const err = await loop.refusalOf(fn);
  assert.ok(err, 'the call must be refused');
  assert.strictEqual(err.code, 'EREFUSED', err.stack);
  return err.message;
}

/** Edit the cards of plan.md below the marker. */
function editPlan(toy, from, to) {
  const file = path.join(toy.top, 'docs', 'toy', 'plan.md');
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), from);
  fs.writeFileSync(file, text.replace(from, to));
}

const card = (id, title, ids, extra) => loop.card(`${id} ${title}`, ['milestone: M1', `covers: ${ids}`, 'files: src/**, tests/**', 'tests: tests/**'].concat(extra || []));

/** Two cards; T-001 is done. Its code already does AC-001.3 of T-002. */
async function firstDone(extra) {
  const toy = make({ cards: [card('T-001', 'Store', 'AC-001.1'), card('T-002', 'Refuse and read', 'AC-001.2, AC-001.3')].concat(extra || []).join('\n') });
  loop.heldFixture(toy.ctx, 1);
  taskloop.start(toy.ctx, 'T-001');
  toy.write('tests/store.cases', STORE);
  await taskloop.red(toy.ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  toy.write('src/read/out.txt', 'new\n');
  await taskloop.green(toy.ctx, 'T-001');
  toy.commit('T-001 store');
  taskloop.settleCommit(toy.ctx);
  return toy;
}

// #region Satisfied IDs

test('task red --unchanged: a later card whose ID an earlier task already does closes with a decision', async () => {
  const toy = await firstDone();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-002');
  toy.write('tests/more.cases', REFUSE + READ);
  assert.strictEqual(
    await message(() => taskloop.red(ctx, 'T-002')),
    'no failing test for: AC-001.3. If code from before this task already does AC-001.3, ask the user, then: forgectl task red T-002 --unchanged AC-001.3 --decision D-nnn',
  );
  assert.match(await message(() => taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.3'], decision: 'D-003' })), /^D-003 is not an answered decision/);
  assert.match(await message(() => taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.3'], decision: 'D-001' })), /^D-001 is not recorded by the user\. Show the user its text and stop\. The user types alone on one line: \/forge:approve D-001 [0-9a-f]{6}$/, 'BK-025: a row that only Claude wrote is no proof');
  recordDecision(ctx, 'D-001');
  assert.match(await message(() => taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.2', 'AC-001.3'], decision: 'D-001' })), /No passing test carries: AC-001\.2$/);
  await taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.3'], decision: 'D-001' });
  const data = store.lastEvent(ctx, 'task.red').data;
  assert.deepStrictEqual([data.acs, data.unchanged, data.decision], [['AC-001.2'], ['AC-001.3'], 'D-001']);
  toy.write('src/refuse.txt', 'yes\n');
  assert.match((await taskloop.green(ctx, 'T-002')).lines[0], /^T-002 green/);
  assert.deepStrictEqual(taskloop.state(ctx).unchanged, [{ task: 'T-002', milestone: 1, ids: ['AC-001.3'], decision: 'D-001' }], 'the gate lists it');
});

test('task red --unchanged: code that the task wrote before its red run is refused and gets no hint', async () => {
  const toy = await firstDone();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-002');
  toy.write('tests/more.cases', REFUSE + READ);
  toy.write('src/refuse.txt', 'yes\n');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-002')), 'no test failed: a test must fail before the code exists. Code of T-002 is there already: src/refuse.txt. Way out: take it out, run forgectl task red T-002, then write it again.');
  recordDecision(ctx, 'D-001');
  assert.match(
    await message(() => taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.2', 'AC-001.3'], decision: 'D-001' })),
    /This task changed code before its red run, and no earlier green run passed: AC-001\.2, AC-001\.3\./,
  );
  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].state, 'started');
});

test('an ID moved to a done card after the build start: the restart takes --unchanged, also with a stub in the tree', async () => {
  const toy = await firstDone();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-002');
  toy.write('tests/more.cases', REFUSE + READ);
  recordDecision(ctx, 'D-001');
  await taskloop.red(ctx, 'T-002', { unchanged: ['AC-001.3'], decision: 'D-001' });
  toy.write('src/refuse.txt', 'yes\n');
  await taskloop.green(ctx, 'T-002');
  toy.commit('T-002 refuse');
  taskloop.settleCommit(ctx);
  editPlan(toy, 'covers: AC-001.1\n', 'covers: AC-001.1, AC-001.3\n');
  editPlan(toy, 'covers: AC-001.2, AC-001.3\n', 'covers: AC-001.2\n');
  evidence.markStale(ctx, { tasks: ['T-001'], milestones: [1], reason: 'change C-001' });
  ctx.append('change.assessed', { id: 'C-001', gates: [], changed: ['AC-001.1'], added: [], removed: [], staleTasks: ['T-001'], staleMilestones: ['M1'] });
  const started = taskloop.start(ctx, 'T-001');
  assert.strictEqual(started.lines[started.lines.length - 1], 'next: write the failing test, then: forgectl task red T-001');
  toy.write('tests/store.cases', 'AC-001.1 stores the second value | src/second.txt | two\n');
  toy.write('src/stub.txt', 'not implemented\n');
  assert.match(await message(() => taskloop.red(ctx, 'T-001')), /^no failing test for: AC-001\.3\. If code from before this task already does AC-001\.3/);
  await taskloop.red(ctx, 'T-001', { unchanged: ['AC-001.3'], decision: 'D-001' });
  toy.write('src/second.txt', 'two\n');
  assert.match((await taskloop.green(ctx, 'T-001')).lines[0], /^T-001 green/);
});

// #endregion

// #region Test-only cards

test('a test-only card whose ID is already done closes with --unchanged', async () => {
  const toy = await firstDone([loop.card('T-003 Read loop', ['milestone: M1', 'enabling: T-001', 'covers: AC-001.3', 'files: tests/**', 'tests: tests/**'])]);
  const { ctx } = toy;
  taskloop.start(ctx, 'T-003');
  toy.write('tests/loop.cases', READ);
  assert.match(await message(() => taskloop.green(ctx, 'T-003')), /has no red record/);
  assert.match(await message(() => taskloop.start(ctx, 'T-003')), /Finish it first: forgectl task red T-003$/);
  assert.match(await message(() => taskloop.red(ctx, 'T-003')), /^no test failed: .*forgectl task red T-003 --unchanged AC-001\.3 --decision D-nnn$/);
  recordDecision(ctx, 'D-001');
  await taskloop.red(ctx, 'T-003', { unchanged: ['AC-001.3'], decision: 'D-001' });
  assert.match((await taskloop.green(ctx, 'T-003')).lines[0], /^T-003 green/);
});

test('a started card that becomes an enabling card: green for test files only, refused with a code change', async () => {
  const cardText = loop.card('T-003 Read loop', ['milestone: M1', 'enabling: T-001', 'covers: AC-001.3', 'files: src/**, tests/**', 'tests: tests/**']);
  const toy = await firstDone([cardText]);
  const { ctx } = toy;
  taskloop.start(ctx, 'T-003');
  toy.write('tests/loop.cases', READ);
  editPlan(toy, 'enabling: T-001\n- covers: AC-001.3\n', 'enabling: T-001\n');
  toy.write('src/hidden.txt', 'code without a red run\n');
  assert.match(await message(() => taskloop.green(ctx, 'T-003')), /^T-003 has no red record\. Its card became an enabling card after the start, and code changed: src\/hidden\.txt\./);
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-003')), 'no test failed: a test must fail before the code exists. Code of T-003 is there already: src/hidden.txt. Way out: take it out, run forgectl task red T-003, then write it again.');
  fs.rmSync(path.join(toy.top, 'src', 'hidden.txt'));
  assert.match(await message(() => taskloop.red(ctx, 'T-003')), /is an enabling task.*forgectl task green T-003$/);
  assert.match((await taskloop.green(ctx, 'T-003')).lines[0], /^T-003 green/);
  assert.strictEqual(taskloop.state(ctx).tasks['T-003'].enabling, true, 'the gate lists it as a task without a red proof');
});

// #endregion

// #region Shared held file

/** T-001 and T-002 share one held file and are done; a change reopened the file and T-001 changed it and is committed again. */
async function sharedReopened() {
  const toy = make({ cards: [card('T-001', 'Store', 'AC-001.1'), card('T-002', 'Refuse and read', 'AC-001.2, AC-001.3')].join('\n') });
  const { ctx } = toy;
  const author = loop.addWorktree(toy);
  fs.writeFileSync(path.join(author, 'tests', 'shared.cases'), STORE + REFUSE + READ);
  await taskloop.hold(ctx, 'M1', author);
  for (const [id, files] of [['T-001', ['value.txt']], ['T-002', ['refuse.txt', 'read/out.txt']]]) {
    taskloop.start(ctx, id);
    await taskloop.red(ctx, id);
    for (const file of files) toy.write('src/' + file, file === 'refuse.txt' ? 'yes\n' : 'new\n');
    await taskloop.green(ctx, id);
    toy.commit(`${id} code`);
    taskloop.settleCommit(ctx);
  }
  evidence.markStale(ctx, { tasks: ['T-001', 'T-002'], milestones: [1], reason: 'change C-001' });
  ctx.append('change.assessed', { id: 'C-001', gates: [], changed: ['AC-001.1'], added: [], removed: [], staleTasks: ['T-001', 'T-002'], staleMilestones: ['M1'] });
  taskloop.start(ctx, 'T-001');
  taskloop.reopenTest(ctx, 'tests/shared.cases', { reason: 'change C-001: the value is now two' });
  const edited = STORE.replace('| new', '| two') + REFUSE + READ;
  toy.write('tests/shared.cases', edited);
  await taskloop.red(ctx, 'T-001');
  toy.write('src/value.txt', 'two\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 again');
  taskloop.settleCommit(ctx);
  return { toy, ctx, edited };
}

test('a reopened held file that one task changed and committed: the next task of the file starts with that version', async () => {
  const { toy, ctx, edited } = await sharedReopened();
  const started = taskloop.start(ctx, 'T-002');
  assert.ok(started.lines.includes('reopened tests kept as they are and frozen: tests/shared.cases'), started.lines.join('\n'));
  assert.strictEqual(fs.readFileSync(path.join(toy.top, 'tests', 'shared.cases'), 'utf8'), edited);
  assert.strictEqual(taskloop.state(ctx).frozen['tests/shared.cases'].task, 'T-002');
  assert.strictEqual(taskloop.state(ctx).reopened.length, 1, 'no second reopen is needed');
  await taskloop.red(ctx, 'T-002');
  assert.match((await taskloop.green(ctx, 'T-002')).lines[0], /^T-002 green/);
});

test('a shared held file that was edited outside a task after it was frozen again is still refused', async () => {
  const { toy, ctx } = await sharedReopened();
  toy.write('tests/shared.cases', STORE.replace('| new', '| two'));
  toy.commit('drop tests outside a task');
  assert.match(await message(() => taskloop.start(ctx, 'T-002')), /^frozen test changed: tests\/shared\.cases\. Restore it, or run: forgectl task reopen-test /);
  assert.strictEqual(taskloop.state(ctx).tasks['T-002'].state, 'todo');
});

// #endregion

// #region Baseline level none

function levelNone(ctx) {
  baseline.write(ctx, { kind: 'run', status: 'ok', level: 'none', failed: [], skipped: [], flaky: [], total: 0 });
}

test('baseline level none: only the first task is enabling, the next one is test-first', async () => {
  const toy = make({ cards: [card('T-001', 'Store', 'AC-001.1'), card('T-002', 'Refuse and read', 'AC-001.2, AC-001.3')].join('\n') });
  const { ctx } = toy;
  levelNone(ctx);
  const first = taskloop.start(ctx, 'T-001');
  assert.ok(first.lines.includes('enabling: yes (no red record is needed)'));
  toy.write('tests/store.cases', STORE);
  toy.write('src/value.txt', 'new\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 store and the test setup');
  taskloop.settleCommit(ctx);
  assert.strictEqual(taskloop.nextStep(ctx).line, 'M1 has no held acceptance tests. Next: forgectl brief test-author --part M1');
  assert.match(await message(() => taskloop.start(ctx, 'T-002')), /^M1 has no held acceptance tests/);
  loop.heldFixture(ctx, 1);
  const second = taskloop.start(ctx, 'T-002');
  assert.ok(!second.lines.some((line) => line.startsWith('enabling:')), second.lines.join('\n'));
  toy.write('src/refuse.txt', 'yes\n');
  toy.write('src/read/out.txt', 'new\n');
  assert.strictEqual(await message(() => taskloop.green(ctx, 'T-002')), 'T-002 has no red record. Run: forgectl task red T-002. When no test fails there, its answer names the way out.');
  fs.rmSync(path.join(toy.top, 'src', 'refuse.txt'));
  fs.rmSync(path.join(toy.top, 'src', 'read'), { recursive: true });
  toy.write('tests/more.cases', REFUSE + READ);
  await taskloop.red(ctx, 'T-002');
  toy.write('src/refuse.txt', 'yes\n');
  toy.write('src/read/out.txt', 'new\n');
  assert.match((await taskloop.green(ctx, 'T-002')).lines[0], /^T-002 green/);
});

test('baseline level none: the first task stays enabling when it starts again', async () => {
  const toy = make({ cards: card('T-001', 'Store', 'AC-001.1') });
  const { ctx } = toy;
  levelNone(ctx);
  taskloop.start(ctx, 'T-001');
  toy.write('tests/store.cases', STORE);
  toy.write('src/value.txt', 'new\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 store');
  taskloop.settleCommit(ctx);
  evidence.markStale(ctx, { tasks: ['T-001'], milestones: [1], reason: 'change C-001' });
  taskloop.start(ctx, 'T-001');
  assert.match((await taskloop.green(ctx, 'T-001')).lines[0], /^T-001 green/);
});

test('baseline level none with every AC manual (the user wants no tests): no task needs a red record', async () => {
  const plan = loop.planText(undefined, [card('T-001', 'Store', 'AC-001.1'), card('T-002', 'Refuse and read', 'AC-001.2, AC-001.3')].join('\n'))
    .replace('| AC-001.1, AC-001.2, AC-001.3 | unit | |', '| AC-001.1, AC-001.2, AC-001.3 | manual | no tests |').replace('| AC-003.1 | e2e | |', '| AC-003.1 | manual | no tests |');
  const toy = make({ plan });
  const { ctx } = toy;
  levelNone(ctx);
  taskloop.start(ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 store');
  taskloop.settleCommit(ctx);
  assert.ok(taskloop.start(ctx, 'T-002').lines.includes('enabling: yes (no red record is needed)'));
});

test('withoutTests: only with level none and every AC manual, also when there is no plan', () => {
  const manual = loop.planText(undefined, card('T-001', 'Store', 'AC-001.1'))
    .replace('| AC-001.1, AC-001.2, AC-001.3 | unit | |', '| AC-001.1, AC-001.2, AC-001.3 | manual | no tests |').replace('| AC-003.1 | e2e | |', '| AC-003.1 | manual | no tests |');
  const toy = make({ plan: manual });
  assert.strictEqual(taskloop.withoutTests(toy.ctx), false, 'the baseline ran tests');
  levelNone(toy.ctx);
  assert.strictEqual(taskloop.withoutTests(toy.ctx), true);
  fs.writeFileSync(path.join(toy.top, 'docs', 'toy', 'plan.md'), manual.replace('| AC-003.1 | manual | no tests |', '| AC-003.1 | e2e | |'));
  assert.strictEqual(taskloop.withoutTests(toy.ctx), false, 'one automated AC is enough');
  fs.rmSync(path.join(toy.top, 'docs', 'toy', 'plan.md'));
  assert.strictEqual(taskloop.withoutTests(toy.ctx), false);
});

test('guide build: the rule for a repo without tests is one rule, for new and existing repos', () => {
  for (const repo of ['new', 'existing']) {
    const lines = guides.read({ pluginRoot: PLUGIN }, 'build', { tier: 'M', depth: 'standard', repo, ui: 'no' }).lines;
    const rule = lines.filter((line) => line.includes('level `none`'));
    assert.strictEqual(rule.length, 1, repo);
    assert.match(rule[0], /only the first task is an enabling task/);
    assert.match(rule[0], /Every later task is test-first/);
    assert.ok(!/every task is an enabling task|red when the verify block runs any test/.test(rule[0]));
  }
});

// #endregion

// #region Mixed rule

/** T-001 (AC-001.1 and by mistake BR-003) is red; the held test of BR-003 needs the code of T-002. */
async function wrongRuleCard() {
  const toy = make({ cards: [card('T-001', 'Store', 'AC-001.1', ['rules: BR-003']), card('T-002', 'Refuse and read', 'AC-001.2, AC-001.3')].join('\n') });
  loop.heldFixture(toy.ctx, 1);
  taskloop.start(toy.ctx, 'T-001');
  toy.write('tests/store.cases', STORE + 'BR-003.1 the rule of the reader | src/read/out.txt | new\n');
  await taskloop.red(toy.ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  return toy;
}

function moveRule(toy) {
  editPlan(toy, '- rules: BR-003\n', '');
  editPlan(toy, 'covers: AC-001.2, AC-001.3\n', 'covers: AC-001.2, AC-001.3\n- rules: BR-003\n');
}

test('green after a card edit: a test that still fails and is now expected to fail is not mixed and not flaky', async () => {
  const toy = await wrongRuleCard();
  const { ctx } = toy;
  assert.match(await message(() => taskloop.green(ctx, 'T-001')), /^T-001 green failed: 1 failed\. .*BR-003\.1/);
  moveRule(toy);
  const green = await taskloop.green(ctx, 'T-001');
  assert.match(green.lines[0], /^T-001 green/);
  assert.ok(green.lines.some((line) => line.startsWith('expected to fail: 1 held tests')), green.lines.join('\n'));
  assert.deepStrictEqual(store.lastEvent(ctx, 'task.green').data.flaky, []);
});

test('green after a card edit: a test that failed and passes now is still mixed, then flaky, and only that one', async () => {
  const toy = await wrongRuleCard();
  const { ctx } = toy;
  assert.match(await loop.withMode('failfirst', () => message(() => taskloop.green(ctx, 'T-001'))), /^T-001 green failed: 2 failed\. /);
  moveRule(toy);
  assert.match(await message(() => taskloop.green(ctx, 'T-001')), /^T-001 mixed: 1 tests failed in /);
  await taskloop.green(ctx, 'T-001');
  assert.deepStrictEqual(store.lastEvent(ctx, 'task.green').data.flaky, ['toy :: Base keeps working']);
});

// #endregion

// #region Files that forge makes

const RULES = ['## Rules by example', '', '<!-- forge:rule BR-001 -->', '- qty: ..0 | 1..', '', '| row | qty | result | kind |', '|---|---|---|---|',
  '| BR-001.1 | 0 | REJECT | edge |', '| BR-001.2 | 1 | ok | edge |', '',
  '## Abuse cases', '', '| id | category | actor | scenario | end |', '|---|---|---|---|---|', '| AB-001 | value-tamper | user | types a quantity of 0 | BR-001.1 |', ''].join('\n');

const DOMAIN = ['# Domain', '', '<!-- forge:doc domain v1 -->', '', '## Glossary', '', '## Rules', '', '### Area: orders', '',
  '- BR-001 Quantity is a whole number of at least 1.', '  status: confirmed (D-001, 2026-12-01); source: user; area: orders', ''].join('\n');

test('task green: a fresh rules export made while the task is open is inside the scope, a hand-changed one is not', async () => {
  const toy = make({ cards: card('T-001', 'Store', 'AC-001.1').replace('files: src/**, tests/**', 'files: src/**, tests/*.cases') });
  const { ctx } = toy;
  const rel = 'docs/toy/spec.md';
  const spec = loop.SPEC.slice(0, loop.SPEC.indexOf('## Rules by example')) + RULES;
  toy.write(rel, spec);
  toy.write('docs/domain.md', DOMAIN);
  toy.commit('docs: spec');
  approveFixture(ctx, 'spec', [rel]);
  const copy = path.join(ctx.feature.paths.approved, 'spec', ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, spec);
  ctx.reload();
  loop.heldFixture(ctx, 1);
  taskloop.start(ctx, 'T-001');
  toy.write('tests/store.cases', STORE);
  await taskloop.red(ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  const made = rules.exportRun(ctx);
  assert.ok(made.ok, made.lines.join('\n'));
  const file = 'tests/rules/BR-001.json';
  const good = toy.repo.read(file);
  toy.write(file, good.replace('REJECT', 'ok'));
  assert.match(await message(() => taskloop.green(ctx, 'T-001')), /^files outside the card: tests\/rules\/BR-001\.json\. /);
  toy.write(file, good);
  toy.write('tests/rules/helper.js', 'x\n');
  assert.match(await message(() => taskloop.green(ctx, 'T-001')), /^files outside the card: tests\/rules\/helper\.js\. /);
  fs.rmSync(path.join(toy.top, 'tests', 'rules', 'helper.js'));
  assert.strictEqual((await taskloop.green(ctx, 'T-001')).ok, true);
});

// #endregion
