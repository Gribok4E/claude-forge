'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const loop = require('./fixtures/05b-task-loop/loop');
const walk = require('./fixtures/05c-verify-gate-done/walk');
const { ctxFor } = require('./helpers/store');
const command = require('../scripts/commands/done');
const verify = require('../scripts/commands/verify');
const done = require('../scripts/lib/done');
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
  return toy;
}

const runDone = (toy, argv) => walk.runCommand(toy, 'done', (ctx) => command.runWith(ctx, argv || [], { stage: 1 }));
const runFinal = (toy) => walk.runCommand(toy, 'verify', (ctx) => verify.runWith(ctx, ['--final'], { modules: walk.NO_MODULES, stage: 1 }));
const checked = (toy) => store.events(ctxFor(toy.repo), { type: 'done.checked' });

test('done: not-done, ready, done on the walk fixture; a code change makes it not-done again', async () => {
  const toy = make();
  walk.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);

  const open = await runDone(toy);
  assert.strictEqual(open.code, 1);
  assert.match(open.lines[0], /^NOT DONE: (\d+) of (\d+) items open, \d+ not verified$/);
  assert.strictEqual(open.lines[1], 'open:');
  const keys = open.lines.slice(2).filter((line) => /^\s+\d+ /.test(line)).map((line) => line.trim().split(/\s+/)[1]);
  for (const key of ['ac-tests', 'fresh-final-run', 'gates-approved', 'not-verified-list']) assert.ok(keys.includes(key), key + ' in ' + keys.join(','));
  assert.ok(open.lines.some((line) => /gates-approved\s+gate m1 is not approved; gate m2 is not approved/.test(line)), open.lines.join('\n'));
  assert.match(open.lines[open.lines.length - 1], /^not verified: \d+ \(forgectl verify --status\)$/);
  assert.ok(!open.lines.join('\n').includes('100%'));
  assert.ok(open.lines.length <= 40);
  assert.deepStrictEqual(checked(toy).map((event) => event.data.state), ['not-done']);
  assert.deepStrictEqual(checked(toy)[0].data.open, keys);

  const quiet = await runDone(toy, ['--quiet']);
  assert.deepStrictEqual([quiet.code, quiet.lines.length], [1, 1]);
  assert.strictEqual(checked(toy).length, 1);
  assert.match(done.stopLine(ctxFor(toy.repo), { stage: 1 }), /^forge: NOT DONE: [a-z-]+: .+; \d+ more\. forgectl done$/);

  walk.tasksDone(toy, ['T-004'], 2);
  walk.approveGate(toy, 'm1');
  walk.approveGate(toy, 'm2');
  const final = await runFinal(toy);
  assert.strictEqual(final.code, 0, final.lines.join('\n') + (final.error || ''));
  const ready = await runDone(toy);
  assert.strictEqual(ready.code, 0, ready.lines.join('\n'));
  const head = /^READY: (\d+) of (\d+) items proven for the current code, \d+ not verified\. Next: forgectl propose finish; then the user types the line that it prints$/.exec(ready.lines[0]);
  assert.ok(head, ready.lines[0]);
  assert.ok(Number(head[1]) <= Number(head[2]), 'the proven count is never above the total');
  assert.deepStrictEqual(checked(toy).map((event) => event.data.state), ['not-done', 'ready']);
  assert.match(done.stopLine(ctxFor(toy.repo), { stage: 1 }), /^forge: READY: 0 open, \d+ not verified\. forgectl done$/);
  assert.match(done.stopLine(ctxFor(toy.repo)), /^forge: NOT DONE: red-before-green: no diffcheck\.run; \d+ more\. forgectl done$/, 'the built plugin asks for the proofs of every stage');
  const real = done.verdict(ctxFor(toy.repo));
  assert.strictEqual(real.state, 'not-done');
  assert.ok(real.open.every((row) => !/forge stage/.test(row.text)), 'no item is skipped by a stage');
  for (const key of ['coverage-and-faults', 'cold-start', 'review']) assert.ok(real.open.some((row) => row.key === key), key);
  assert.ok(done.verdict(ctxFor(toy.repo), { stage: 1 }).notVerified >= 3);

  walk.approveGate(toy, 'finish');
  const finished = await runDone(toy);
  assert.strictEqual(finished.code, 0);
  assert.match(finished.lines[0], /^DONE: the finish gate is approved and the evidence is for the current code, \d+ not verified$/);
  assert.strictEqual(done.verdict(ctxFor(toy.repo), { stage: 1 }).state, 'done');

  toy.write('src/late.txt', 'late\n');
  toy.commit('a late change');
  const late = await runDone(toy);
  assert.strictEqual(late.code, 1);
  assert.ok(late.lines.some((line) => /fresh-final-run\s+verify\.recorded is for another code tree/.test(line)), late.lines.join('\n'));
  assert.deepStrictEqual(checked(toy).map((event) => event.data.state), ['not-done', 'ready', 'done', 'not-done']);
});

