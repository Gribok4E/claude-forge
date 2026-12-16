'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loop = require('./fixtures/05b-task-loop/loop');
const command = require('../scripts/commands/task');
const evidence = require('../scripts/lib/evidence');
const store = require('../scripts/lib/store');
const taskloop = require('../scripts/lib/taskloop');
const { ctxFor, approveFixture } = require('./helpers/store');

const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const VALUE = 'AC-001.1 stores the value | src/value.txt | new\n';
const REFUSE = 'AC-001.2 refuses an empty text | src/refuse.txt | yes\n';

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

/** Tier S with one card that names no IDs, as a short card of spec.md does. */
function makeSmall(ids) {
  const spec = `${loop.SPEC}\n## Plan\n\n### Coverage\n\n| covers | level | note |\n|---|---|---|\n| AC-001.1 | unit | |\n\n### Verify commands\n\n\`\`\`forge-verify\ntask: ./dev check\nmilestone: ./dev check\nfinal: ./dev check\nresults: out/**/*.xml junit\n\`\`\`\n\n### Tasks\n\n- [ ] T-001 Store the value (${ids || ''}files: src/**, tests/**)\n`;
  const toy = make({ plan: false, tier: 'S', docs: false });
  const rel = 'docs/toy/spec.md';
  toy.write(rel, spec);
  const copy = path.join(toy.ctx.feature.paths.approved, 'spec', ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, spec);
  approveFixture(toy.ctx, 'spec', [rel]);
  toy.ctx.reload();
  return toy;
}

async function run(toy, argv) {
  const out = loop.sink();
  const ctx = ctxFor(toy.repo, { stream: out });
  let error = null;
  try {
    await command.run(ctx, argv);
  } catch (err) {
    error = err;
  }
  ctx.out.finish();
  return { lines: out.lines(), error };
}

// #region Red and green name one way out

