'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { lib } = require('./fixtures/09b/g2-helper');

const donelist = lib('donelist');
const { EVENTS } = require('../scripts/lib/events');

const PLUGIN = path.join(__dirname, '..');
const LIST = donelist.load(PLUGIN);
const TREE = 'tree-aaaa';
const byKey = (key) => LIST.find((item) => item.key === key);
const ev = (type, data) => ({ type, data });
const keysOf = (rows) => rows.map((row) => row.item.key);

function withList(change, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-done-'));
  try {
    const data = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'rules', 'done.json'), 'utf8'));
    fs.mkdirSync(path.join(root, 'rules'));
    const text = change(data);
    fs.writeFileSync(path.join(root, 'rules', 'done.json'), typeof text === 'string' ? text : JSON.stringify(data));
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('donelist: schema: 32 items with unique keys, ids 1 to 32 and known events', () => {
  assert.strictEqual(LIST.length, 32);
  assert.deepStrictEqual(LIST.map((item) => item.id), Array.from({ length: 32 }, (unused, i) => i + 1));
  assert.strictEqual(new Set(LIST.map((item) => item.key)).size, 32);
  for (const item of LIST) {
    assert.ok(item.title.length > 0 && item.title.length <= 120, item.key);
    assert.ok(item.proof.length > 0, item.key);
    for (const part of item.proof) assert.ok(EVENTS[part.event], `${item.key}: ${part.event} is not in the event list`);
  }
  assert.strictEqual(LIST.filter((item) => !item.mechanical).length, 5);
  assert.strictEqual(LIST.filter((item) => item.stage === 1).length, 11);
  assert.deepStrictEqual(LIST.filter((item) => item.stage === 3).map((item) => item.key), ['ui-parity', 'ui-sabotage']);
});

test('donelist: load refuses a broken file with EDONELIST', () => {
  const bad = [
    (d) => { d.items.pop(); },
    (d) => { d.items[1].key = d.items[0].key; },
    (d) => { d.items[0].tiers.S = 'maybe'; },
    (d) => { delete d.items[0].tiers.M; },
    (d) => { d.items[0].when = ['sometimes']; },
    (d) => { d.items[0].proof = [{ event: 'Trace Run' }]; },
    (d) => { d.items[0].proof = [{ event: 'trace.run', bind: 'moon' }]; },
    (d) => { d.items[0].mechanical = 'yes'; },
    (d) => { d.items[0].stage = 0; },
    (d) => { d.items[0].skipWhen = ['unknown-key']; },
    (d) => { d.items[4].tiers.S = { mode: 'yes', if: ['unknown-key'] }; },
    (d) => { d.items[2].id = 7; },
    (d) => { d.items[31].proof[0].has = 'sabotage'; },
    (d) => { d.items[31].proof[0].has = ['']; },
    () => '{ not json',
    () => '[]',
  ];
  for (const change of bad) withList(change, (root) => assert.throws(() => donelist.load(root), { code: 'EDONELIST' }, String(change)));
  assert.throws(() => donelist.load(path.join(os.tmpdir(), 'forge-no-such-plugin-root')), { code: 'EDONELIST' });
  withList((d) => '\uFEFF' + JSON.stringify(d).replace(/\n/g, '\r\n'), (root) => assert.strictEqual(donelist.load(root).length, 32));
});