test('done: findings of the open fix, leftovers of forge and an unapproved weakened item are open with their next step', () => {
  const toy = make();
  const ctx = ctxFor(toy.repo);
  const donelist = {
    load: () => [],
    itemsFor: () => [{ item: { id: 18, key: 'nothing-weakened', title: 'w' }, mode: 'yes' }, { item: { id: 20, key: 'review', title: 'r' }, mode: 'yes' }],
    proofDetail: (item) => (item.key === 'review' ? { state: 'proven', parts: [] } : { state: 'open', parts: [{ state: 'open', reason: 'weakened without an approval: w:d282ec' }] }),
  };
  const asked = [];
  const findings = { list: (c, filter) => { asked.push(filter); return [{ id: 'FD-004' }, { id: 'FD-005' }]; } };
  const cleaner = { check: () => ({ ok: false, leftovers: [{ id: 'c-1', kind: 'temp', ref: '/tmp/x' }] }) };
  const modules = { donelist, findings, cleaner, notverified: null };
  const none = done.verdict(ctx, { stage: 1, modules });
  assert.deepStrictEqual(none.open.map((row) => row.key), ['nothing-weakened', 'workspace-clean'], 'no fix is open: the findings are not asked');
  assert.deepStrictEqual(asked, []);
  assert.match(none.open[0].text, /^weakened without an approval: w:d282ec\. Give a reason: forgectl diffcheck reason <key> "<why>"; the next approval \(m<N> or finish\) covers it$/);
  assert.strictEqual(none.open[1].text, '1 leftover(s) of forge (temp /tmp/x). Run: forgectl clean, then forgectl clean --check');
  assert.strictEqual(none.open[1].id, 30);
  const blocked = { check: () => ({ ok: false, leftovers: [{ id: 'prune', kind: 'worktree', ref: '1 worktree record(s)', blocked: true }] }) };
  const hand = done.verdict(ctx, { stage: 1, modules: Object.assign({}, modules, { cleaner: blocked }) }).open.find((row) => row.key === 'workspace-clean');
  assert.strictEqual(hand.text, '1 leftover(s) of forge (worktree 1 worktree record(s)). Run: forgectl clean --check', 'forgectl clean cannot remove it here');

  ctx.append('fix.opened', { n: 2, kind: 'bug', ref: null });
  const fix = done.verdict(ctxFor(toy.repo), { stage: 1, modules });
  assert.deepStrictEqual(fix.open.map((row) => [row.id, row.key]), [[18, 'nothing-weakened'], [20, 'review'], [30, 'workspace-clean']]);
  assert.strictEqual(fix.open[1].text, '2 open finding(s) of fix 2: FD-004, FD-005. Fix them, then forgectl review-check round');
  assert.deepStrictEqual(asked, [{ open: true, fix: 2 }]);
  assert.strictEqual(done.verdict(ctxFor(toy.repo), { stage: 1, modules, clean: false }).open.some((row) => row.key === 'workspace-clean'), false);
  assert.match(done.stopLine(ctxFor(toy.repo), { stage: 1, modules: Object.assign({}, modules, { cleaner: { check: () => { throw new Error('no docker in the Stop hook'); } } }) }), /^forge: NOT DONE: nothing-weakened: /);

  ctx.append('fix.closed', { n: 2 });
  assert.strictEqual(done.verdict(ctxFor(toy.repo), { stage: 1, modules }).open.some((row) => row.key === 'review'), false);
});

test('done: READY names the proposal first, and the approval only while finish is proposed', () => {
  assert.match(done.headLine({ state: 'ready', total: 3, notVerified: 0, open: [], proposed: false }), /\. Next: forgectl propose finish; then the user types the line that it prints$/);
  assert.match(done.headLine({ state: 'ready', total: 3, notVerified: 0, open: [], proposed: true, approveLine: '/forge:approve finish a1b2c3' }), /\. The user decides: \/forge:approve finish a1b2c3$/);
});

test('done: a final run staled by a change is open, never READY', async () => {
  const toy = make();
  walk.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);
  walk.tasksDone(toy, ['T-004'], 2);
  walk.approveGate(toy, 'm1');
  walk.approveGate(toy, 'm2');
  const final = await runFinal(toy);
  assert.strictEqual(final.code, 0, final.lines.join('\n') + (final.error || ''));
  assert.strictEqual(done.verdict(ctxFor(toy.repo), { stage: 1 }).state, 'ready');

  const ctx = ctxFor(toy.repo);
  ctx.append('evidence.staled', { tasks: [], milestones: [], final: true, reason: 'change c1' });
  const staled = done.verdict(ctxFor(toy.repo), { stage: 1 });
  assert.strictEqual(staled.state, 'not-done');
  assert.deepStrictEqual(staled.open.map((row) => [row.key, row.text]), [['fresh-final-run', 'the final evidence is reset by a rework or a change. Run: forgectl verify --final']]);
  assert.match(done.stopLine(ctxFor(toy.repo), { stage: 1 }), /^forge: NOT DONE: fresh-final-run: the final evidence is reset/);

  const again = await runFinal(toy);
  assert.strictEqual(again.code, 0, again.lines.join('\n') + (again.error || ''));
  assert.strictEqual(done.verdict(ctxFor(toy.repo), { stage: 1 }).state, 'ready');
});

