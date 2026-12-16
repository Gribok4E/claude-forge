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

gate.deps.stage = 1;
const runVerify = (toy) => walk.runCommand(toy, 'verify', (ctx) => verify.runWith(ctx, ['--milestone', 'M1'], { modules: walk.NO_MODULES, stage: 1 }));

async function lintResults(ctx) {
  const out = {};
  for (const lint of gate.lints(ctx)) out[lint.name] = await lint.run();
  return out;
}

test('gate-milestone: documents are the test guide and the request files', () => {
  const toy = make();
  const guide = { path: 'docs/toy/test-guide.md', key: 'docs/toy/test-guide.md#guide-part:M1' };
  assert.deepStrictEqual(gate.documents(gateCtx(toy)), [guide]);
  toy.write('docs/toy/http/m1.http', '### M1 step 1: read\n# expect: 200\nGET {{baseUrl}}/value\n');
  toy.write('docs/toy/http/notes.txt', 'x\n');
  assert.deepStrictEqual(gate.documents(gateCtx(toy)), [guide, { path: 'docs/toy/http/m1.http' }]);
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
  assert.match(changed.reason, /ac-tests: stale\. Run: forgectl verify --milestone M1/);
  assert.ok(changed.lines.includes('ac-tests: stale (trace.run is for another code tree). Run: forgectl verify --milestone M1'), changed.lines.join('\n'));
});

test('gate-milestone: each open item names the command that gives its proof, and the refusal text keeps whole commands', () => {
  const toy = make();
  const rows = [
    ['rules-by-example', 'stale', 'rules.linted is for another text of spec.md'],
    ['signals', 'open', 'no signals.linted'],
    ['cold-start', 'open', 'no coldstart.run with mode full'],
    ['follows-design', 'stale', 'diffcheck.run is for another code tree'],
    ['review', 'open', 'no review.checked'],
    ['coverage-and-faults', 'open', 'no sabotage.run'],
  ];
  const donelist = {
    load: () => ({}),
    itemsFor: () => rows.map(([key], index) => ({ item: { id: index + 1, key, title: key }, mode: 'yes' })),
    proofDetail: (item) => {
      const row = rows.find(([key]) => key === item.key);
      return { state: row[1], parts: [{ state: row[1], reason: row[2] }] };
    },
  };
  const modules = { donelist, canary: null, coldstart: null, rules: null, signals: null, launcher: null };
  const ctx = gateCtx(toy);
  assert.deepStrictEqual(gate.standardsCheck(ctx, 1, { stage: 2, modules }).lines, [
    'rules-by-example: stale (rules.linted is for another text of spec.md). Run: forgectl rules lint',
    'signals: open (no signals.linted). Run: forgectl signals lint',
    'cold-start: open (no coldstart.run with mode full). Run: forgectl coldstart',
    'follows-design: stale (diffcheck.run is for another code tree). Run: forgectl verify --milestone M1',
    'review: open (no review.checked). Run: forgectl guide review',
    'coverage-and-faults: open (no sabotage.run). Run: forgectl guide sabotage',
  ]);
  for (const name of ['dev', 'dev.cmd']) fs.rmSync(`${toy.top}/${name}`, { force: true });
  assert.ok(gate.standardsCheck(ctx, 1, { stage: 2, modules }).lines.includes('cold-start: open (no coldstart.run with mode full). Run: forgectl coldstart --if-needed'), 'an existing repo without a launcher');
  toy.repo.git(['checkout', '-q', '--', '.']);

  const before = Object.assign({}, gate.deps);
  Object.assign(gate.deps, { stage: 2, modules });
  try {
    const cannot = gate.canApprove(ctx);
    assert.strictEqual(cannot.ok, false);
    assert.ok(cannot.reason.length <= 220, String(cannot.reason.length));
    assert.match(cannot.reason, /^no green verify for the current code\. Run: forgectl verify --milestone M1; rules-by-example: stale\. Run: forgectl rules lint; signals: open\. Run: forgectl signals lint; and 4 more \(then: forgectl propose m1\)$/);
    assert.strictEqual(cannot.lines.length, 7, 'every reason in full, one per line');
    assert.ok(cannot.lines.includes('signals: open (no signals.linted). Run: forgectl signals lint'));
  } finally {
    delete gate.deps.modules;
    Object.assign(gate.deps, before);
  }
});