test('donelist: tier filter: S gets the small set', () => {
  const none = { sensitive: false, 'startup-changed': false, 'has-launcher': false, service: false, 'has-alert-signal': false, 'has-matrix': false, 'stack-changed': false, 'has-ui': false };
  const s = donelist.itemsFor(LIST, { tier: 'S', depth: 'standard', facts: none });
  assert.deepStrictEqual(keysOf(s), [
    'ac-tests', 'red-before-green', 'rules-by-example', 'coverage-and-faults', 'signals', 'one-verify-line', 'clean-code',
    'supply-chain-secrets', 'nothing-weakened', 'review', 'skeptic', 'attack-stays-local', 'fresh-final-run', 'gates-approved',
    'test-guide', 'not-verified-list', 'workspace-clean',
  ]);
  const mode = (key) => s.find((row) => row.item.key === key).mode;
  assert.strictEqual(mode('ac-tests'), 'yes');
  assert.strictEqual(mode('rules-by-example'), 'touched');
  assert.strictEqual(mode('coverage-and-faults'), 'report');
  assert.strictEqual(mode('supply-chain-secrets'), 'report');

  const all = { sensitive: true, 'startup-changed': true, 'has-launcher': true, service: true, 'has-alert-signal': true, 'has-matrix': true, 'stack-changed': true, 'has-ui': true };
  assert.strictEqual(donelist.itemsFor(LIST, { tier: 'M', depth: 'standard', facts: all }).length, 32);
  assert.strictEqual(donelist.itemsFor(LIST, { tier: 'L', depth: 'deep', facts: all }).length, 32);
  assert.ok(donelist.itemsFor(LIST, { tier: 'M', facts: all }).every((row) => row.mode === 'yes'));
  assert.deepStrictEqual(keysOf(donelist.itemsFor(LIST, { tier: 'quick', facts: none })), ['red-before-green', 'clean-code', 'supply-chain-secrets', 'review']);
  assert.throws(() => donelist.itemsFor(LIST, { tier: 'XL', facts: {} }), { code: 'EDONELIST' });
});

test('donelist: conditions work', () => {
  const has = (tier, facts, key) => keysOf(donelist.itemsFor(LIST, { tier, facts })).includes(key);
  assert.strictEqual(has('S', { sensitive: true }, 'attacker'), true);
  assert.strictEqual(has('S', { sensitive: false }, 'attacker'), false);
  assert.strictEqual(has('S', { sensitive: true, 'has-matrix': true }, 'authz-matrix'), false, 'tier S has no matrix, even when sensitive');
  assert.strictEqual(has('M', { 'has-matrix': true }, 'authz-matrix'), true);
  assert.strictEqual(has('S', { 'startup-changed': true, 'has-launcher': false }, 'cold-start'), false);
  assert.strictEqual(has('S', { 'startup-changed': true, 'has-launcher': true }, 'cold-start'), true);
  assert.strictEqual(has('M', { service: false }, 'health-drill'), false);
  assert.strictEqual(has('M', { service: false }, 'trace-id'), false);
  assert.strictEqual(has('M', { 'has-alert-signal': false }, 'alerts'), false);
  assert.strictEqual(has('M', { 'has-matrix': false }, 'race-and-probes'), false);
  assert.strictEqual(has('M', {}, 'health-drill'), true, 'an unknown fact keeps the item');
  const e2e = donelist.itemsFor(LIST, { tier: 'S', facts: { 'has-launcher': true } }).find((row) => row.item.key === 'e2e-paths');
  assert.strictEqual(e2e.mode, 'touched');
  withList((d) => { d.items[0].skipWhen = ['has-ui']; }, (root) => {
    const list = donelist.load(root);
    assert.strictEqual(keysOf(donelist.itemsFor(list, { tier: 'M', facts: { 'has-ui': true } })).includes('ac-tests'), false);
    assert.strictEqual(keysOf(donelist.itemsFor(list, { tier: 'M', facts: { 'has-ui': false } })).includes('ac-tests'), true);
  });
});

