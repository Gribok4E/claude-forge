'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, envFor, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const created = require('../scripts/lib/created');
const findings = require('../scripts/lib/findings');
const reviewpack = require('../scripts/lib/reviewpack');

isolateGit();

const SPEC = '# Spec\n\n- AC-004.2 a refund above the paid amount is rejected\n- BR-012 total refund <= captured\n';
const CODE = 'line 1\nline 2\nline 3\nline 4\nline 5\n';

function setup(t, options) {
  const opts = Object.assign({ tier: 'M', depth: 'standard', arm: true }, options);
  const repo = makeRepo({ files: { 'src/Refund.cs': CODE, 'docs/feat/spec.md': SPEC, 'docs/domain.md': '- BR-099 shared rule\n' } });
  const env = envFor(repo, { HOME: path.join(repo.root, 'home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'home', '.claude') });
  repo.git(['checkout', '-q', '-b', 'feature/x']);
  const ctx = opts.arm ? armFixture(repo, { tier: opts.tier, depth: opts.depth, ctx: { env } }) : ctxFor(repo, { env });
  repo.write('src/Refund.cs', CODE + 'line 6\nline 7\n');
  repo.write('docs/feat/spec.md', SPEC + '- AC-005.1 more\n');
  repo.commit('feat: refund');
  findings.deps.quality = null;
  findings.deps.specdoc = null;
  findings.deps.evidence = { testPassed: () => false };
  t.after(() => {
    for (const key of Object.keys(findings.deps)) delete findings.deps[key];
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
    repo.cleanup();
  });
  return { repo, ctx };
}

function lenses(input) {
  return reviewpack.lensPlan(input).map((item) => `${item.agent} ${item.lens}`);
}

function reportAll(ctx, pack) {
  ctx.append('agent.stopped', { role: 'reviewer', task: null, status: 'ok', blocked: false });
  for (const item of pack.agents) findings.report(ctx, { lens: item.lens, count: 0, rejected: 0, practices: [] });
}

test('reviewpack: lensPlan', () => {
  const one = ['forge:reviewer all'];
  const three = ['forge:reviewer correctness+tests', 'forge:reviewer security+design', 'forge:reviewer maintainability'];
  assert.deepStrictEqual(lenses({ scope: 'branch', tier: 'S', depth: 'standard', round: 1 }), one);
  assert.deepStrictEqual(lenses({ scope: 'branch', tier: 'S', depth: 'standard', round: 2 }), one);
  for (const tier of ['M', 'L']) {
    assert.deepStrictEqual(lenses({ scope: 'branch', tier, depth: 'standard', round: 1, codeLines: 300 }), three);
    assert.deepStrictEqual(lenses({ scope: 'branch', tier, depth: 'standard', round: 1, hasUi: true }), three.concat('forge:ui-reviewer ui'));
    assert.deepStrictEqual(lenses({ scope: 'branch', tier, depth: 'standard', round: 2, hasUi: true }), one);
    assert.deepStrictEqual(lenses({ scope: 'branch', tier, depth: 'standard', round: 3 }), one);
    assert.deepStrictEqual(lenses({ scope: 'branch', tier, depth: 'deep', round: 1 }), ['workflow:review deep']);
    assert.deepStrictEqual(lenses({ scope: 'branch', tier, depth: 'deep', round: 2 }), ['workflow:review deep']);
    for (const scope of ['milestone', 'fix', 'plain']) {
      assert.deepStrictEqual(lenses({ scope, tier, depth: 'standard', round: 1, hasUi: true, codeLines: 9000 }), one);
      assert.deepStrictEqual(lenses({ scope, tier, depth: 'deep', round: 2 }), one);
    }
  }
});

test('reviewpack: the split above 2,500 lines', () => {
  const rest = ['forge:reviewer security+design', 'forge:reviewer maintainability'];
  assert.deepStrictEqual(lenses({ scope: 'branch', tier: 'M', depth: 'standard', round: 1, codeLines: 2500 }).length, 3);
  assert.deepStrictEqual(lenses({ scope: 'branch', tier: 'M', depth: 'standard', round: 1, codeLines: 2501 }),
    ['forge:reviewer correctness+tests/1', 'forge:reviewer correctness+tests/2'].concat(rest));
  assert.deepStrictEqual(lenses({ scope: 'branch', tier: 'L', depth: 'standard', round: 1, codeLines: 60000 }),
    ['forge:reviewer correctness+tests/1', 'forge:reviewer correctness+tests/2', 'forge:reviewer correctness+tests/3'].concat(rest));
  assert.deepStrictEqual(lenses({ scope: 'branch', tier: 'S', depth: 'standard', round: 1, codeLines: 60000 }), ['forge:reviewer all']);
});

test('reviewpack: verifier and the practice table carrier', () => {
  assert.strictEqual(reviewpack.verifier({ scope: 'branch', tier: 'M', depth: 'standard' }), 'agent');
  assert.strictEqual(reviewpack.verifier({ scope: 'branch', tier: 'S', depth: 'standard' }), 'main');
  assert.strictEqual(reviewpack.verifier({ scope: 'branch', tier: 'L', depth: 'deep' }), 'workflow');
  assert.strictEqual(reviewpack.verifier({ scope: 'fix', tier: 'M', depth: 'standard' }), 'main');
  assert.strictEqual(reviewpack.verifier({ scope: 'milestone', tier: 'M', depth: 'deep' }), 'main');
  assert.strictEqual(reviewpack.carriesPractices('maintainability', 'branch', 1), true);
  assert.strictEqual(reviewpack.carriesPractices('all', 'branch', 1), true);
  assert.strictEqual(reviewpack.carriesPractices('security+design', 'branch', 1), false);
  assert.strictEqual(reviewpack.carriesPractices('all', 'branch', 2), false);
  assert.strictEqual(reviewpack.carriesPractices('all', 'milestone', 2), true);
  assert.strictEqual(reviewpack.carriesPractices('all', 'fix', 1), false);
});

test('reviewpack: open records the round, the range without documents and a listed temp folder', (t) => {
  const { repo, ctx } = setup(t);
  const base = repo.git(['rev-parse', '--short', 'HEAD~1']);
  const head = repo.git(['rev-parse', '--short', 'HEAD']);
  const pack = reviewpack.open(ctx, { scope: 'branch' });
  assert.strictEqual(pack.round, 1);
  assert.strictEqual(pack.max, 3);
  assert.deepStrictEqual(pack.range, { from: base, to: head });
  assert.strictEqual(pack.codeLines, 2, 'the documents folder is not counted');
  assert.strictEqual(pack.files, 1);
  assert.deepStrictEqual(pack.agents.map((item) => item.lens), ['correctness+tests', 'security+design', 'maintainability']);
  assert.strictEqual(pack.agents[0].command, 'forgectl brief reviewer --part correctness+tests');
  for (const item of pack.agents) {
    assert.ok(item.outPath.startsWith(path.join(ctx.tempRoot, 'review-')), item.outPath);
    assert.strictEqual(path.basename(path.dirname(item.outPath)), 'r1');
    assert.ok(!item.outPath.startsWith(repo.top + path.sep), 'the answer files are outside the repo');
  }
  assert.strictEqual(new Set(pack.agents.map((item) => item.outPath)).size, 3);
  assert.ok(fs.statSync(pack.dir).isDirectory());
  assert.ok(created.list(ctx).some((entry) => entry.ref === pack.dir && entry.scope === 'run'), 'the folder is in created.jsonl');
  const event = store.lastEvent(ctx, 'review.started');
  assert.strictEqual(event.data.round, 1);
  assert.strictEqual(event.data.scope, 'branch');
  assert.strictEqual(event.data.fix, null);
  assert.deepStrictEqual(event.data.lenses, ['correctness+tests', 'security+design', 'maintainability']);
  assert.deepStrictEqual(event.data.range, { from: base, to: head });
  assert.strictEqual(event.data.max, 3);
  assert.strictEqual(reviewpack.current(ctx).seq, event.seq);
});

test('reviewpack: an open round with a silent lens refuses; the next round holds only the new diff', (t) => {
  const { repo, ctx } = setup(t);
  const first = reviewpack.open(ctx, { scope: 'branch' });
  findings.report(ctx, { lens: 'correctness+tests', count: 0 });
  assert.throws(() => reviewpack.open(ctx, { scope: 'branch' }), (err) => err.code === 'EOPEN' && err.message === 'round 1 is open, lens security+design has not reported.');
  reportAll(ctx, first);
  repo.write('src/Refund.cs', CODE + 'line 6\nline 7\nline 8\n');
  repo.commit('fix: one more line');
  const second = reviewpack.open(ctx, { scope: 'branch' });
  assert.strictEqual(second.round, 2);
  assert.deepStrictEqual(second.agents.map((item) => item.lens), ['all']);
  assert.strictEqual(second.range.from, first.range.to);
  assert.strictEqual(second.codeLines, 1);
});

test('reviewpack: the round limit refuses, also for tier S after 2 rounds', (t) => {
  const { ctx } = setup(t, { tier: 'S' });
  for (let n = 1; n <= 2; n += 1) reportAll(ctx, reviewpack.open(ctx, { scope: 'branch' }));
  assert.throws(() => reviewpack.open(ctx, { scope: 'branch' }), (err) => err.code === 'ELIMIT' && err.message === 'round limit 2 reached. Run forgectl review-check round.');
  assert.strictEqual(store.events(ctx, { type: 'review.started' }).length, 2);
});

test('reviewpack: open findings are named for the re-check', (t) => {
  const { ctx } = setup(t, { tier: 'S' });
  reportAll(ctx, reviewpack.open(ctx, { scope: 'branch' }));
  const added = findings.add(ctx, {
    severity: 'major', title: 'Refund total is not compared', file: 'src/Refund.cs', line: 3, refs: ['BR-012'], evidence: 'Line 3 adds the amount and never reads the captured value.',
  }, { source: 'review' });
  const second = reviewpack.open(ctx, { scope: 'branch' });
  assert.deepStrictEqual(second.reopen, [added.id]);
});

test('reviewpack: scope fix needs an open fix and starts at the commit of fix open', (t) => {
  const { repo, ctx } = setup(t);
  assert.throws(() => reviewpack.open(ctx, { scope: 'fix' }), (err) => err.code === 'ENOFIX');
  const at = repo.git(['rev-parse', '--short', 'HEAD']);
  ctx.append('fix.opened', { n: 1, kind: 'comments', ref: null, tree: ctx.live.tree() });
  repo.write('src/Refund.cs', CODE + 'line 6\nline 7\nfixed\n');
  repo.commit('fix: comment 1');
  const pack = reviewpack.open(ctx, { scope: 'fix' });
  assert.strictEqual(pack.fix, 1);
  assert.strictEqual(pack.max, 2);
  assert.deepStrictEqual(pack.range, { from: at, to: repo.git(['rev-parse', '--short', 'HEAD']) });
  assert.deepStrictEqual(pack.agents.map((item) => item.lens), ['all']);
  assert.strictEqual(store.lastEvent(ctx, 'review.started').data.fix, 1);
});

test('reviewpack: scope milestone needs a number; a bad scope and a bad range are refused', (t) => {
  const { ctx } = setup(t);
  assert.throws(() => reviewpack.open(ctx, { scope: 'milestone' }), (err) => err.code === 'ESCOPE');
  assert.throws(() => reviewpack.open(ctx, { scope: 'everything' }), (err) => err.code === 'ESCOPE');
  assert.throws(() => reviewpack.open(ctx, { scope: 'branch', range: 'HEAD' }), (err) => err.code === 'ERANGE');
  assert.throws(() => reviewpack.open(ctx, { scope: 'branch', range: 'nosuch..HEAD' }), (err) => err.code === 'ERANGE');
  const pack = reviewpack.open(ctx, { scope: 'milestone', milestone: 'M2' });
  assert.strictEqual(pack.milestone, 2);
  assert.strictEqual(pack.max, 2);
  assert.strictEqual(store.lastEvent(ctx, 'review.started').data.milestone, 2);
});

test('reviewpack: no feature gives scope plain and records no event', (t) => {
  const { repo, ctx } = setup(t, { arm: false });
  const pack = reviewpack.open(ctx, { scope: 'branch' });
  assert.strictEqual(pack.scope, 'plain');
  assert.strictEqual(pack.recorded, false);
  assert.deepStrictEqual(pack.range, { from: repo.git(['rev-parse', '--short', 'main']), to: repo.git(['rev-parse', '--short', 'HEAD']) });
  assert.strictEqual(pack.agents.length, 1);
  assert.strictEqual(pack.agents[0].command, null);
  assert.ok(fs.statSync(pack.dir).isDirectory());
  assert.strictEqual(reviewpack.current(ctx), null);
});
