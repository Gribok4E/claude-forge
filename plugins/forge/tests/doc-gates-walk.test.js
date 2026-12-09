'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loop = require('./fixtures/05b-task-loop/loop');
const walk = require('./fixtures/05c-verify-gate-done/walk');
const { ctxFor } = require('./helpers/store');
const verify = require('../scripts/commands/verify');
const milestone = require('../scripts/gates/milestone');
const finish = require('../scripts/gates/finish');

const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

function make() {
  const toy = walk.makeWalk();
  toys.push(toy);
  return toy;
}

function run(toy, argv) {
  return walk.runCommand(toy, 'verify', (ctx) => verify.runWith(ctx, argv, { modules: walk.NO_MODULES, stage: 1 }));
}

function planRel(toy) {
  return `${toy.ctx.feature.docsRel}/plan.md`;
}

/** Store plan.md as the approved copy of the gate plan, as the approval does. */
function keepApprovedPlan(toy) {
  const ctx = toy.ctx;
  const copy = path.join(ctx.feature.paths.approved, 'plan', ...planRel(toy).split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.copyFileSync(path.join(toy.top, ...planRel(toy).split('/')), copy);
}

function editPlan(toy, from, to) {
  const file = path.join(toy.top, ...planRel(toy).split('/'));
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes(from), from);
  fs.writeFileSync(file, text.replace(from, to));
}

function gateCtx(toy, n) {
  const ctx = ctxFor(toy.repo);
  ctx.gate = { name: 'm' + n, kind: 'milestone', n, args: [] };
  return ctx;
}

test('BK-103: verify --milestone 0 is refused and writes no record', async () => {
  const toy = make();
  const r = await run(toy, ['--milestone', '0']);
  assert.strictEqual(r.error, 'the plan has no milestone M0');
  assert.deepStrictEqual(ctxFor(toy.repo).feature.control.evidence.milestone, {});
});

test('BK-010: the milestone gate lists a card that lost its files line, and a removed card', () => {
  const toy = make();
  keepApprovedPlan(toy);
  editPlan(toy, '- files: src/**, tests/**\n- tests: tests/**\n', '- tests: tests/**\n');
  editPlan(toy, '### T-004 Export the value', '### T-005 Export the value');
  const weakened = milestone.summary(gateCtx(toy, 1)).weakened;
  assert.ok(weakened.includes('card T-002 lost its files line after the plan approval: no scope check for it'), weakened.join('\n'));
  assert.ok(weakened.includes('card T-004 was removed after the plan approval'), weakened.join('\n'));
});

test('BK-010: the finish gate lists widened card files', () => {
  const toy = make();
  keepApprovedPlan(toy);
  editPlan(toy, '- files: src/contracts/**', '- files: src/contracts/**, evil/**');
  const weakened = finish.summary(ctxFor(toy.repo)).weakened;
  assert.ok(weakened.includes('card T-001 files widened after the plan approval: evil/**'), weakened.join('\n'));
});

test('BK-010: verify --final is refused when a card of the approved plan was removed', async () => {
  const toy = make();
  keepApprovedPlan(toy);
  walk.tasksDone(toy, ['T-002'], 1);
  walk.approveGate(toy, 'm1');
  walk.approveGate(toy, 'm2');
  const file = path.join(toy.top, ...planRel(toy).split('/'));
  const text = fs.readFileSync(file, 'utf8');
  const cut = text.indexOf('### T-001');
  fs.writeFileSync(file, text.slice(0, cut) + text.slice(text.indexOf('### T-002')).replace(/### T-003[\s\S]*$/, ''));
  toy.commit('docs: plan');
  const r = await run(toy, ['--final']);
  assert.strictEqual(r.error, 'cards of the approved plan were removed: T-001, T-003, T-004. Put them back in plan.md, or change the plan with /forge:change.');
});

test('BK-007: verify --milestone refuses code that assume-unchanged hides from git status', async () => {
  const toy = make();
  walk.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);
  toy.repo.git(['update-index', '--assume-unchanged', '--', 'src/export.txt']);
  fs.writeFileSync(path.join(toy.top, 'src', 'export.txt'), 'changed\n');
  const r = await run(toy, ['--milestone', 'M1']);
  assert.strictEqual(r.error, 'uncommitted code: src/export.txt. Evidence is for committed code.');
});