test('donelist: the gate picks the items by "when"', () => {
  const facts = { service: true, 'has-matrix': true, 'has-alert-signal': true, sensitive: true };
  const at = (gate, tier, more) => keysOf(donelist.itemsFor(LIST, { tier: tier || 'M', facts: Object.assign({}, facts, more), gate }));
  assert.deepStrictEqual(at('spec'), ['rules-by-example', 'signals', 'skeptic', 'attacker']);
  assert.deepStrictEqual(at('plan'), ['rules-by-example', 'signals', 'skeptic']);
  const m2 = at('m2');
  assert.deepStrictEqual(m2, at('milestone'));
  for (const key of ['ac-tests', 'second-author', 'coverage-and-faults', 'clean-code', 'test-guide', 'attack-stays-local']) assert.ok(m2.includes(key), key);
  for (const key of ['fresh-final-run', 'gates-approved', 'workspace-clean', 'health-drill', 'canary', 'alerts', 'attacker', 'skeptic']) assert.ok(!m2.includes(key), key);
  const due = at('m1', 'M', { due: ['first:pipeline', 'first:health', 'milestone:new-routes'] });
  for (const key of ['canary', 'health-drill', 'attacker']) assert.ok(due.includes(key), key);
  assert.ok(!due.includes('alerts'));
  const finish = at('finish');
  for (const key of ['fresh-final-run', 'gates-approved', 'not-verified-list', 'trace-id', 'attacker', 'review']) assert.ok(finish.includes(key), key);
  for (const key of ['second-author', 'test-guide', 'workspace-clean', 'canary']) assert.ok(!finish.includes(key), key);
  assert.ok(at('finish', 'M', { due: ['change:protected'] }).includes('canary'));
  assert.ok(!at('m1', 'S').includes('review'), 'tier S has the review only at finish');
  assert.ok(at('finish', 'S').includes('review'));
});

test('donelist: proofState: proven, open, stale, not verified', () => {
  const item = byKey('ac-tests');
  const ctx = { tree: TREE, approvedHashes: {} };
  assert.strictEqual(donelist.proofState(item, [], ctx), 'open');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: true, tree: TREE })], ctx), 'proven');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: false, tree: TREE })], ctx), 'open');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: true, tree: 'tree-bbbb' })], ctx), 'stale');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: true })], ctx), 'stale');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: true, tree: TREE })], { approvedHashes: {} }), 'stale', 'no current tree id');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: 'true', tree: TREE })], ctx), 'open');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: true, tree: TREE }), ev('trace.run', { ok: false, tree: TREE })], ctx), 'open', 'the latest event counts');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: false, tree: TREE }), ev('trace.run', { ok: true, tree: TREE })], ctx), 'proven');
  assert.strictEqual(donelist.proofState(item, [{ type: 'trace.run', ok: true, tree: TREE }], ctx), 'proven', 'flat events are read too');
});

test('donelist: proofState: every proof event is needed, by tier', () => {
  const item = byKey('coverage-and-faults');
  const cov = ev('coverage.run', { ok: true, tree: TREE, mode: 'gate' });
  const sab = ev('sabotage.run', { ok: true, tree: TREE });
  assert.strictEqual(donelist.proofState(item, [cov], { tree: TREE, tier: 'M' }), 'open');
  assert.strictEqual(donelist.proofState(item, [cov], { tree: TREE }), 'open', 'no tier: every proof is needed');
  assert.strictEqual(donelist.proofState(item, [cov, sab], { tree: TREE, tier: 'M' }), 'proven');
  assert.strictEqual(donelist.proofState(item, [cov], { tree: TREE, tier: 'S' }), 'proven');
  assert.strictEqual(donelist.proofState(item, [cov, ev('sabotage.run', { ok: true, tree: 'other' })], { tree: TREE, tier: 'M' }), 'stale');
  assert.strictEqual(donelist.proofState(item, [ev('coverage.run', { ok: false, tree: TREE }), ev('sabotage.run', { ok: true, tree: 'other' })], { tree: TREE, tier: 'M' }), 'open', 'open wins over stale');
});

