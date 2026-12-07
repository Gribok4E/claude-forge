'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const loop = require('./fixtures/05b-task-loop/loop');
const walk = require('./fixtures/05c-verify-gate-done/walk');
const { ctxFor } = require('./helpers/store');
const command = require('../scripts/commands/rework');
const verify = require('../scripts/commands/verify');
const gate = require('../scripts/gates/milestone');
const evidence = require('../scripts/lib/evidence');
const store = require('../scripts/lib/store');
const taskloop = require('../scripts/lib/taskloop');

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

const rework = (toy, argv) => walk.runCommand(toy, 'rework', (ctx) => command.run(ctx, argv));
const runVerify = (toy) => walk.runCommand(toy, 'verify', (ctx) => verify.runWith(ctx, ['--milestone', 'M1'], { modules: walk.NO_MODULES, stage: 1 }));

test('rework: usage and refusals', async () => {
  const toy = make();
  assert.deepStrictEqual(command.parseArgs(['M2', '--reason', 'step 4 shows the old total']), { target: 'M2', reason: 'step 4 shows the old total' });
  for (const bad of [['M1', 'M2'], ['two'], ['--why', 'x'], ['--reason']]) assert.throws(() => command.parseArgs(bad), (err) => err.exit === 2, JSON.stringify(bad));
  const none = await rework(toy, []);
  assert.deepStrictEqual([none.code, none.error], [1, '--reason is required']);
  assert.strictEqual((await rework(toy, ['--reason', '   '])).error, '--reason is required');
  assert.strictEqual((await rework(toy, ['--reason', 'the total is wrong'])).error, 'M1 has no finished task');
  assert.strictEqual((await rework(toy, ['M9', '--reason', 'the total is wrong'])).error, 'the plan has no milestone M9');
  walk.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);
  walk.approveGate(toy, 'm1');
  assert.strictEqual((await rework(toy, ['M1', '--reason', 'the total is wrong'])).error, 'nothing to rework: M1 is approved. Use /forge:fix or /forge:change.');
  assert.strictEqual(store.events(ctxFor(toy.repo), { type: 'rework.started' }).length, 0);
});

test('rework: stale evidence, withdrawn proposal, no reuse of the old record, third time STOP', async () => {
  const toy = make();
  walk.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);
  assert.strictEqual((await runVerify(toy)).code, 0);
  const before = ctxFor(toy.repo);
  store.append(before, 'gate.proposed', { gate: 'm1', hashes: { tree: 'fixture' }, tree: before.live.tree() });
  assert.strictEqual(gate.evidenceCheck(ctxFor(toy.repo), 1).ok, true);
  assert.ok(ctxFor(toy.repo).feature.control.gates.m1.proposed);

  const first = await rework(toy, ['--reason', 'step 4 of the guide\nshows the old total']);
  assert.strictEqual(first.code, 0, first.error);
  assert.strictEqual(first.lines[0], 'M1 rework 1 recorded. Evidence of M1 is stale. The proposal of gate m1 is withdrawn.');
  assert.strictEqual(first.lines[1], 'next:');
  assert.match(first.lines[2], /^ 1 add a task card below the marker in plan\.md: milestone M1/);
  assert.strictEqual(first.lines.length, 6);
  const [event] = store.events(ctxFor(toy.repo), { type: 'rework.started' });
  assert.deepStrictEqual(event.data, { milestone: 1, reason: 'step 4 of the guide shows the old total', count: 1 });

  const after = ctxFor(toy.repo);
  assert.strictEqual(after.feature.control.gates.m1.proposed, null);
  assert.strictEqual(store.evidenceState(after, { milestone: 1 }), 'none');
  const noCommit = { ok: false, lines: ['rework 1 of M1: no commit since the feedback of the user ("step 4 of the guide shows the old total"). Fix it first. Run: forgectl next'] };
  assert.deepStrictEqual(gate.evidenceCheck(after, 1), noCommit);
  assert.deepStrictEqual(taskloop.nextStep(after), {
    guide: 'milestone',
    line: 'Rework 1 of M1: "step 4 of the guide shows the old total". Next: add a task card for the case of the user (below the marker of plan.md, milestone M1), then: forgectl task start <T>',
  });
  assert.strictEqual(evidence.isStale(after, evidence.read(after, 'r-0001')), true);
  assert.match(fs.readFileSync(`${toy.top}/docs/toy/verify.md`, 'utf8'), /- rework of M1: 1/);

  const again = await runVerify(toy);
  assert.strictEqual(again.code, 0);
  assert.match(again.lines[0], /^M1 verify \(run r-0002\)/);
  assert.deepStrictEqual(gate.evidenceCheck(ctxFor(toy.repo), 1), noCommit, 'a green verify with no change is no answer to the feedback');
  toy.write('docs/toy/test-guide.md', 'the new total\n');
  toy.commit('docs: the guide shows the new total');
  assert.strictEqual(gate.evidenceCheck(ctxFor(toy.repo), 1).ok, true);

  assert.strictEqual((await rework(toy, ['M1', '--reason', 'still the old total'])).lines[0].startsWith('M1 rework 2 recorded.'), true);
  const third = await rework(toy, ['m1', '--reason', 'and again']);
  assert.strictEqual(third.code, 0);
  assert.deepStrictEqual(third.lines.slice(0, 2), [
    'M1 rework 3 recorded. Evidence of M1 is stale. The proposal of gate m1 is withdrawn.',
    'STOP: three rejections of M1. Do not patch again. Ask the user what is wrong at the root.',
  ]);
  assert.strictEqual(store.events(ctxFor(toy.repo), { type: 'rework.started' }).pop().data.count, 3);
});