test('gate-milestone: weakened keys that the proposal shows do not refuse; the typed approval covers them (run 2: change after M1)', () => {
  const toy = make();
  const donelist = {
    load: () => ({}),
    itemsFor: () => [{ item: { id: 18, key: 'nothing-weakened', title: 'w' }, mode: 'yes' }],
    proofDetail: () => ({ state: 'open', parts: [{ state: 'open', reason: 'weakened without an approval: w:c01c4a, w:959769' }] }),
  };
  const shown = (keys) => ({ stage: 2, modules: { donelist, canary: null, coldstart: null, diffcheck: { weakenedOpen: () => keys.map((key) => ({ key })) } } });
  const ctx = gateCtx(toy);
  assert.deepStrictEqual(gate.standardsCheck(ctx, 1, shown(['w:c01c4a', 'w:959769', 'w:77164f'])), { ok: true, lines: [] });
  assert.deepStrictEqual(gate.standardsCheck(ctx, 1, shown(['w:c01c4a'])).ok, false, 'a key the proposal does not show still refuses');
  assert.deepStrictEqual(gate.standardsCheck(ctx, 1, { stage: 2, modules: { donelist, canary: null, coldstart: null, diffcheck: null } }).ok, false);
});

test('gate-milestone: a task that the plan withdrew or no longer holds is not listed without a red proof', () => {
  const toy = make();
  const ctx0 = ctxFor(toy.repo);
  for (const task of ['T-001', 'T-003']) {
    ctx0.append('task.started', { task, milestone: 1, enabling: true, checkout: '.' });
    ctx0.append('task.green', { task, verdict: 'pass', ok: true, tree: ctx0.live.tree(), run: 'r-0000', redRun: null, attempt: 1, flaky: [], protectedChanged: [] });
    ctx0.append('task.committed', { task, commit: 'fixture', tree: ctx0.live.tree() });
  }
  const line = (ctx) => gate.summary(ctx).extra.find((item) => item.startsWith('Tasks without a red proof'));
  assert.strictEqual(line(gateCtx(toy)), 'Tasks without a red proof: T-001, T-003');
  const plan = `${toy.ctx.feature.docsRel}/plan.md`;
  const text = toy.repo.read(plan);
  assert.ok(text.includes('### T-001 Contracts'));
  toy.write(plan, text.replace('### T-001 Contracts', '### T-001 (withdrawn) Contracts'));
  assert.strictEqual(line(gateCtx(toy)), 'Tasks without a red proof: T-003');
  toy.write(plan, toy.repo.read(plan).replace(/### T-003 [^\n]*\n/, '### T-005 Other\n'));
  assert.strictEqual(line(gateCtx(toy)), undefined);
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
  assert.deepStrictEqual(s.extra.slice(-2), ['Test it: docs/toy/test-guide.md, part M1', 'Then type the last line of this proposal (/forge:approve m1 and its id), or write what is wrong.']);
  assert.ok(s.weakened.some((line) => /^verify steps that did not run: lessons, diffcheck, /.test(line)));
  assert.ok(s.notVerified.length <= 9);
  assert.ok(s.notVerified.includes('AC-002.1 has no automated test: it is checked by hand.'));
  assert.deepStrictEqual([s.sourcesNotChecked, s.veto], [[], []]);
  ctx0.append('task.red', { task: 'T-099', milestone: 1, tests: {}, run: 'r-0000', failed: [], acs: [], unchanged: ['AC-001.2'], decision: 'D-001' });
  assert.ok(gate.summary(gateCtx(toy)).weakened.includes('IDs without a new failing test, unchanged by decision D-001 (T-099): AC-001.2'), 'an --unchanged red record is listed at the gate');

  const proposed = await walk.runCommand(toy, 'propose', (ctx) => propose.run(ctx, ['m1']));
  assert.strictEqual(proposed.code, 0, proposed.lines.join('\n') + (proposed.error || ''));
  assert.ok(proposed.lines.some((line) => line.includes('/forge:approve m1')), proposed.lines.join('\n'));
  assert.ok(proposed.lines.length <= 40);
  const event = store.lastEvent(ctxFor(toy.repo), 'gate.proposed', (item) => item.data.gate === 'm1');
  assert.deepStrictEqual(Object.keys(event.data.hashes), ['docs/toy/test-guide.md#guide-part:M1']);
  assert.strictEqual(ctxFor(toy.repo).state().awaited, 'm1');

  toy.write('src/value.txt', 'changed\n');
  toy.commit('a change after the proposal');
  const refused = await walk.runCommand(toy, 'propose', (ctx) => propose.run(ctx, ['m1']));
  assert.ok(refused.lines.concat(refused.error || '').join('\n').includes('no green verify for the current code'), refused.lines.join('\n'));
});

test('gate-milestone: a sabotage proof with 0 faults is named in the summary, and it is refused when the milestone changed code', async () => {
  const toy = make();
  loop.heldFixture(ctxFor(toy.repo), 1);
  walk.writeGuide(toy);
  const proof = () => {
    const ctx = ctxFor(toy.repo);
    ctx.append('sabotage.run', { milestone: 'M1', tree: ctx.live.tree(), ok: true, control: 'green', planned: 0, killed: 0, guards: [] });
  };
  assert.strictEqual((await runVerify(toy)).code, 0);
  proof();
  const line = /^Planted faults: none, no code file changed since the start of the milestone, [0-9a-f]{7}$/;
  assert.ok(gate.summary(gateCtx(toy)).extra.some((item) => line.test(item)), gate.summary(gateCtx(toy)).extra.join('\n'));
  assert.strictEqual(gate.canApprove(gateCtx(toy)).ok, true);

  toy.write('src/extra.js', 'module.exports = (x) => x > 1;\n');
  toy.commit('code of M1');
  proof();
  assert.ok(!gate.summary(gateCtx(toy)).extra.some((item) => line.test(item)));
  const refused = gate.canApprove(gateCtx(toy));
  assert.strictEqual(refused.ok, false);
  assert.ok(refused.lines.includes('sabotage: the proof of M1 has 0 planted faults, but M1 changed 1 code file. Run: forgectl sabotage plan'), refused.lines.join('\n'));
});

test('gate-milestone: the built plugin asks for the proofs of every stage, with the real done list', async () => {
  const toy = make();
  loop.heldFixture(ctxFor(toy.repo), 1);
  walk.writeGuide(toy);
  assert.strictEqual((await runVerify(toy)).code, 0);
  assert.strictEqual(gate.canApprove(gateCtx(toy)).ok, true);
  delete gate.deps.stage;
  try {
    const real = gate.standardsCheck(gateCtx(toy), 1);
    assert.strictEqual(real.ok, false);
    assert.ok(real.lines.includes('red-before-green: open (no diffcheck.run). Run: forgectl verify --milestone M1'), real.lines.join('\n'));
    assert.ok(real.lines.includes('coverage-and-faults: open (no sabotage.run). Run: forgectl guide sabotage'));
    assert.ok(real.lines.includes('cold-start: open (no coldstart.run with mode full). Run: forgectl coldstart'));
    assert.ok(real.lines.every((line) => !/forge stage/.test(line)));
    assert.strictEqual(gate.canApprove(gateCtx(toy)).ok, false);
  } finally {
    gate.deps.stage = 1;
  }
});

test('gate-milestone: the summary lists the lesson check hits of the verify run', async () => {
  const toy = make();
  loop.heldFixture(ctxFor(toy.repo), 1);
  const hits = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `L-00${n}`, level: 'warn', file: 'src/value.txt', line: n, text: `hit ${n}` }));
  let noted = 0;
  const modules = Object.assign({}, walk.NO_MODULES, { 'lesson-checks': { run: () => ({ ran: 6, blocked: false, broken: [], hits }) }, launcher: { noteDevFolder: () => { noted += 1; } } });
  const run = await walk.runCommand(toy, 'verify', (ctx) => verify.runWith(ctx, ['--milestone', 'M1'], { modules, stage: 2 }));
  assert.strictEqual(run.code, 0, run.lines.join('\n') + (run.error || ''));
  assert.strictEqual(noted, 1, 'the .dev folder is noted once, after the first launcher line');
  const lines = gate.summary(gateCtx(toy)).extra.filter((line) => line.startsWith('lesson check: '));
  assert.deepStrictEqual(lines, [
    'lesson check: warn L-001 src/value.txt:1 hit 1', 'lesson check: warn L-002 src/value.txt:2 hit 2', 'lesson check: warn L-003 src/value.txt:3 hit 3',
    'lesson check: warn L-004 src/value.txt:4 hit 4', 'lesson check: ... and 2 more hits (forgectl lessons check)',
  ]);
});

