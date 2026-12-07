'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const propose = require('../scripts/commands/propose');
const approve = require('../scripts/typed/approve');
const gate = require('../scripts/gates/adopt');
const { makeAdoptWorld } = require('./fixtures/07-finish-review-git-cleanup/adopt-world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((w) => w.repo.cleanup()));

function world(options) {
  const w = makeAdoptWorld(options);
  worlds.push(w);
  return w;
}

function withArgs(ctx, args) {
  ctx.gate = { name: 'adopt', kind: 'adopt', n: null, args };
  ctx.gateArgs = args;
  return ctx;
}

async function runPropose(w, args) {
  const ctx = w.ctx({ origin: 'cli', command: 'propose' });
  let code;
  let message = null;
  try {
    code = await propose.runWith(ctx, ['adopt'].concat(args || []), null);
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    code = err.exit;
    message = err.message;
  }
  ctx.out.finish();
  return { code, message, text: w.out.join('') };
}

async function runApprove(w) {
  return approve.run(w.ctx({ origin: 'typed', command: 'approve' }), ['adopt'], { ticket: { prompt_id: 'p-test' }, loadLib: () => null });
}

test('gate adopt: the module has the gate shape', () => {
  for (const key of ['documents', 'lints', 'summary', 'canApprove', 'onApproved']) assert.strictEqual(typeof gate[key], 'function', key);
});

test('gate adopt: documents are the gate documents of the folder; the lint is green', async () => {
  const w = world();
  const ctx = withArgs(w.ctx(), []);
  assert.deepStrictEqual(gate.documents(ctx), [{ path: 'docs/pay/spec.md' }, { path: 'docs/pay/design.md' }]);
  const lints = gate.lints(ctx);
  assert.deepStrictEqual(lints.map((lint) => lint.name), ['adopt']);
  assert.deepStrictEqual(await lints[0].run(), { ok: true, lines: [] });
});

test('gate adopt: the summary shows what is taken over and writes proposal.json', () => {
  const w = world();
  w.repo.write('docs/pay/design.md', '# Design: refunds\n\nchanged\n');
  w.repo.commit('docs: design');
  const ctx = withArgs(w.ctx(), []);
  const s = gate.summary(ctx);
  assert.deepStrictEqual(s.what, ['adopt pay: tier M, depth standard, base main, documents docs/pay/', '1 of 2 approvals of verify.md are taken over']);
  assert.match(s.extra[0], /^spec: approved 2026-12-01, the documents match: the approval is taken over$/);
  assert.match(s.extra[1], /^design: approved 2026-12-01, a document changed: needs a new typed approval$/);
  assert.match(s.notVerified[0], /^No evidence is taken over/);
  const saved = JSON.parse(fs.readFileSync(w.proposalFile(ctx, 'pay'), 'utf8'));
  assert.deepStrictEqual(saved.approvals.map((row) => [row.gate, row.match]), [['spec', true], ['design', false]]);
});

test('gate adopt: propose prints the proposal; the typed approval arms the feature with the matching gates only', async () => {
  const w = world();
  w.repo.write('docs/pay/design.md', '# Design: refunds\n\nchanged\n');
  w.repo.commit('docs: design');
  const shown = await runPropose(w, []);
  assert.strictEqual(shown.code, 0, shown.message || shown.text);
  assert.match(shown.text, /PROPOSAL adopt {2}feature pay/);
  assert.match(shown.text, /\/forge:approve adopt/);

  const result = await runApprove(w);
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  const ctx = w.ctx();
  assert.strictEqual(ctx.feature.name, 'pay');
  const control = ctx.feature.control;
  assert.deepStrictEqual([control.tier, control.depth, control.docsPath, control.base.ref, control.state], ['M', 'standard', 'docs/pay', 'main', 'armed']);
  assert.ok(control.gates.spec.approved, 'the matching approval of spec is taken over');
  assert.ok(!control.gates.design || !control.gates.design.approved, 'the changed design is not taken over');
  assert.strictEqual(store.evidenceState(ctx, { final: true }), 'none');
  assert.strictEqual(store.lastEvent(ctx, 'verify.recorded'), null);
  const adopted = store.lastEvent(ctx, 'feature.adopted').data;
  assert.deepStrictEqual(adopted.approvals.map((row) => row.gate), ['spec']);
  assert.strictEqual(adopted.approvals[0].ui, false);
  assert.strictEqual(fs.existsSync(path.join(ctx.controlRoot, 'adopt', 'pay', 'proposal.json')), false);
  const kept = ctx.state().gates.find((row) => row.gate === 'spec');
  assert.strictEqual(kept.own, 'approved');
});

test('gate adopt: a document that changed after the proposal blocks the approval', async () => {
  const w = world();
  assert.strictEqual((await runPropose(w, [])).code, 0);
  const ctx = withArgs(w.ctx(), []);
  ctx.gate.feature = 'pay';
  assert.deepStrictEqual(gate.canApprove(ctx), { ok: true, reason: '' });
  w.repo.write('docs/pay/spec.md', '# Spec: refunds\n\nanother goal\n');
  assert.deepStrictEqual(gate.canApprove(ctx), { ok: false, reason: 'docs/pay/spec.md changed after it was shown to you. Claude runs: forgectl propose adopt again.' });
  const result = await runApprove(w);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(w.ctx().feature, null);
});

test('gate adopt: nothing proposed means no approval', async () => {
  const w = world();
  const ctx = withArgs(w.ctx(), []);
  ctx.gate.feature = 'pay';
  assert.strictEqual(gate.canApprove(ctx).ok, false);
  assert.throws(() => gate.onApproved(ctx, { feature: 'pay' }), { code: 'ENOPROPOSAL' });
  assert.strictEqual((await runApprove(w)).ok, false);
});

test('gate adopt: two candidates refuse with the exact line; a named one passes', async () => {
  const w = world({ features: ['pay', 'ship'] });
  const refused = await runPropose(w, []);
  assert.deepStrictEqual([refused.code, refused.message], [1, 'adopt: more than one candidate: pay, ship. Run forgectl propose adopt <feature>.']);
  const lint = await gate.lints(withArgs(w.ctx(), []))[0].run();
  assert.deepStrictEqual(lint, { ok: false, lines: [refused.message] });
  const named = await runPropose(w, ['ship']);
  assert.strictEqual(named.code, 0, named.message || named.text);
  assert.match(named.text, /PROPOSAL adopt {2}feature ship/);
});

test('gate adopt: missing run facts refuse; the flags give them', async () => {
  const w = world({ verify: { facts: false } });
  const refused = await runPropose(w, []);
  assert.strictEqual(refused.code, 1);
  assert.match(refused.message, /^adopt: verify\.md has no run facts\. Ask the user, then run forgectl propose adopt pay --base <branch> --tier <S\|M\|L> --depth <standard\|deep>\.$/);
  const given = await runPropose(w, ['pay', '--base', 'main', '--tier', 'S', '--depth', 'standard']);
  assert.strictEqual(given.code, 0, given.message || given.text);
  assert.strictEqual((await runApprove(w)).ok, true);
  assert.strictEqual(w.ctx().feature.control.tier, 'S');
});

test('gate adopt: a bad argument is a usage error', async () => {
  const w = world();
  const refused = await runPropose(w, ['--force']);
  assert.strictEqual(refused.code, 2);
  assert.match(refused.message, /^adopt: unknown argument "--force"/);
});

test('gate adopt: the dirty set of now is stored, so old local files do not count as changes', async () => {
  const w = world();
  w.repo.write('notes.txt', 'local\n');
  assert.strictEqual((await runPropose(w, [])).code, 0);
  assert.strictEqual((await runApprove(w)).ok, true);
  assert.deepStrictEqual(w.ctx().feature.control.dirtyAtIntake, ['notes.txt']);
});

test('gate adopt: a damaged ledger of the same feature is replaced by propose and the typed approval', async () => {
  const w = world();
  assert.strictEqual((await runPropose(w, [])).code, 0);
  assert.strictEqual((await runApprove(w)).ok, true);
  const armed = w.ctx();
  fs.writeFileSync(armed.feature.paths.ledger, 'garbage line\n' + fs.readFileSync(armed.feature.paths.ledger, 'utf8'));
  assert.ok(w.ctx().feature.control.damaged, 'the record is damaged');
  w.out.length = 0;
  const shown = await runPropose(w, ['pay']);
  assert.strictEqual(shown.code, 0, shown.message || shown.text);
  assert.doesNotMatch(shown.text, /already has a forge feature/);
  const result = await runApprove(w);
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  const ctx = w.ctx();
  assert.strictEqual(ctx.feature.name, 'pay');
  assert.strictEqual(ctx.feature.control.damaged, null);
  assert.ok(ctx.feature.control.gates.spec.approved);
});

test('gate adopt: a healthy feature on the branch still refuses', async () => {
  const w = world();
  assert.strictEqual((await runPropose(w, [])).code, 0);
  assert.strictEqual((await runApprove(w)).ok, true);
  const again = await runPropose(w, ['pay']);
  assert.strictEqual(again.code, 1);
  assert.strictEqual(again.message, 'adopt: this branch already has a forge feature (pay).');
});
