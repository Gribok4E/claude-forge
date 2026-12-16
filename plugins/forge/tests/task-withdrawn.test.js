'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const loop = require('./fixtures/05b-task-loop/loop');
const taskloop = require('../scripts/lib/taskloop');

const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const HEAD = '### T-002 Store the value\n';
const GONE = '### T-002 (withdrawn)\n- merged-into: T-003\n';

async function opened() {
  const toy = loop.makeLoop();
  toys.push(toy);
  taskloop.start(toy.ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(toy.ctx, 'T-001');
  toy.commit('T-001 contracts');
  loop.heldFixture(toy.ctx, 1);
  return toy;
}

function retitle(toy, from, to) {
  const rel = `${toy.ctx.feature.docsRel}/plan.md`;
  const text = toy.repo.read(rel);
  assert.ok(text.includes(from), from);
  toy.write(rel, text.replace(from, to));
  toy.commit('docs: plan');
}

const told = async (fn) => {
  const err = await loop.refusalOf(fn);
  assert.ok(err, 'the call must be refused');
  return `${err.code}: ${err.message}`;
};

test('a card withdrawn while its task is open: every task command names the card and the way back, and the way back works', async () => {
  const toy = await opened();
  taskloop.start(toy.ctx, 'T-002');
  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/value.txt | new\nAC_001_2 refuses an empty text | src/refuse.txt | yes\n');
  await taskloop.red(toy.ctx, 'T-002');
  retitle(toy, HEAD, GONE);
  assert.match(taskloop.nextStep(toy.fresh()).line, /^Task T-002 is red .*forgectl task green T-002/);
  assert.match(await told(() => taskloop.start(toy.fresh(), 'T-003')), /task T-002 is open \(red\)/);
  const way = 'ENOTASK: the card of T-002 has "(withdrawn)" in its title, but the task is open (red). '
    + 'Way back: write its old title in plan.md again ("### T-002 <title>") and commit plan.md. Then: forgectl task green T-002. Withdraw a card only when its task is not open.';
  for (const call of ['green', 'red', 'start']) assert.strictEqual(await told(() => taskloop[call](toy.fresh(), 'T-002')), way, call);

  retitle(toy, GONE, HEAD);
  toy.write('src/value.txt', 'new\n');
  toy.write('src/refuse.txt', 'yes\n');
  assert.strictEqual((await taskloop.green(toy.fresh(), 'T-002')).ok, true);
  toy.commit('T-002 store');
  assert.strictEqual(taskloop.start(toy.fresh(), 'T-003').ok, true, 'the next task starts');
});

test('a withdrawn card with no open task cannot start: the text names where its work is; an ID with no card stays unknown', async () => {
  const toy = await opened();
  retitle(toy, HEAD, GONE);
  assert.strictEqual(await told(() => taskloop.start(toy.fresh(), 'T-002')), 'ENOTASK: the card of T-002 is withdrawn in plan.md. Its work is in: T-003');
  assert.strictEqual(await told(() => taskloop.start(toy.fresh(), 'T-099')), 'ENOTASK: unknown task T-099');
});