test('gate-milestone: a cold start event is no proof when the record of the code is red, dirty or below the stored level', () => {
  const toy = make();
  const donelist = {
    load: () => ({}),
    itemsFor: () => [{ item: { id: 6, key: 'cold-start', title: 'Cold start' }, mode: 'yes' }],
    proofDetail: () => ({ state: 'proven', parts: [] }),
  };
  const seen = [];
  const withVerdict = (verdict) => ({ stage: 2, modules: { donelist, canary: null, coldstart: { coldstartVerdict: (ctx, tree) => { seen.push(tree); return verdict; } } } });
  const ctx = gateCtx(toy);
  assert.deepStrictEqual(gate.standardsCheck(ctx, 1, withVerdict({ ok: true, reason: 'cold start is green' })), { ok: true, lines: [] });
  assert.deepStrictEqual(seen, [ctx.live.tree()]);
  assert.deepStrictEqual(gate.standardsCheck(ctx, 1, withVerdict({ ok: false, reason: 'level dropped from 3 to 2' })), { ok: false, lines: ['cold-start: level dropped from 3 to 2. Run: forgectl coldstart'] });
  assert.deepStrictEqual(gate.standardsCheck(ctx, 1, { stage: 2, modules: { donelist, canary: null, coldstart: null } }), { ok: true, lines: [] });
  const real = require('../scripts/lib/coldstart').coldstartVerdict(ctx, ctx.live.tree());
  assert.deepStrictEqual(real, { ok: false, reason: 'no cold start record for this code' }, 'the shape of the real module');
});