test('donelist: proofState: not verified', () => {
  const item = byKey('coverage-and-faults');
  const cov = ev('coverage.run', { ok: true, tree: TREE, mode: 'gate' });
  const sab = ev('sabotage.run', { ok: true, tree: TREE });
  const base = { tree: TREE, tier: 'M' };
  assert.strictEqual(donelist.proofState(item, [cov, sab], Object.assign({ stage: 1 }, base)), 'not-verified');
  assert.strictEqual(donelist.proofState(item, [cov, sab], Object.assign({ stage: 2 }, base)), 'proven');
  assert.strictEqual(donelist.proofState(item, [], Object.assign({ stage: 1 }, base)), 'not-verified');
  assert.strictEqual(donelist.proofState(item, [cov, sab], Object.assign({ facts: { 'coverage-mode-none': true } }, base)), 'not-verified');
  assert.strictEqual(donelist.proofState(item, [ev('coverage.run', { ok: true, tree: TREE, mode: 'none' }), sab], base), 'not-verified');
  assert.strictEqual(donelist.proofState(byKey('cold-start'), [ev('coldstart.run', { ok: false, result: 'skipped', mode: 'full', tree: TREE })], base), 'not-verified');
  assert.strictEqual(donelist.proofState(item, [sab], base), 'not-verified', 'coverage writes no event when it cannot measure');
  assert.strictEqual(donelist.proofState(item, [], base), 'open', 'the missing sabotage run stays open');
  assert.strictEqual(donelist.proofState(item, [ev('coverage.run', { ok: false, tree: TREE, mode: 'gate' }), sab], base), 'open', 'a red coverage run is never not verified');
  assert.strictEqual(donelist.proofState(item, [ev('coverage.run', { ok: true, tree: TREE, mode: 'none' })], base), 'open', 'open wins over not verified');

  const cold = byKey('cold-start');
  const full = ev('coldstart.run', { ok: true, result: 'green', mode: 'full', tree: TREE });
  const level = ev('coldstart.run', { ok: true, result: 'green', mode: 'level', tree: TREE });
  assert.strictEqual(donelist.proofState(cold, [full], base), 'proven');
  assert.strictEqual(donelist.proofState(cold, [level], base), 'open', 'a level measurement is no proof');
  assert.strictEqual(donelist.proofState(cold, [full, level], base), 'proven', 'a later level run does not hide the full run');
  withList((d) => { d.items[4].proof[0].missing = 'green'; }, (root) => assert.throws(() => donelist.load(root), { code: 'EDONELIST' }));

  const mixed = byKey('red-before-green');
  const green = ev('task.green', { ok: true, verdict: 'pass', tree: 'older' });
  assert.strictEqual(donelist.proofState(mixed, [green], { tree: TREE, stage: 1 }), 'not-verified', 'the diffcheck part comes with stage 2');
  assert.strictEqual(donelist.proofState(mixed, [green], { tree: TREE, stage: 2 }), 'open');
  assert.strictEqual(donelist.proofState(mixed, [green, ev('diffcheck.run', { ok: true, tree: TREE })], { tree: TREE, stage: 2 }), 'proven');
  assert.strictEqual(donelist.proofState(mixed, [ev('task.green', { ok: false, verdict: 'fail', tree: TREE })], { tree: TREE, stage: 1 }), 'open');

  const detail = donelist.proofDetail(item, [cov, sab], Object.assign({ stage: 1 }, base));
  assert.strictEqual(detail.state, 'not-verified');
  assert.match(detail.parts[0].reason, /^not verified \(forge stage 2\)$/);
});

test('donelist: proofState: document events are bound to the approved spec hash', () => {
  const item = byKey('rules-by-example');
  const lint = (hash) => ev('rules.linted', { ok: true, gate: 'spec', specHash: hash });
  assert.strictEqual(donelist.proofState(item, [lint('sha256:1')], { tree: TREE, gate: 'spec', approvedHashes: { spec: 'sha256:1' } }), 'proven');
  assert.strictEqual(donelist.proofState(item, [lint('sha256:1')], { tree: TREE, gate: 'spec', approvedHashes: { 'docs/feat/spec.md': 'sha256:1' } }), 'proven');
  assert.strictEqual(donelist.proofState(item, [lint('sha256:1')], { tree: TREE, gate: 'spec', approvedHashes: { spec: 'sha256:2' } }), 'stale');
  assert.strictEqual(donelist.proofState(item, [lint('sha256:1')], { tree: TREE, gate: 'spec', approvedHashes: {} }), 'stale');
  assert.strictEqual(donelist.proofState(item, [lint('sha256:1')], { tree: TREE, gate: 'm1', approvedHashes: { spec: 'sha256:1' } }), 'open', 'a milestone also needs the export check and the trace');
  const full = [
    lint('sha256:1'), ev('rules.exported', { ok: true, check: true, specHash: 'sha256:1' }),
    ev('rules.exported', { ok: false, check: false, specHash: 'sha256:1' }), ev('trace.run', { ok: true, tree: TREE }),
  ];
  assert.strictEqual(donelist.proofState(item, full, { tree: TREE, gate: 'm1', approvedHashes: { spec: 'sha256:1' } }), 'proven');
});

