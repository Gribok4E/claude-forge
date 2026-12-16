'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isolateGit } = require('./helpers/store');
const adopt = require('../scripts/lib/adopt');
const { makeAdoptWorld } = require('./fixtures/07-finish-review-git-cleanup/adopt-world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((w) => w.repo.cleanup()));

function world(options) {
  const w = makeAdoptWorld(options);
  worlds.push(w);
  return w;
}

const H1 = 'sha256:' + 'a'.repeat(64);
const H2 = 'sha256:' + 'b'.repeat(64);

test('adopt: readVerify reads the run facts and the approvals table', () => {
  const text = [
    '# Verification: pay', '', '## Run facts', '| Fact | Value |', '|---|---|', '| Tier | M |', '| depth | `deep` |', '| base | origin/develop |',
    '| forge version | 1.0.0 |', '| ui | yes |', '| milestones | 3 |', '',
    '## Approvals', '| Gate | Hashes | Date |', '|---|---|---|',
    `| \`spec\` | \`docs/pay/spec.md\`=${H1}<br>docs/domain.md#rules:BR-014,BR-015=${H2} | 2026-12-01 |`,
    `| **plan** | docs/pay/plan.md#contract ${H2} | 2026-12-02 |`,
    `| spec | docs/pay/spec.md=${H2} | 2026-12-03 |`,
    '', '## Evidence', '| Run | Tree |', '|---|---|', '| r-0001 | 7be41c0 |', '',
  ].join('\r\n');
  const found = adopt.readVerify(text);
  assert.deepStrictEqual(found.facts, { tier: 'M', depth: 'deep', base: 'origin/develop', forgeVersion: '1.0.0', ui: true, milestones: 3 });
  assert.deepStrictEqual(found.approvals, [
    { gate: 'plan', hashes: { 'docs/pay/plan.md#contract': H2 }, date: '2026-12-02' },
    { gate: 'spec', hashes: { 'docs/pay/spec.md': H2 }, date: '2026-12-03' },
  ]);
});

test('adopt: readVerify gives null for missing parts and no pair for a cut hash', () => {
  assert.deepStrictEqual(adopt.readVerify(''), { facts: { tier: null, depth: null, base: null, forgeVersion: null, ui: null, milestones: null }, approvals: [] });
  const cut = adopt.readVerify('## Approvals\n| Gate | Hashes | Date |\n|---|---|---|\n| spec | docs/pay/spec.md=sha256:9f2c..41 | 2026-12-01 |\n');
  assert.deepStrictEqual(cut.approvals, [{ gate: 'spec', hashes: {}, date: '2026-12-01' }]);
  assert.strictEqual(adopt.readVerify('| tier | XL |\n').facts.tier, null);
});

test('adopt: readVerify reads the list form of the approvals and of the facts', () => {
  const text = [
    '## Run facts', '- tier: L', '- depth: standard', '- base: develop', '',
    '## Approvals', '',
    `- spec: approved by the user (ledger 12, 2026-12-01 10:15 UTC); docs/pay/spec.md=${H1}`,
    '- design: approved by the user (ledger 20, 2026-12-02 09:00 UTC)',
    '- plan: not approved',
    '- m1: stale',
  ].join('\n');
  const found = adopt.readVerify(text);
  assert.deepStrictEqual([found.facts.tier, found.facts.depth, found.facts.base], ['L', 'standard', 'develop']);
  assert.deepStrictEqual(found.approvals, [
    { gate: 'spec', hashes: { 'docs/pay/spec.md': H1 }, date: '2026-12-01' },
    { gate: 'design', hashes: {}, date: '2026-12-02' },
  ]);
});

test('adopt: parseArgs reads the feature and the three flags, and refuses the rest', () => {
  assert.deepStrictEqual(adopt.parseArgs(['pay', '--base', 'main', '--tier=S', '--depth', 'deep']), { feature: 'pay', base: 'main', tier: 'S', depth: 'deep', docs: null });
  assert.deepStrictEqual(adopt.parseArgs([]), { feature: null, base: null, tier: null, depth: null, docs: null });
  assert.deepStrictEqual(adopt.parseArgs(['--docs', 'specs/']).docs, 'specs');
  assert.throws(() => adopt.parseArgs(['--docs', '../up']), { code: 'EUSAGE' });
  assert.throws(() => adopt.parseArgs(['--docs', '.git/forge']), { code: 'EUSAGE' });
  assert.throws(() => adopt.parseArgs(['--force']), { code: 'EUSAGE' });
  assert.throws(() => adopt.parseArgs(['--tier']), { code: 'EUSAGE' });
});

test('adopt: candidates lists the docs folders with a spec and says which were added on this branch', () => {
  const w = world();
  w.repo.write('docs/notes/readme.md', 'no spec here\n');
  assert.deepStrictEqual(adopt.candidates(w.ctx()), [{ feature: 'pay', docsRel: 'docs/pay', addedOnBranch: true }]);
});

test('adopt: a folder that the base branch already holds is not a candidate of this branch', () => {
  const w = world({ features: [] });
  w.repo.git(['checkout', '-q', 'main']);
  w.repo.write('docs/old/spec.md', '# Spec: old\n');
  w.repo.commit('docs: old feature');
  w.repo.git(['checkout', '-q', '-b', 'feature/new']);
  w.repo.write('docs/new/spec.md', '# Spec: new\n');
  w.repo.commit('docs: new feature');
  const ctx = w.ctx();
  assert.deepStrictEqual(adopt.candidates(ctx).map((item) => [item.feature, item.addedOnBranch]), [['new', true], ['old', false]]);
  const plan = adopt.plan(ctx, { base: 'main', tier: 'S', depth: 'standard' });
  assert.deepStrictEqual([plan.feature, plan.problems], ['new', []]);
});

test('adopt: plan takes the facts of verify.md and marks every matching approval', () => {
  const w = world();
  const plan = adopt.plan(w.ctx(), {});
  assert.deepStrictEqual(plan.problems, []);
  assert.deepStrictEqual([plan.feature, plan.docsRel, plan.tier, plan.depth, plan.base.ref], ['pay', 'docs/pay', 'M', 'standard', 'main']);
  assert.match(plan.base.sha, /^[0-9a-f]{40}$/);
  assert.deepStrictEqual(plan.approvals.map((row) => [row.gate, row.match]), [['spec', true], ['design', true]]);
  assert.deepStrictEqual(Object.keys(plan.docs).sort(), ['docs/pay/design.md', 'docs/pay/spec.md']);
  assert.strictEqual(plan.ui, false);
});

test('adopt: an approval whose document changed does not match', () => {
  const w = world();
  w.repo.write('docs/pay/design.md', '# Design: refunds\n\n## DS-01 Shape\nTwo services.\n');
  w.repo.commit('docs: change the design');
  const plan = adopt.plan(w.ctx(), {});
  assert.deepStrictEqual(plan.problems, []);
  assert.deepStrictEqual(plan.approvals.map((row) => [row.gate, row.match]), [['spec', true], ['design', false]]);
});

test('adopt: a cut hash in verify.md never matches', () => {
  const w = world({ verify: { full: false } });
  assert.deepStrictEqual(adopt.plan(w.ctx(), {}).approvals.map((row) => row.match), [false, false]);
});

test('adopt: milestone and finish approvals need fresh final evidence on this machine, their own hashes and matching document gates', () => {
  const w = world();
  const file = 'docs/pay/verify.md';
  const specHash = /docs\/pay\/spec\.md`=(sha256:[0-9a-f]{64})/.exec(w.repo.read(file))[1];
  w.repo.write(file, w.repo.read(file) + `| m1 | | 2026-12-03 |\n| finish | docs/pay/spec.md=${specHash} | 2026-12-04 |\n`);
  w.repo.commit('docs: verify');
  const rows = adopt.plan(w.ctx(), {}).approvals;
  assert.deepStrictEqual(rows.map((row) => [row.gate, row.match, row.noEvidence]), [['spec', true, false], ['design', true, false], ['m1', false, true], ['finish', false, true]]);

  const withEvidence = (final) => {
    const ctx = w.ctx();
    ctx.feature = { name: 'pay', docsRel: 'docs/pay', control: { damaged: { line: 2 }, evidence: { task: {}, milestone: {}, final } } };
    return ctx;
  };
  const tree = withEvidence(null).live.tree();
  const gatesOf = (ctx) => adopt.plan(ctx, { feature: 'pay' }).approvals.map((row) => [row.gate, row.match]);
  const fresh = withEvidence({ verdict: 'green', tree });
  assert.deepStrictEqual(gatesOf(fresh), [['spec', true], ['design', true], ['m1', false], ['finish', true]], 'the damaged record still holds a green final run of this code');
  fresh.feature.control.damaged = { line: 0, code: 'moved' };
  assert.deepStrictEqual(gatesOf(fresh).pop(), ['finish', false], 'the record of another git folder proves nothing');
  assert.deepStrictEqual(gatesOf(withEvidence({ verdict: 'green', tree: 'other' })).pop(), ['finish', false], 'the code changed after the run');
  assert.deepStrictEqual(gatesOf(withEvidence({ verdict: 'red', tree })).pop(), ['finish', false]);
  w.repo.write('docs/pay/design.md', 'changed\n');
  w.repo.commit('docs: design');
  const after = adopt.plan(withEvidence({ verdict: 'green', tree: withEvidence(null).live.tree() }), { feature: 'pay' }).approvals;
  assert.deepStrictEqual(after.map((row) => [row.gate, row.match]), [['spec', true], ['design', false], ['m1', false], ['finish', false]]);
});

test('adopt: each refusal has its exact text', () => {
  const none = world({ features: [] });
  assert.deepStrictEqual(adopt.plan(none.ctx(), {}).problems, ['adopt: no forge documents on this branch (looked for docs/*/spec.md). Another docs folder: forgectl propose adopt --docs <dir>.']);

  const two = world({ features: ['pay', 'ship'] });
  assert.deepStrictEqual(adopt.plan(two.ctx(), {}).problems, ['adopt: more than one candidate: pay, ship. Run forgectl propose adopt <feature>.']);
  assert.deepStrictEqual(adopt.plan(two.ctx(), { feature: 'ship' }).problems, []);

  const main = world({ branch: 'release/1.0' });
  assert.deepStrictEqual(adopt.plan(main.ctx(), {}).problems, ['adopt: release/1.0 is a protected branch. Switch to the feature branch first.']);

  const dirty = world();
  dirty.repo.write('docs/pay/spec.md', 'edited\n');
  assert.deepStrictEqual(adopt.plan(dirty.ctx(), {}).problems, ['adopt: docs/pay/ has uncommitted changes. Commit or discard them first.']);

  const bare = world({ verify: { facts: false } });
  assert.deepStrictEqual(adopt.plan(bare.ctx(), {}).problems, [
    'adopt: verify.md has no run facts. Ask the user, then run forgectl propose adopt pay --base <branch> --tier <S|M|L> --depth <standard|deep>.',
  ]);
  assert.deepStrictEqual(adopt.plan(bare.ctx(), { base: 'main', tier: 'm', depth: 'Deep' }).problems, []);

  const lost = world({ verify: null });
  assert.match(adopt.plan(lost.ctx(), {}).problems[0], /^adopt: verify\.md has no run facts\./);
  assert.match(adopt.plan(lost.ctx(), { base: 'no-such-branch', tier: 'M', depth: 'standard' }).problems[0], /^adopt: the base no-such-branch is not a branch or commit/);
});

test('adopt: a branch with a feature is refused', () => {
  const w = world();
  const { armFixture } = require('./helpers/store');
  const ctx = armFixture(w.repo, { feature: 'pay' });
  assert.deepStrictEqual(adopt.plan(ctx, {}).problems, ['adopt: this branch already has a forge feature (pay).']);
});

test('adopt: the proposal file is written, read and removed under the control folder', () => {
  const w = world();
  const ctx = w.ctx();
  const plan = adopt.plan(ctx, {});
  const file = adopt.writeProposal(ctx, plan);
  assert.strictEqual(file, w.proposalFile(ctx, 'pay'));
  const read = adopt.readProposal(ctx, 'pay');
  assert.deepStrictEqual([read.feature, read.branch, read.tier, read.approvals.length], ['pay', 'feature/pay', 'M', 2]);
  adopt.removeProposal(ctx, 'pay');
  assert.strictEqual(adopt.readProposal(ctx, 'pay'), null);
  assert.throws(() => adopt.proposalFile(ctx, '../x'), { code: 'ENAME' });
});

test('adopt: a docs root other than docs: --docs <dir>, or the docsPath of a damaged record', () => {
  const { verifyText } = require('./fixtures/07-finish-review-git-cleanup/adopt-world');
  const w = world({ features: [] });
  w.repo.write('specs/feat/spec.md', '# Spec: feat\n\n## Goals\n- R-001 one goal.\n');
  w.repo.write('specs/feat/design.md', '# Design\n');
  w.repo.write('specs/feat/verify.md', verifyText(w.repo.top, 'specs/feat'));
  w.repo.commit('docs: forge documents in specs');
  assert.match(adopt.plan(w.ctx(), {}).problems[0], /^adopt: no forge documents on this branch \(looked for docs\/\*\/spec\.md\)\. Another docs folder: forgectl propose adopt --docs <dir>\.$/);
  const named = adopt.plan(w.ctx(), adopt.parseArgs(['--docs', 'specs']));
  assert.deepStrictEqual(named.problems, []);
  assert.deepStrictEqual([named.feature, named.docsRel], ['feat', 'specs/feat']);
  assert.ok(named.approvals.every((row) => row.match), JSON.stringify(named.approvals));
  const ctx = w.ctx();
  ctx.feature = { name: 'feat', control: { damaged: { line: 2 }, docsPath: 'specs/feat', extra: {} } };
  const damaged = adopt.plan(ctx, { feature: 'feat' });
  assert.deepStrictEqual(damaged.problems, [], 'the damaged record names its docs root');
  assert.strictEqual(damaged.docsRel, 'specs/feat');
  assert.deepStrictEqual(adopt.plan(w.ctx(), { feature: 'other', docs: 'specs' }).problems, ['adopt: no forge documents for "other" on this branch (looked for specs/other/spec.md, docs/other/spec.md).']);
});