test('gate-milestone: the approval hashes only the part M<N> of the test guide; a later part or "## Final" does not change it', () => {
  const live = require('../scripts/lib/live');
  const toy = make();
  const key = 'docs/toy/test-guide.md#guide-part:M1';
  toy.write('docs/toy/test-guide.md', '# Manual test guide: toy\n\n## M1: first\n\n### Steps\n\n1. one\n');
  const before = live.hashKey(toy.repo.top, key);
  assert.match(before, /^sha256:[0-9a-f]{64}$/);
  toy.write('docs/toy/test-guide.md', '# Manual test guide: toy\n\n## M1: first\n\n### Steps\n\n1. one\n\n## M2: second\n\n1. two\n\n## Final\n\nall\n');
  assert.strictEqual(live.hashKey(toy.repo.top, key), before);
  toy.write('docs/toy/test-guide.md', '# Manual test guide: toy\n\n## M1: first\n\n### Steps\n\n1. one, changed\n');
  assert.notStrictEqual(live.hashKey(toy.repo.top, key), before);
  assert.strictEqual(live.hashKey(toy.repo.top, 'docs/toy/test-guide.md#guide-part:M3'), null);
  assert.strictEqual(live.hashKey(toy.repo.top, 'docs/toy/test-guide.md#guide-part:../x'), null);
});