test('donelist: proofState: where, expect and facts on a proof part', () => {
  const final = byKey('fresh-final-run');
  assert.strictEqual(donelist.proofState(final, [ev('verify.recorded', { scope: 'milestone', ok: true, tree: TREE })], { tree: TREE }), 'open');
  assert.strictEqual(donelist.proofState(final, [ev('verify.recorded', { scope: 'final', ok: true, tree: TREE }), ev('verify.recorded', { scope: 'task', ok: false, tree: TREE })], { tree: TREE }), 'proven');

  const leak = byKey('no-leak');
  assert.strictEqual(donelist.proofState(leak, [ev('signals.observed', { ok: true, tree: TREE, leaks: 0 })], { tree: TREE }), 'proven');
  assert.strictEqual(donelist.proofState(leak, [ev('signals.observed', { ok: true, tree: TREE, leaks: 2 })], { tree: TREE }), 'open');
  assert.strictEqual(donelist.proofState(leak, [ev('signals.observed', { ok: true, tree: TREE })], { tree: TREE }), 'open');

  const design = byKey('follows-design');
  const two = [ev('verify.recorded', { ok: true, tree: TREE }), ev('diffcheck.run', { ok: true, tree: TREE })];
  assert.strictEqual(donelist.proofState(design, two, { tree: TREE, facts: { 'has-matrix': false } }), 'proven');
  assert.strictEqual(donelist.proofState(design, two, { tree: TREE, facts: { 'has-matrix': true } }), 'open');
  assert.strictEqual(donelist.proofState(design, two, { tree: TREE }), 'open');

  const canary = byKey('canary');
  const run = ev('canary.run', { ok: true, tree: 'older', protectedHash: 'sha256:p1' });
  assert.strictEqual(donelist.proofState(canary, [run], { tree: TREE, protectedHash: 'sha256:p1' }), 'proven');
  assert.strictEqual(donelist.proofState(canary, [run], { tree: TREE, protectedHash: 'sha256:p2' }), 'stale');
  assert.strictEqual(donelist.proofState(canary, [run], { tree: TREE }), 'stale');
});

test('donelist: proofState: every weakened key needs an approval', () => {
  const item = byKey('nothing-weakened');
  const check = (keys) => ev('diffcheck.run', { ok: true, tree: TREE, weakenedKeys: keys });
  const ok = (keys) => ev('gate.approved', { gate: 'm1', weakenedKeys: keys });
  assert.strictEqual(donelist.proofState(item, [check([])], { tree: TREE }), 'proven');
  assert.strictEqual(donelist.proofState(item, [check(['w:aaaaaa'])], { tree: TREE }), 'open');
  assert.strictEqual(donelist.proofState(item, [check(['w:aaaaaa', 'w:bbbbbb']), ok(['w:aaaaaa'])], { tree: TREE }), 'open');
  assert.strictEqual(donelist.proofState(item, [ok(['w:bbbbbb']), check(['w:aaaaaa', 'w:bbbbbb']), ok(['w:aaaaaa'])], { tree: TREE }), 'proven');
  assert.strictEqual(donelist.proofState(item, [check(['w:aaaaaa']), ev('gate.approved', { gate: 'm1' })], { tree: TREE }), 'open');
  const detail = donelist.proofDetail(item, [check(['w:aaaaaa', 'w:bbbbbb']), ok(['w:aaaaaa'])], { tree: TREE });
  assert.match(detail.parts[1].reason, /w:bbbbbb/);
  assert.doesNotMatch(detail.parts[1].reason, /w:aaaaaa/);
});

