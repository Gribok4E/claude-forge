'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isolateGit, approveFixture } = require('./helpers/store');
const store = require('../scripts/lib/store');
const state = require('../scripts/lib/state');
const plandoc = require('../scripts/lib/plandoc');
const docdelta = require('../scripts/lib/docdelta');
const changeimpact = require('../scripts/lib/changeimpact');
const changeEntry = require('../scripts/entries/change');
const taskCmd = require('../scripts/commands/task');
const nextCmd = require('../scripts/commands/next');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

const ROW = '- D-014 scope decided 2026-12-07 change\n  Q: What changes? A: The customer filter also takes a list.\n  picked: free; basis: none; check: n/a; carrier: AC-002.1\n';
const TEST_FILE = 'tests/Api.Tests/Ac_002_1_Tests.cs';
const AC = '- AC-002.1: Given a customer filter, when the accountant exports, then the file holds only that customer.';
const AC_NEW = '- AC-002.1: Given a list of customers, when the accountant exports, then the file holds only these customers.';
const AC_ADDED = AC + '\n- AC-002.3: Given two filters, when the accountant exports, then both count.';
const ROW_OLD = '| AC-002.1 | e2e | |';

function approvedWorld(options) {
  const w = makeWorld(options);
  worlds.push(w);
  w.approve('spec', 'spec');
  w.approve('design', 'design');
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  return w;
}

function opened() {
  const w = approvedWorld();
  w.write('decisions', w.read('decisions') + ROW);
  changeimpact.open(w.ctx, 'D-014');
  return w;
}

function types(w, type) {
  return store.events(w.ctx, { type }).map((event) => event.data);
}

test('BK-011: revert of plan.md with a marker line that has a trailing space keeps the task cards', () => {
  const w = approvedWorld();
  const card = '\n### T-099 A card added after the approval\n';
  w.write('plan', w.read('plan') + card);
  w.edit('plan', ROW_OLD, '| AC-002.1 | unit | |');
  w.write('plan', w.read('plan').replace(plandoc.MARKER + '\n', plandoc.MARKER + ' \n'));
  assert.strictEqual(plandoc.split(w.read('plan')).markers, 0, 'the marker line is not exact');
  assert.deepStrictEqual(changeimpact.revert(w.ctx, 'plan.md'), { file: 'plan.md', gate: 'plan', part: 'contract' });
  const now = w.read('plan');
  assert.ok(now.includes('### T-099 A card added after the approval'), 'the card stays');
  assert.ok(now.includes(ROW_OLD), 'the contract part is the approved one');
  assert.strictEqual(plandoc.split(now).markers, 1, 'the exact marker is written back');
  assert.strictEqual(changeimpact.gateStates(w.ctx).find((item) => item.gate === 'plan').own, 'approved');
});

test('BK-097: with a change open, next names the change steps and a second /forge:change is refused', () => {
  const w = opened();
  w.edit('spec', AC, AC_NEW);
  changeimpact.assess(w.ctx);
  w.ctx.reload();
  assert.deepStrictEqual(w.ctx.state().next, { who: 'claude', cmd: 'forgectl change impact, then forgectl propose spec (change D-014 is open)' });
  const no = changeEntry.refusal(w.ctx, [], { text: 'The list has at most 10 customers.' });
  assert.ok(no, 'refused');
  assert.strictEqual(no.reason, 'change D-014 is still open, finish it first');
  const control = Object.assign({}, w.ctx.feature.control, { change: null });
  const plain = state.compute(control, { hashes: w.ctx.live.hashes(), tree: null });
  assert.deepStrictEqual(plain.next, { who: 'user', cmd: '/forge:change <what changed>, or undo the edit' }, 'no change: the user decides');
});

test('BK-044: a change that hits a red task refuses task green until its frozen test is reopened', async () => {
  const w = opened();
  store.append(w.ctx, 'task.started', { task: 'T-003', milestone: 2 });
  store.append(w.ctx, 'task.red', { task: 'T-003', milestone: 2, tests: { [TEST_FILE]: 'sha256:' + 'a'.repeat(64) }, run: 'r1', failed: ['Ac_002_1'], acs: ['AC-002.1'] });
  w.ctx.reload();
  w.edit('spec', AC, AC_NEW);
  changeimpact.assess(w.ctx);
  assert.deepStrictEqual(types(w, 'change.assessed')[0].redTasks, ['T-003']);
  w.ctx.reload();
  assert.deepStrictEqual(taskCmd.changedSinceRed(w.ctx, 'T-003'), { change: 'D-014', files: [TEST_FILE] });
  await assert.rejects(() => taskCmd.run(w.ctx, ['green', 'T-003']), (err) => err.exit === 1 && /change D-014 changed the IDs of T-003 after its red run/.test(err.message) && err.message.includes(`forgectl task reopen-test ${TEST_FILE}`));
  assert.strictEqual(nextCmd.changedRedLines(w.ctx).length, 1);
  assert.match(nextCmd.changedRedLines(w.ctx)[0], /^Before task green: change D-014 changed the IDs of T-003/);
  store.append(w.ctx, 'test.reopened', { task: 'T-003', file: TEST_FILE, reason: 'change D-014: a list now', kind: 'change', decision: null });
  w.ctx.reload();
  assert.strictEqual(taskCmd.changedSinceRed(w.ctx, 'T-003'), null, 'a reopened test clears the block');
});

