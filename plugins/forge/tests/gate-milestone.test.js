'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const loop = require('./fixtures/05b-task-loop/loop');
const walk = require('./fixtures/05c-verify-gate-done/walk');
const { ctxFor } = require('./helpers/store');
const verify = require('../scripts/commands/verify');
const propose = require('../scripts/commands/propose');
const gate = require('../scripts/gates/milestone');
const store = require('../scripts/lib/store');

const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

function make() {
  const toy = walk.makeWalk();
  toys.push(toy);
  walk.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);
  return toy;
}

function gateCtx(toy, n) {
  const ctx = ctxFor(toy.repo);
  ctx.gate = { name: 'm' + (n || 1), kind: 'milestone', n: n || 1, args: [] };
  return ctx;
}

const runVerify = (toy) => walk.runCommand(toy, 'verify', (ctx) => verify.runWith(ctx, ['--milestone', 'M1'], { modules: walk.NO_MODULES, stage: 1 }));

async function lintResults(ctx) {
  const out = {};
  for (const lint of gate.lints(ctx)) out[lint.name] = await lint.run();
  return out;
}

test('gate-milestone: documents are the test guide and the request files', () => {
  const toy = make();
  assert.deepStrictEqual(gate.documents(gateCtx(toy)), [{ path: 'docs/toy/test-guide.md' }]);
  toy.write('docs/toy/http/m1.http', '### M1 step 1: read\n# expect: 200\nGET {{baseUrl}}/value\n');
  toy.write('docs/toy/http/notes.txt', 'x\n');
  assert.deepStrictEqual(gate.documents(gateCtx(toy)), [{ path: 'docs/toy/test-guide.md' }, { path: 'docs/toy/http/m1.http' }]);
});

test('gate-milestone: lints are red without a green verify, a held test record and a guide; green with them', async () => {
  const toy = make();
  const red = await lintResults(gateCtx(toy));
  assert.deepStrictEqual(Object.keys(red), ['change', 'committed', 'evidence', 'standards', 'testguide', 'findings', 'retro']);
  assert.deepStrictEqual(red.evidence, { ok: false, lines: ['no green verify for the current code. Run: forgectl verify --milestone M1'] });
  assert.strictEqual(red.standards.ok, false);
  assert.ok(red.standards.lines.includes('second-author: open (no acceptance.held). Run: forgectl guide build'), red.standards.lines.join('\n'));
  assert.ok(red.standards.lines.some((line) => /^ac-tests: open \(no trace\.run\)\. Run: forgectl verify --milestone M1$/.test(line)));
  assert.deepStrictEqual(red.testguide, { ok: false, lines: ['docs/toy/test-guide.md does not exist. Write the part of M1 from templates/test-guide.md'] });
  assert.deepStrictEqual([red.retro.ok, red.retro.warn], [false, true]);
  const cannot = gate.canApprove(gateCtx(toy));
  assert.strictEqual(cannot.ok, false);
  assert.match(cannot.reason, /^no green verify for the current code\. Run: forgectl verify --milestone M1; /);

  loop.heldFixture(ctxFor(toy.repo), 1);
  walk.writeGuide(toy, walk.GUIDE.replace('### Clean up', '### The end'));
  assert.strictEqual((await runVerify(toy)).code, 0);
  const mid = await lintResults(gateCtx(toy));
  assert.deepStrictEqual(mid.testguide, { ok: false, lines: ['test guide: the heading "### Clean up" is missing'] });
  walk.writeGuide(toy);
  const green = await lintResults(gateCtx(toy));
  for (const name of ['change', 'committed', 'evidence', 'standards', 'testguide', 'findings']) assert.deepStrictEqual(green[name], { ok: true, lines: [] }, name);
  assert.deepStrictEqual(gate.canApprove(gateCtx(toy)), { ok: true, reason: '' });

  toy.write('docs/toy/test-guide.md', walk.GUIDE + '\nMore.\n');
  const dirty = await lintResults(gateCtx(toy));
  assert.strictEqual(dirty.committed.ok, false);
});

