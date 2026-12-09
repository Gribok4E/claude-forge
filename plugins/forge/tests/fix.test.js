'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, ctxFor, envFor, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const findings = require('../scripts/lib/findings');
const fix = require('../scripts/commands/fix');
const reviewCheck = require('../scripts/commands/review-check');

isolateGit();

const SPEC = '# Spec\n\n- AC-004.2 a refund above the paid amount is rejected\n';
const CODE = 'line 1\nline 2\nline 3\n';
const ROOT = path.join(__dirname, '..');

function setup(t, options) {
  const opts = Object.assign({ tier: 'M', arm: true }, options);
  const repo = makeRepo({ files: { 'src/Refund.cs': CODE, 'docs/feat/spec.md': SPEC, 'docs/domain.md': '- BR-099\n' } });
  const env = envFor(repo, { HOME: path.join(repo.root, 'home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'home', '.claude') });
  repo.git(['checkout', '-q', '-b', 'feature/x']);
  const ctx = opts.arm ? armFixture(repo, { tier: opts.tier, ctx: { env } }) : ctxFor(repo, { env });
  repo.write('src/Refund.cs', CODE + 'line 4\n');
  repo.commit('feat: refund');
  findings.deps.quality = null;
  findings.deps.specdoc = null;
  findings.deps.evidence = { testPassed: () => true };
  t.after(() => {
    for (const key of Object.keys(findings.deps)) delete findings.deps[key];
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
    repo.cleanup();
  });
  async function call(mod, argv) {
    const lines = [];
    const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter((line) => line !== '')); return true; } };
    const cli = ctxFor(repo, { env, stream, origin: 'cli', command: mod.name });
    try {
      const code = await mod.run(cli, argv);
      cli.out.finish();
      return { code, message: null, lines };
    } catch (err) {
      if (!Number.isInteger(err.exit)) throw err;
      return { code: err.exit, message: err.message, lines };
    }
  }
  return {
    repo, ctx, env,
    fix: (...argv) => call(fix, argv),
    review: (...argv) => call(reviewCheck, argv),
    events: (type) => store.events(ctx, { type }),
    state: () => store.control(ctx).state,
  };
}

test('fix: the kind is needed and must be ci, comments or bug', async (t) => {
  const s = setup(t);
  approveFixture(s.ctx, 'm1', {});
  for (const argv of [['open'], ['open', 'typo'], ['open', '--ref', 'PR 1']]) {
    const result = await s.fix(...argv);
    assert.strictEqual(result.code, 2);
    assert.strictEqual(result.message, 'fix: say what came back: ci, comments or bug.');
  }
  assert.strictEqual((await s.fix()).code, 2);
  assert.strictEqual((await s.fix('close', 'ci')).code, 2);
  assert.strictEqual((await s.fix('open', 'ci', 'extra')).code, 2);
  assert.strictEqual((await s.fix('open', 'ci', '--ref')).code, 2);
  assert.strictEqual(s.events('fix.opened').length, 0);
});

test('fix: no feature on the branch exits 3 with the two ways out', async (t) => {
  const s = setup(t, { arm: false });
  const result = await s.fix('open', 'bug');
  assert.strictEqual(result.code, 3);
  assert.strictEqual(result.message, 'fix: no forge feature on this branch. Cloned repo or second machine: type /forge:approve adopt. Bug in merged code: type /forge:start <bug text>.');
});

test('fix: nothing delivered yet is refused, for tier M and tier S', async (t) => {
  const text = 'fix: nothing is delivered yet. Write the feedback in chat: forge treats it as rework.';
  const m = setup(t);
  approveFixture(m.ctx, 'spec', {});
  const first = await m.fix('open', 'comments');
  assert.strictEqual(first.code, 1);
  assert.strictEqual(first.message, text);
  const small = setup(t, { tier: 'S' });
  approveFixture(small.ctx, 'spec', {});
  assert.strictEqual((await small.fix('open', 'comments')).message, text);
  assert.strictEqual(m.events('fix.opened').length + small.events('fix.opened').length, 0);
});