test('a card without IDs whose test was reopened after its red run: red and green work with the code in the tree', async () => {
  const toy = makeSmall();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('tests/value.cases', VALUE + 'a broken test | src/other.txt | one\n');
  await taskloop.red(ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  await message(() => taskloop.green(ctx, 'T-001'));
  taskloop.reopenTest(ctx, 'tests/value.cases', { reason: 'the second test is wrong in itself' });
  toy.write('tests/value.cases', VALUE);
  const red = await taskloop.red(ctx, 'T-001');
  assert.ok(red.lines.some((line) => /^restart: 1 test that was red before the reopen passes now/.test(line)), red.lines.join('\n'));
  assert.strictEqual(store.lastEvent(ctx, 'task.red').data.restart, true);
  taskloop.reopenTest(ctx, 'tests/value.cases', { reason: 'the name of the test is not clear' });
  toy.write('tests/value.cases', VALUE + '\n');
  await taskloop.red(ctx, 'T-001');
  assert.match((await taskloop.green(ctx, 'T-001')).lines[0], /^T-001 green/);
});

test('a reopened test that was replaced by another one, and code before the first red run: still refused, with the way out', async () => {
  const toy = makeSmall();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('tests/value.cases', VALUE);
  toy.write('src/value.txt', 'new\n');
  const early = await message(() => taskloop.red(ctx, 'T-001'));
  assert.match(early, /^no test failed: a test must fail before the code exists\. Code of T-001 is there already: src\/value\.txt\. Way out: take it out, run forgectl task red T-001, then write it again\.$/);
  assert.match(await message(() => taskloop.green(ctx, 'T-001')), /^T-001 has no red record\. Run: forgectl task red T-001\. When no test fails there, its answer names the way out\.$/);
  fs.rmSync(path.join(toy.top, 'src', 'value.txt'));
  await taskloop.red(ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  taskloop.reopenTest(ctx, 'tests/value.cases', { reason: 'the test is wrong, I drop it' });
  toy.write('tests/value.cases', 'another test | src/base.txt | ok\n');
  assert.match(await message(() => taskloop.red(ctx, 'T-001')), /^no test failed: .*take it out/);
  assert.strictEqual(taskloop.state(ctx).tasks['T-001'].state, 'started');
});

test('a red run that is older than a change is no proof after the reopen', () => {
  const e = (type, data, seq) => ({ type, data, seq });
  const base = [e('task.started', { task: 'T-001', milestone: 1 }, 1), e('task.red', { task: 'T-001', run: 'r-0001', acs: [], tests: { 'tests/a.cs': 'h' } }, 2)];
  const reopened = e('test.reopened', { task: 'T-001', file: 'tests/a.cs' }, 4);
  assert.deepStrictEqual(taskloop.fold(base.concat(reopened)).tasks['T-001'].redBefore, ['r-0001']);
  const changed = e('change.assessed', { id: 'D-009', changed: ['AC-001.1'], redTasks: ['T-001'] }, 3);
  assert.deepStrictEqual(taskloop.fold(base.concat(changed, reopened)).tasks['T-001'].redBefore, []);
});

test('a changed ID of a red task needs a new failing test after the reopen; the other IDs stay proven', () => {
  const e = (type, data, seq) => ({ type, data, seq });
  const base = [
    e('task.started', { task: 'T-001', milestone: 1 }, 1),
    e('task.red', { task: 'T-001', run: 'r-0001', acs: ['AC-001.1', 'AC-001.2'], unchanged: ['AC-001.3', 'AC-001.4'], decision: 'D-001', tests: { 'tests/a.cs': 'h' } }, 2),
  ];
  const reopened = e('test.reopened', { task: 'T-001', file: 'tests/a.cs' }, 4);
  const changed = e('change.assessed', { id: 'D-009', changed: ['AC-001.1', 'AC-001.3'], redTasks: ['T-001'] }, 3);
  assert.deepStrictEqual(taskloop.fold(base.concat(reopened)).tasks['T-001'].proven, ['AC-001.1', 'AC-001.2', 'AC-001.3', 'AC-001.4']);
  assert.deepStrictEqual(taskloop.fold(base.concat(changed, reopened)).tasks['T-001'].proven, ['AC-001.2', 'AC-001.4']);
});

test('a test for code from before the task, on a card without IDs: the text names the enabling card', async () => {
  const toy = makeSmall();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('tests/more.cases', 'the base works | src/base.txt | ok\n');
  const text = await message(() => taskloop.red(ctx, 'T-001'));
  assert.match(text, /^no test failed: .*Code from before T-001 does it already.*"enabling: T-nnn"/);
});

test('a card with IDs and no test for them: the text says to write the test', async () => {
  const toy = make();
  loop.heldFixture(toy.ctx, 1);
  taskloop.start(toy.ctx, 'T-002');
  toy.write('tests/value.cases', 'the base works | src/base.txt | ok\n');
  assert.strictEqual(
    await message(() => taskloop.red(toy.ctx, 'T-002')),
    'no test failed: a test must fail before the code exists. Way out: write a test for AC-001.1, AC-001.2 that fails, with the ID in its name, then: forgectl task red T-002',
  );
});

// #endregion

// #region Failures on screen

test('task green: red tests of the red run that fail now and count for no one else are printed', async () => {
  const toy = make();
  const { ctx } = toy;
  loop.heldFixture(ctx, 1);
  taskloop.start(ctx, 'T-002');
  toy.write('tests/value.cases', VALUE + REFUSE);
  await taskloop.red(ctx, 'T-002');
  toy.write('src/value.txt', 'new\n');
  const baseline = require('../scripts/lib/baseline');
  const read = baseline.read;
  baseline.read = (...args) => Object.assign({}, read(...args), { kind: 'run', failed: ['toy.AC-001.2 refuses an empty text'] });
  try {
    const refused = await loop.refusalOf(() => taskloop.green(ctx, 'T-002'));
    assert.match(refused.message, /^red tests that do not pass now: toy :: AC-001\.2/);
    assert.deepStrictEqual(refused.details.slice(1), ['  toy :: AC-001.2 refuses an empty text', '      wrong value']);
  } finally {
    baseline.read = read;
  }
});

test('task green: the failed tests and their messages are printed', async () => {
  const toy = make();
  const { ctx } = toy;
  loop.heldFixture(ctx, 1);
  taskloop.start(ctx, 'T-002');
  toy.write('tests/value.cases', VALUE + REFUSE);
  await taskloop.red(ctx, 'T-002');
  toy.write('src/value.txt', 'new\n');
  const r = await run(toy, ['green', 'T-002']);
  assert.match(r.error.message, /^T-002 green failed: 1 failed\./);
  assert.deepStrictEqual(r.lines, ['what failed in r-0002:', '  toy :: AC-001.2 refuses an empty text', '      wrong value']);
});

test('task red: each failing test is printed with the first line of its message', async () => {
  const toy = make();
  loop.heldFixture(toy.ctx, 1);
  taskloop.start(toy.ctx, 'T-002');
  toy.write('tests/value.cases', VALUE + REFUSE);
  const red = await taskloop.red(toy.ctx, 'T-002');
  const at = red.lines.indexOf('  toy :: AC-001.1 stores the value');
  assert.strictEqual(red.lines[at + 1], '      wrong value', red.lines.join('\n'));
});

test('a run without test results: the last lines of its output are printed', async () => {
  const toy = make();
  loop.heldFixture(toy.ctx, 1);
  taskloop.start(toy.ctx, 'T-002');
  toy.write('tests/value.cases', VALUE + REFUSE);
  const r = await loop.withMode('noresults', () => run(toy, ['red', 'T-002']));
  assert.match(r.error.message, /^the run wrote no test results/);
  assert.ok(r.lines.includes('  toy: the build failed'), r.lines.join('\n'));
});

// #endregion

// #region Reopen, then start

/** T-002 is done with one held file and stale after a change. */
async function staleHeld() {
  const toy = make();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  const author = loop.addWorktree(toy);
  fs.writeFileSync(path.join(author, 'tests', 'held.cases'), VALUE + REFUSE + 'AC-001.3 reads the value | src/value.txt | new\n');
  await taskloop.hold(ctx, 'M1', author);
  taskloop.start(ctx, 'T-002');
  await taskloop.red(ctx, 'T-002');
  toy.write('src/value.txt', 'new\n');
  toy.write('src/refuse.txt', 'yes\n');
  await taskloop.green(ctx, 'T-002');
  toy.commit('T-002 store');
  taskloop.settleCommit(ctx);
  evidence.markStale(ctx, { tasks: ['T-002'], milestones: [1], reason: 'change C-001' });
  return toy;
}

const HELD = 'tests/held.cases';
const frozenOf = (ctx) => taskloop.state(ctx).frozen[HELD];

test('reopen-test, then task start in one go: the unchanged file stays open, the red run freezes it', async () => {
  const toy = await staleHeld();
  const { ctx } = toy;
  const opened = taskloop.reopenTest(ctx, HELD, { reason: 'change C-001: the value is now two' });
  assert.match(opened.lines[1], /^No task is open\. Start its task and change the test there/);
  const started = taskloop.start(ctx, 'T-002');
  assert.ok(started.lines.some((line) => line.startsWith(`reopened and not changed yet, so still open: ${HELD}.`)), started.lines.join('\n'));
  assert.strictEqual(frozenOf(ctx), undefined);
  assert.deepStrictEqual(store.gateView(toy.top).frozen, {}, 'the hook lets the edit pass');
  const edited = VALUE.replace('| new', '| two') + REFUSE + 'AC-001.3 reads the value | src/value.txt | two\n';
  toy.write(HELD, edited);
  await taskloop.red(ctx, 'T-002');
  assert.deepStrictEqual([frozenOf(ctx).task, frozenOf(ctx).kind], ['T-002', 'held']);
  assert.strictEqual(taskloop.state(ctx).reopened.length, 1, 'one reopen is enough');
  toy.write(HELD, VALUE);
  assert.match(await message(() => taskloop.green(ctx, 'T-002')), /^frozen test changed: tests\/held\.cases/);
});

test('reopen-test by mistake: start works, and the red run freezes the unchanged file', async () => {
  const toy = await staleHeld();
  const { ctx } = toy;
  taskloop.reopenTest(ctx, HELD, { reason: 'reopened by mistake, nothing to do' });
  taskloop.start(ctx, 'T-002');
  await taskloop.red(ctx, 'T-002');
  assert.strictEqual(frozenOf(ctx).task, 'T-002');
  toy.write(HELD, VALUE);
  assert.match(await message(() => taskloop.green(ctx, 'T-002')), /^frozen test changed/);
});

test('an enabling card has no red run: its start freezes the reopened file, changed or not', async () => {
  const toy = await staleHeld();
  const { ctx } = toy;
  taskloop.reopenTest(ctx, HELD, { reason: 'reopened, and the card is enabling now' });
  const rel = 'docs/toy/plan.md';
  const text = toy.repo.read(rel);
  assert.ok(text.includes('- covers: AC-001.1, AC-001.2\n'));
  toy.write(rel, text.replace('- covers: AC-001.1, AC-001.2\n', '- enabling: T-001\n'));
  toy.commit('docs: the card is enabling');
  const started = taskloop.start(ctx, 'T-002');
  assert.ok(!started.lines.some((line) => line.startsWith('reopened and not changed yet')), started.lines.join('\n'));
  assert.strictEqual(frozenOf(ctx).task, 'T-002');
});

test('reopen-test of a done task that nothing made stale: the text does not send to a start that is refused', async () => {
  const toy = make();
  const { ctx } = toy;
  loop.heldFixture(ctx, 1);
  const st = () => taskloop.state(ctx).tasks['T-002'].state;
  taskloop.start(ctx, 'T-002');
  toy.write(HELD, VALUE + REFUSE);
  await taskloop.red(ctx, 'T-002');
  toy.write('src/value.txt', 'new\n');
  toy.write('src/refuse.txt', 'yes\n');
  await taskloop.green(ctx, 'T-002');
  ctx.append('test.reopened', { task: 'T-003', file: 'tests/none.cases', reason: 'fixture' });
  toy.commit('T-002 store');
  taskloop.settleCommit(ctx);
  assert.strictEqual(st(), 'done');
  ctx.append('task.started', { task: 'T-003', milestone: 1, checkout: 'elsewhere', tests: { [HELD]: require('../scripts/lib/hash').fileDocHash(path.join(toy.top, HELD)) } });
  ctx.append('task.committed', { task: 'T-003', commit: 'abc1234' });
  ctx.reload();
  const opened = taskloop.reopenTest(ctx, HELD, { reason: 'the spec says another text' });
  assert.match(opened.lines[1], /^No task is open and T-003 is done\. Change the test and commit it, then: forgectl next/);
});

// #endregion