test('gate-milestone: canApprove is false after a code change, also for an untracked file', async () => {
  const toy = make();
  loop.heldFixture(ctxFor(toy.repo), 1);
  assert.strictEqual((await runVerify(toy)).code, 0);
  assert.strictEqual(gate.canApprove(gateCtx(toy)).ok, true);

  toy.write('src/untracked.txt', 'x\n');
  const untracked = gate.canApprove(gateCtx(toy));
  assert.strictEqual(untracked.ok, false);
  assert.match(untracked.reason, /^no green verify for the current code\. Run: forgectl verify --milestone M1/);
  fs.rmSync(`${toy.top}/src/untracked.txt`);
  assert.strictEqual(gate.canApprove(gateCtx(toy)).ok, true);

  toy.write('src/value.txt', 'changed\n');
  toy.commit('T-009 a change after the verify run');
  const changed = gate.canApprove(gateCtx(toy));
  assert.strictEqual(changed.ok, false);
  assert.match(changed.reason, /no green verify for the current code/);
  assert.match(changed.reason, /ac-tests: stale \(trace\.run is for another code tree\)/);
});

test('gate-milestone: the summary and a real proposal', async () => {
  const toy = make();
  loop.heldFixture(ctxFor(toy.repo), 1);
  const ctx0 = ctxFor(toy.repo);
  ctx0.append('task.started', { task: 'T-001', milestone: 1, enabling: true, checkout: '.' });
  ctx0.append('task.green', { task: 'T-001', verdict: 'pass', ok: true, tree: ctx0.live.tree(), run: 'r-0000', redRun: null, attempt: 1, flaky: [], protectedChanged: [] });
  ctx0.append('task.committed', { task: 'T-001', commit: 'fixture', tree: ctx0.live.tree() });
  walk.writeGuide(toy);
  assert.strictEqual((await runVerify(toy)).code, 0);

  const s = gate.summary(gateCtx(toy));
  assert.strictEqual(s.what[0], 'M1: The value is stored');
  assert.strictEqual(s.what[1], 'demo: via cli: run ./dev show and read the value');
  assert.match(s.what[2], /^code tree [0-9a-f]{7}, verify run r-0001$/);
  assert.strictEqual(s.what[3], 'ACs: 3 automated green, 1 manual, 0 not verifiable here, 0 without proof');
  assert.ok(s.extra.length <= 20);
  assert.ok(s.extra.some((line) => /^check\s+ok   5 tests, 0 failed, 0 skipped$/.test(line)), s.extra.join('\n'));
  assert.ok(s.extra.includes('Tasks without a red proof: T-001'));
  assert.deepStrictEqual(s.extra.slice(-2), ['Test it: docs/toy/test-guide.md, part M1', 'Then type /forge:approve m1, or write what is wrong.']);
  assert.ok(s.weakened.some((line) => /^verify steps that did not run: lessons, diffcheck, /.test(line)));
  assert.ok(s.notVerified.length <= 9);
  assert.ok(s.notVerified.includes('AC-002.1 has no automated test: it is checked by hand.'));
  assert.deepStrictEqual([s.sourcesNotChecked, s.veto], [[], []]);

  const proposed = await walk.runCommand(toy, 'propose', (ctx) => propose.run(ctx, ['m1']));
  assert.strictEqual(proposed.code, 0, proposed.lines.join('\n') + (proposed.error || ''));
  assert.ok(proposed.lines.some((line) => line.includes('/forge:approve m1')), proposed.lines.join('\n'));
  assert.ok(proposed.lines.length <= 40);
  const event = store.lastEvent(ctxFor(toy.repo), 'gate.proposed', (item) => item.data.gate === 'm1');
  assert.deepStrictEqual(Object.keys(event.data.hashes), ['docs/toy/test-guide.md']);
  assert.strictEqual(ctxFor(toy.repo).state().awaited, 'm1');

  toy.write('src/value.txt', 'changed\n');
  toy.commit('a change after the proposal');
  const refused = await walk.runCommand(toy, 'propose', (ctx) => propose.run(ctx, ['m1']));
  assert.ok(refused.lines.concat(refused.error || '').join('\n').includes('no green verify for the current code'), refused.lines.join('\n'));
});