test('fix: before the gate finish it only records the fix; a second open refuses', async (t) => {
  const s = setup(t);
  approveFixture(s.ctx, 'm1', {});
  const result = await s.fix('open', 'comments', '--ref', 'PR', '412');
  assert.strictEqual(result.code, 0);
  assert.strictEqual(result.lines[0], 'fix F1 opened: comments (ref "PR 412")');
  assert.strictEqual(result.lines[1], 'branch feature/x, not finished yet: the fix is recorded and the build goes on');
  assert.ok(result.lines[2].startsWith('base: '));
  assert.strictEqual(result.lines[3], 'next: forgectl guide fix   (record each comment as a finding first)');
  const opened = s.events('fix.opened');
  assert.strictEqual(opened.length, 1);
  assert.deepStrictEqual([opened[0].data.n, opened[0].data.kind, opened[0].data.ref], [1, 'comments', 'PR 412']);
  assert.strictEqual(typeof opened[0].data.tree, 'string');
  assert.strictEqual(s.events('feature.reopened').length, 0);
  assert.strictEqual(s.state(), 'armed');
  const second = await s.fix('open', 'ci');
  assert.strictEqual(second.code, 1);
  assert.strictEqual(second.message, 'fix: F1 is open. Finish it first (forgectl guide fix).');
  assert.strictEqual(s.events('fix.opened').length, 1);
});

test('fix: open in state done reopens the feature; the next fix gets the next number', async (t) => {
  const s = setup(t);
  approveFixture(s.ctx, 'm1', {});
  approveFixture(s.ctx, 'finish', {});
  assert.strictEqual(s.state(), 'done');
  const result = await s.fix('open', 'bug');
  assert.strictEqual(result.code, 0);
  assert.strictEqual(result.lines[0], 'fix F1 opened: bug');
  assert.match(result.lines[1], /^branch feature\/x, finished on \d{4}-\d{2}-\d{2}, reopened: the fix ends with a new \/forge:approve finish$/);
  assert.strictEqual(s.state(), 'armed');
  assert.strictEqual(s.events('feature.reopened').length, 1);
  assert.ok(!store.control(s.ctx).gates.finish.approved, 'the gate finish needs a new approval');
  assert.strictEqual((await s.fix('open', 'ci')).message, 'fix: F1 is open. Finish it first (forgectl guide fix).');
  s.ctx.append('fix.closed', { n: 1, findings: [], tree: s.ctx.live.tree() });
  approveFixture(s.ctx, 'finish', {});
  const next = await s.fix('open', 'ci', '--ref', 'build 77');
  assert.strictEqual(next.lines[0], 'fix F2 opened: ci (ref "build 77")');
  assert.deepStrictEqual(s.events('fix.opened').map((event) => event.data.n), [1, 2]);
});

test('fix: tier S counts as delivered only after the gate finish', async (t) => {
  const s = setup(t, { tier: 'S' });
  approveFixture(s.ctx, 'finish', {});
  const result = await s.fix('open', 'comments');
  assert.strictEqual(result.code, 0, result.message);
  assert.strictEqual(s.state(), 'armed');
  assert.match(result.lines[3], /^tier S: the fix cards go into docs\/[^/]+\/fixes\.md \(milestone finish, covers: FD-nnn\); spec\.md stays as approved$/);
  assert.strictEqual(result.lines[4], 'next: forgectl guide fix   (record each comment as a finding first)');
});

