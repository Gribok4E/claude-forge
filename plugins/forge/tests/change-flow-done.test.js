'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const loop = require('./fixtures/05b-task-loop/loop');
const walk = require('./fixtures/05c-verify-gate-done/walk');
const { ctxFor, approveFixture } = require('./helpers/store');
const verify = require('../scripts/commands/verify');
const done = require('../scripts/lib/done');

const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const runFinal = (toy) => walk.runCommand(toy, 'verify', (ctx) => verify.runWith(ctx, ['--final'], { modules: walk.NO_MODULES, stage: 1 }));

/** A walk toy with every task done, m1 and m2 approved and a green final run: READY. */
async function ready() {
  const toy = walk.makeWalk();
  toys.push(toy);
  walk.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);
  walk.tasksDone(toy, ['T-004'], 2);
  walk.approveGate(toy, 'm1');
  walk.approveGate(toy, 'm2');
  const final = await runFinal(toy);
  assert.strictEqual(final.code, 0, final.lines.join('\n') + (final.error || ''));
  assert.strictEqual(done.verdict(ctxFor(toy.repo), { stage: 1 }).state, 'ready');
  return toy;
}

test('BK-026: code changed after the finish approval is not DONE again after a new final run', async () => {
  const toy = await ready();
  const ctx = ctxFor(toy.repo);
  approveFixture(ctx, 'finish', {}, { tree: ctx.live.tree() });
  assert.strictEqual(done.verdict(ctxFor(toy.repo), { stage: 1 }).state, 'done');
  toy.write('src/extra.txt', 'extra\n');
  toy.commit('a change after done');
  const again = await runFinal(toy);
  assert.strictEqual(again.code, 0, again.lines.join('\n') + (again.error || ''));
  const result = done.verdict(ctxFor(toy.repo), { stage: 1 });
  assert.strictEqual(result.state, 'not-done');
  assert.deepStrictEqual(result.open.map((row) => row.key), ['finish-approval']);
  assert.match(result.open[0].text, /\/forge:fix/);
});

test('BK-006 and BK-096: a final run for another approved contract or baseline is open, not READY', async () => {
  const toy = await ready();
  const finalreport = { finalEvidence: () => 'other-contract' };
  const result = done.verdict(ctxFor(toy.repo), { stage: 1, modules: { finalreport } });
  assert.strictEqual(result.state, 'not-done');
  assert.deepStrictEqual(result.open.map((row) => [row.key, row.text]), [['fresh-final-run', 'the final evidence is for another approved plan or baseline. Run: forgectl verify --final']]);
});

test('BK-118: an open item that is not in the list counts in the total too', async () => {
  const toy = await ready();
  const cleaner = { check: () => ({ ok: false, leftovers: [{ id: 'c-1', kind: 'branch', ref: 'forge/other/stray' }] }) };
  const ctx = ctxFor(toy.repo);
  const rows = done.items(ctx, 'finish', { stage: 1 });
  const result = done.verdict(ctx, { stage: 1, modules: { cleaner } });
  assert.deepStrictEqual(result.open.map((row) => row.key), ['workspace-clean']);
  assert.strictEqual(result.total, rows.length + (rows.some((row) => row.key === 'workspace-clean') ? 0 : 1));
  assert.ok(result.open.length <= result.total);
});

test('BK-079: READY counts only the proven items as proven', async () => {
  const toy = await ready();
  const result = done.verdict(ctxFor(toy.repo), { stage: 1 });
  const rows = done.items(ctxFor(toy.repo), 'finish', { stage: 1 });
  assert.strictEqual(result.proven, rows.filter((row) => row.state === 'proven').length);
  assert.ok(result.proven < result.total, 'stage 1 leaves items not verified');
  assert.match(done.headLine(result), new RegExp(`^READY: ${result.proven} of ${result.total} items proven for the current code`));
  assert.match(done.headLine({ state: 'ready', proven: 14, total: 16, notVerified: 2, open: [], proposed: false }), /^READY: 14 of 16 items proven for the current code, 2 not verified\./);
});