test('done: the stop line is null before the plan approval; usage; a later stage is "not verified", never open', async () => {
  const early = loop.makeLoop();
  toys.push(early);
  assert.strictEqual(done.stopLine(early.fresh()), null);
  assert.strictEqual(done.stopLine(null), null);

  const toy = make();
  const bad = await runDone(toy, ['--loud']);
  assert.strictEqual(bad.code, 2);
  const rows = done.items(ctxFor(toy.repo), 'finish', { stage: 1 });
  assert.strictEqual(rows.find((row) => row.key === 'cold-start').state, 'not-verified');
  assert.strictEqual(rows.find((row) => row.key === 'fresh-final-run').state, 'open');
  assert.strictEqual(done.verdict(ctxFor(toy.repo), { stage: 1 }).open.some((item) => item.key === 'cold-start'), false);
  assert.strictEqual(typeof command.verdict, 'function');
  assert.strictEqual(typeof command.stopLine, 'function');
});

test('done: the options of the done list carry the UI fact and the built stage', () => {
  const toy = make();
  const ctx = ctxFor(toy.repo);
  assert.strictEqual(done.facts(ctx)['has-ui'], false);
  const opts = done.options(ctx, 'm1');
  assert.strictEqual(opts.stage, require('../scripts/lib/catalogue').pluginStage(ctx.pluginRoot));
  assert.strictEqual(opts.stage, 4, 'the built plugin has every stage');
  assert.strictEqual(opts.facts['has-ui'], false);
  const keys = (stage) => done.items(ctx, 'm1', { stage }).map((row) => [row.key, row.state]);
  assert.ok(!keys(4).some(([key]) => key === 'ui-parity'), 'no UI item without a UI');
  ctx.feature.control.ui = true;
  assert.strictEqual(done.facts(ctx)['has-ui'], true);
  assert.deepStrictEqual(keys(4).filter(([key]) => key.startsWith('ui-')), [['ui-parity', 'open'], ['ui-sabotage', 'open']]);
  assert.deepStrictEqual(keys(2).filter(([key]) => key.startsWith('ui-')), [['ui-parity', 'not-verified'], ['ui-sabotage', 'not-verified']]);
});

test('done: the facts of the feature drop the items that do not apply (tier S not sensitive, a library, no matrix)', async () => {
  const toy = make();
  const ctx = ctxFor(toy.repo);
  const facts = done.facts(ctx);
  assert.deepStrictEqual(
    ['sensitive', 'has-matrix', 'service', 'startup-changed', 'stack-changed', 'has-alert-signal', 'has-launcher', 'existing-repo'].map((key) => facts[key]),
    [false, false, true, false, false, false, true, true],
  );
  assert.deepStrictEqual(done.facts(ctx, { rules: null, launcher: null, signals: null }), { 'has-ui': false, 'existing-repo': true, 'has-launcher': true, service: true }, 'an unknown fact is left out');
  const broken = { rules: { doneFacts: () => { throw new Error('no spec'); } }, launcher: { changedFiles: () => { throw new Error('no git'); }, groupsOf: () => [] }, signals: null };
  assert.strictEqual(done.facts(ctx, broken).service, true, 'a fact source that throws is left out');
  const keys = (gate) => done.items(ctx, gate).map((row) => row.key);

  for (const key of ['authz-matrix', 'race-and-probes']) assert.ok(!keys('finish').includes(key), key);
  assert.ok(keys('finish').includes('trace-id'), 'a service has the trace item');
  ctx.feature.control.extra = { productKind: 'library' };
  assert.strictEqual(done.facts(ctx).service, false);
  assert.ok(!keys('finish').includes('trace-id'), 'a library has no trace item');
  assert.ok(!keys('m1').includes('authz-matrix'), 'no matrix in the design: no matrix item');
  const design = done.items(ctx, 'm1').find((row) => row.key === 'follows-design');
  assert.ok(!/routes-checked/.test(String(design.reason)), String(design.reason));
  toy.write('compose.yaml', 'services: {}\n');
  assert.deepStrictEqual([done.facts(ctx)['stack-changed'], done.facts(ctx)['startup-changed']], [true, true]);
  fs.rmSync(`${toy.top}/compose.yaml`);

  const small = await walk.runCommand(toy, 'done', (c) => {
    c.feature.control.tier = 'S';
    return command.runWith(c, [], {});
  });
  assert.strictEqual(small.code, 1);
  const open = small.lines.filter((line) => /^\s+\d+ /.test(line)).map((line) => line.trim().split(/\s+/)[1]);
  assert.ok(open.includes('fresh-final-run'), small.lines.join('\n'));
  for (const key of ['attacker', 'authz-matrix', 'cold-start', 'real-stack']) assert.ok(!open.includes(key), `${key} is not asked from a tier S feature that is not sensitive`);
});