test('fix: a human finding is closed as fixed only with --missed-by and --cause', async (t) => {
  const s = setup(t);
  approveFixture(s.ctx, 'm1', {});
  await s.fix('open', 'comments');
  const file = path.join(s.repo.root, 'comments.json');
  fs.writeFileSync(file, JSON.stringify({ findings: [
    { severity: 'major', title: 'Refund ignores the currency', file: 'src/Refund.cs', line: 2, evidence: 'The reviewer says line 2 adds amounts of two currencies.' },
    { severity: 'minor', title: 'Please explain the constant', evidence: 'The reviewer asks where the value 3 comes from.' },
  ] }));
  const added = await s.review('add', file, '--source', 'human');
  assert.strictEqual(added.code, 0, added.lines.join('\n'));
  const recorded = s.events('finding.added').map((event) => event.data);
  assert.deepStrictEqual(recorded.map((item) => [item.id, item.source, item.scope, item.fix]), [['FD-001', 'human', 'fix', 1], ['FD-002', 'human', 'fix', 1]]);
  s.repo.write('src/Refund.cs', 'currency fixed\n');
  const sha = s.repo.commit('fix: currency');
  const refused = await s.review('close', 'FD-001', '--fixed', sha, '--test', 'RefundTests.Currency');
  assert.strictEqual(refused.code, 1);
  assert.strictEqual(refused.message, 'FD-001: name the check that missed it: --missed-by <check> --cause <code>.');
  assert.strictEqual(s.events('finding.closed').length, 0);
  const closed = await s.review('close', 'FD-001', '--fixed', sha, '--test', 'RefundTests.Currency', '--missed-by', 'review', '--cause', 'review.missed');
  assert.strictEqual(closed.code, 0, closed.message);
  const data = s.events('finding.closed')[0].data;
  assert.deepStrictEqual([data.end, data.missedBy, data.cause, data.test], ['fixed', 'review', 'review.missed', 'RefundTests.Currency']);
  assert.strictEqual((await s.review('close', 'FD-002', '--rejected', 'the constant is the retry count of the design')).code, 0);
});

test('fix: the review round of a fix covers only the fix commits', async (t) => {
  const s = setup(t);
  approveFixture(s.ctx, 'm1', {});
  assert.strictEqual((await s.review('pack', '--scope', 'fix')).message, 'review-check: no fix is open. Run forgectl fix open <ci|comments|bug> first.');
  await s.fix('open', 'ci');
  const at = s.repo.git(['rev-parse', '--short', 'HEAD']);
  s.repo.write('src/Refund.cs', CODE + 'line 4\nfixed\nfixed 2\n');
  s.repo.commit('fix: ci');
  const packed = await s.review('pack', '--scope', 'fix');
  assert.strictEqual(packed.code, 0, packed.message);
  assert.strictEqual(packed.lines[0], `review round 1 (max 2), scope fix F1, range ${at}..${s.repo.git(['rev-parse', '--short', 'HEAD'])} (2 code lines, 1 files)`);
  assert.strictEqual(packed.lines.filter((line) => line.startsWith('  forge:reviewer  ')).length, 1);
});

test('fix: the module fits the CLI; the guides and templates of the group keep their form', () => {
  assert.strictEqual(fix.name, 'fix');
  assert.deepStrictEqual(fix.needs, { repo: true, feature: false, alive: 'armed' });
  for (const name of ['review', 'fix']) {
    const lines = fs.readFileSync(path.join(ROOT, 'guides', name + '.md'), 'utf8').replace(/\n$/, '').split(/\r?\n/);
    assert.ok(lines.length <= 150, `guides/${name}.md has ${lines.length} lines`);
    assert.ok(lines[0].startsWith('Used by: ') && lines[1].startsWith('Reads: ') && /^Exit: forgectl [a-z-]+/.test(lines[2]), name);
    assert.ok(lines.some((line) => line.startsWith('1. ')), name);
    assert.ok(!lines.join('\n').includes('100%'));
  }
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'templates', 'findings.example.json'), 'utf8'));
  assert.ok(Array.isArray(example.lensFile.findings) && Array.isArray(example.lensFile.practices));
  assert.deepStrictEqual(example.verdictFile.verdicts.map((item) => item.verdict), ['confirmed', 'refuted', 'unclear']);
  const reply = fs.readFileSync(path.join(ROOT, 'templates', 'fix-reply.md'), 'utf8').split(/\r?\n/);
  assert.strictEqual(reply[0], '| Comment (file:line) | Fixed / Not fixed / Partly fixed | Why | Commit |');
});