test('donelist: proofState: every gate of the tier is approved', () => {
  const item = byKey('gates-approved');
  const ok = (gate) => ev('gate.approved', { gate });
  assert.strictEqual(donelist.proofState(item, [], { tree: TREE }), 'open');
  assert.strictEqual(donelist.proofState(item, [ok('spec')], { tree: TREE }), 'proven');
  assert.strictEqual(donelist.proofState(item, [ok('spec')], { tree: TREE, gates: ['spec', 'm1'] }), 'open');
  assert.strictEqual(donelist.proofState(item, [ok('spec'), ok('m1')], { tree: TREE, gates: ['spec', 'm1'] }), 'proven');
  assert.strictEqual(donelist.proofState(item, [ok('spec'), ok('m1')], { tree: TREE, gates: ['spec', 'm1'], approvedGates: ['spec'] }), 'open', 'the record wins over old events');
  assert.match(donelist.proofDetail(item, [ok('spec')], { tree: TREE, gates: ['spec', 'm1'] }).parts[0].reason, /gate m1 is not approved/);
});

test('donelist: proofState: an item without a usable proof part is never proven', () => {
  const item = { id: 99, key: 'x', proof: [{ event: 'sabotage.run', tiers: ['M', 'L'] }], notVerifiedWhen: [], stage: 1 };
  assert.strictEqual(donelist.proofState(item, [], { tree: TREE, tier: 'S' }), 'not-verified');
});

test('donelist: the UI items join a milestone of a feature with a UI and read ui.parity-recorded', () => {
  const at = (gate, tier, ui) => keysOf(donelist.itemsFor(LIST, { tier, facts: { 'has-ui': ui }, gate }));
  for (const tier of ['S', 'M', 'L']) {
    for (const key of ['ui-parity', 'ui-sabotage']) {
      assert.ok(at('m1', tier, true).includes(key), `${tier} ${key}`);
      assert.ok(!at('m1', tier, false).includes(key), `${tier} ${key} without a UI`);
      assert.ok(!at('finish', tier, true).includes(key), `${tier} ${key} at finish`);
    }
  }
  assert.ok(!at('m1', 'quick', true).includes('ui-parity'));

  const opts = { tree: TREE, tier: 'M', stage: 3 };
  const run = (data) => ev('ui.parity-recorded', Object.assign({ ok: true, tree: TREE, verdict: 'green', milestone: 1, sabotage: null }, data));
  const parity = byKey('ui-parity');
  assert.strictEqual(donelist.proofState(parity, [], opts), 'open');
  assert.strictEqual(donelist.proofState(parity, [run({})], opts), 'proven');
  assert.strictEqual(donelist.proofState(parity, [run({ ok: false, verdict: 'red' })], opts), 'open');
  assert.strictEqual(donelist.proofState(parity, [run({ tree: 'other' })], opts), 'stale');
  assert.strictEqual(donelist.proofState(parity, [run({})], Object.assign({}, opts, { stage: 2 })), 'not-verified');

  const sabotage = byKey('ui-sabotage');
  assert.strictEqual(donelist.proofState(sabotage, [run({})], opts), 'open', 'a run with no planted change is no proof');
  assert.match(donelist.proofDetail(sabotage, [run({})], opts).parts[0].reason, /^no ui\.parity-recorded with a value for sabotage$/);
  assert.strictEqual(donelist.proofState(sabotage, [run({ sabotage: '5/5' })], opts), 'proven');
  assert.strictEqual(donelist.proofState(sabotage, [run({ sabotage: '5/5' }), run({})], opts), 'proven', 'a later plain run does not hide the sabotage run');
  assert.strictEqual(donelist.proofState(sabotage, [run({ sabotage: '5/5' }), run({ ok: false, verdict: 'red', sabotage: '3/5' })], opts), 'open');
  assert.strictEqual(donelist.proofState(sabotage, [run({ sabotage: '5/5', tree: 'other' }), run({})], opts), 'stale');
});