test('BK-045 and BK-026: a change opened on a done feature reopens it, so code locks and finish needs a new approval', () => {
  const w = approvedWorld();
  approveFixture(w.ctx, 'finish', [], { tree: w.ctx.live.tree() });
  w.ctx.reload();
  assert.strictEqual(w.ctx.feature.control.state, 'done');
  w.write('decisions', w.read('decisions') + ROW);
  changeimpact.open(w.ctx, 'D-014');
  w.ctx.reload();
  const control = w.ctx.feature.control;
  assert.deepStrictEqual([control.state, control.gates.finish.approved], ['armed', null]);
  assert.deepStrictEqual(types(w, 'feature.reopened'), [{ reason: 'change D-014' }]);
  w.edit('spec', AC, AC_NEW);
  w.ctx.reload();
  assert.strictEqual(state.lock(w.ctx.feature.control, w.ctx.live.hashes()).code, 'locked');
});

test('BK-026: a done feature whose code tree differs from the finish approval asks for /forge:fix', () => {
  const w = approvedWorld();
  approveFixture(w.ctx, 'finish', [], { tree: 'tree-of-the-approval' });
  store.append(w.ctx, 'verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: w.ctx.live.tree() });
  w.ctx.reload();
  const got = w.ctx.state();
  assert.deepStrictEqual([got.phase, got.evidence, got.next], ['done', 'fresh', { who: 'user', cmd: '/forge:fix' }]);
});

test('BK-095: an added AC without a coverage row adds gate plan and keeps the change open until the row is approved', () => {
  const w = opened();
  w.edit('spec', AC, AC_ADDED);
  const impact = changeimpact.assess(w.ctx).impact;
  assert.deepStrictEqual([impact.uncovered, impact.gates], [['AC-002.3'], ['spec', 'plan']]);
  w.approve('spec', 'spec');
  let info = changeimpact.status(w.ctx);
  assert.deepStrictEqual([info.open, info.waiting], [true, [{ gate: 'plan', own: 'uncovered' }]]);
  w.edit('plan', ROW_OLD, ROW_OLD + '\n| AC-002.3 | integration | |');
  changeimpact.assess(w.ctx);
  info = changeimpact.status(w.ctx);
  assert.deepStrictEqual([info.open, info.waiting], [true, [{ gate: 'plan', own: 'stale' }]]);
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  assert.strictEqual(changeimpact.status(w.ctx).closedNow, true);
});

test('BK-096 and BK-006: an added AC or a contract edit makes the final evidence stale', () => {
  const w = opened();
  store.append(w.ctx, 'verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: 'tree-1' });
  w.ctx.reload();
  w.edit('spec', AC, AC_ADDED);
  w.edit('plan', ROW_OLD, ROW_OLD + '\n| AC-002.3 | integration | |');
  const result = changeimpact.assess(w.ctx);
  assert.deepStrictEqual([result.impact.tasks, result.impact.milestones, result.staled.final], [[], [], true]);
  assert.strictEqual(store.control(w.ctx).evidence.final, null);

  const v = approvedWorld();
  store.append(v.ctx, 'verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: 'tree-1' });
  v.write('decisions', v.read('decisions') + ROW);
  changeimpact.open(v.ctx, 'D-014');
  v.edit('plan', '| AC-002.1 | e2e | |', '| AC-002.1 | e2e | the list case |');
  const contract = changeimpact.assess(v.ctx);
  assert.strictEqual(contract.impact.contract, true);
  assert.strictEqual(contract.staled.final, true, 'a contract-only edit stales the final evidence');
});

test('BK-098: a "no table: BR-nnn" line belongs to that rule, not to the rule heading above it', () => {
  const before = '## Rules by example\n\n### BR-001 Truncate\n\n| BR-001.1 | a | b |\n\nno table: BR-002 (the cut follows BR-001 with max 30)\n';
  const after = before.replace('max 30', 'max 20');
  const d = docdelta.delta(before, after);
  assert.deepStrictEqual(d.changed, ['BR-002']);
});
