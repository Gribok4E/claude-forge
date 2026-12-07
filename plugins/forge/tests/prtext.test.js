'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, touchAlive, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const live = require('../scripts/lib/live');
const prtext = require('../scripts/lib/prtext');

isolateGit();

const SPEC = [
  '# Spec: Refunds for captured payments', '', '## Summary', 'A refund for a captured payment.', 'Shape: api', '',
  '## Goals', '- Refund a captured payment in full or in part.', '- Reject a refund above the paid amount.',
  '- Keep an audit line per refund.', '- A fourth goal that is not shown.', '', '## Non-goals', 'none', '',
].join('\n');

function setup(t, options) {
  const opts = Object.assign({ remote: true, spec: SPEC, ticket: 'PAY-12', commit: true }, options);
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  t.after(() => {
    repo.cleanup();
    for (const key of Object.keys(prtext.deps)) delete prtext.deps[key];
  });
  if (opts.remote) {
    const bare = path.join(repo.root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'ignore' });
    repo.git(['remote', 'add', 'origin', bare]);
    repo.git(['push', '-q', 'origin', 'main']);
  }
  repo.git(['checkout', '-q', '-b', opts.branch || 'feature/x']);
  const ctx = ctxFor(repo, opts.ctx);
  store.arm(ctx, {
    feature: 'feat', branch: ctx.branch, kind: 'feature', program: null, tier: 'M', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/feat', domainPath: 'docs/domain.md', base: { ref: opts.remote ? 'origin/main' : 'main', sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'refunds, the idea text', ticket: opts.ticket, extra: {},
  });
  touchAlive(repo);
  if (opts.commit) {
    if (opts.spec !== null) repo.write('docs/feat/spec.md', opts.spec);
    repo.write('docs/feat/verify.md', '# Verification\n\nline\n');
    repo.write('src/app.js', 'one\ntwo\nthree\n');
    repo.write('src/new.js', 'n\n');
    repo.commit('feat: refunds');
  }
  ctx.reload();
  return { repo, ctx };
}

function finding(ctx, id, extra) {
  ctx.append('finding.added', Object.assign({
    id, round: 1, scope: 'branch', milestone: null, fix: null, source: 'review', lens: 'security', severity: 'major',
    title: 'Title of ' + id, file: 'src/app.js', line: 2, refs: ['AC-001.1'], evidence: 'The code at this line does a wrong thing.',
    fingerprint: id.toLowerCase(), tree: 'abc',
  }, extra));
}

function codes(built) {
  return built.problems.map((item) => item.code);
}

test('prtext: build gives the push command, the title, the six sections and the size', (t) => {
  const { ctx } = setup(t);
  const built = prtext.build(ctx);
  assert.strictEqual(built.pushCommand, 'git push -u origin feature/x');
  assert.strictEqual(built.title, 'PAY-12 Refunds for captured payments');
  assert.deepStrictEqual(built.problems, []);
  assert.deepStrictEqual(built.stats, { commits: 1, files: 4, added: 4, removed: 1, docLines: 17 });
  assert.deepStrictEqual(built.body.filter((line) => line.startsWith('## ')), [
    '## What', '## How to read this PR', '## Requirements and tests', '## How to test', '## Not verified', '## Notes',
  ]);
  const at = (heading) => built.body.indexOf(heading);
  assert.deepStrictEqual(built.body.slice(at('## What') + 1, at('## What') + 4), [
    '- Refund a captured payment in full or in part.', '- Reject a refund above the paid amount.', '- Keep an audit line per refund.',
  ]);
  assert.ok(!built.body.join('\n').includes('fourth goal'));
  assert.strictEqual(built.body[at('## How to read this PR') + 1], '1. Read `docs/feat/spec.md` first.');
  assert.strictEqual(built.body[at('## Requirements and tests') + 1], 'The table of requirements and tests: `docs/feat/verify.md`, section "Coverage".');
  const notVerified = built.body.slice(at('## Not verified') + 1, at('## Notes')).filter((line) => line !== '');
  assert.ok(notVerified.length > 1, 'the real final report gives its own lines');
  assert.ok(notVerified.every((line) => line.startsWith('- ')), notVerified.join('\n'));
  assert.strictEqual(notVerified[notVerified.length - 1], '- The CI run: forge does not push.');
  assert.strictEqual(notVerified.filter((line) => /\bCI\b/.test(line)).length, 1, notVerified.join('\n'));
  assert.strictEqual(new Set(notVerified).size, notVerified.length);
  assert.strictEqual(built.body[at('## Notes') + 1], 'none');
  prtext.deps.finalreport = null;
  const bare = prtext.build(ctx).body;
  assert.strictEqual(bare[bare.indexOf('## Not verified') + 1], '- CI was not run before this push.');
  assert.strictEqual(prtext.fileText(built), ['PAY-12 Refunds for captured payments', ''].concat(built.body).join('\n') + '\n');
});

test('prtext: the body has at most 40 lines for a feature with 60 ACs and long lists', (t) => {
  const { ctx } = setup(t);
  prtext.deps.evidence = {
    acStatus: () => Array.from({ length: 60 }, (unused, i) => ({ ac: `AC-${String(i + 1).padStart(3, '0')}.1`, tests: [{ test: `RefundTests.AC_${i + 1}_works | odd`, status: 'passed' }], state: 'green', file: `src/Refund${i}.cs` })),
  };
  prtext.deps.finalreport = { summary: () => ({ notVerified: Array.from({ length: 30 }, (unused, i) => `thing ${i} was not checked`) }) };
  for (let i = 1; i <= 12; i += 1) {
    const id = 'FD-' + String(i).padStart(3, '0');
    finding(ctx, id);
    ctx.append('finding.closed', { id, end: i % 2 ? 'accepted' : 'deferred', decision: 'D-0' + (10 + i) });
  }
  const built = prtext.build(ctx);
  assert.ok(built.body.length <= 40, 'lines: ' + built.body.length);
  assert.strictEqual(built.body.filter((line) => line.startsWith('## ')).length, 6);
  const text = built.body.join('\n');
  assert.ok(text.includes('| AC-001.1 | RefundTests.AC_1_works / odd |'));
  assert.match(text, /\n5\d more: `docs\/feat\/verify\.md`, section "Coverage"\./);
  assert.match(text, /- \d+ more: `docs\/feat\/verify\.md`, section "Not verified"\./);
  assert.match(text, /- \d+ more: `docs\/feat\/verify\.md`, section "Findings"\./);
  assert.ok(text.includes('- FD-001 (major, accepted, D-011): Title of FD-001'));
  assert.ok(text.includes('- CI was not run before this push.'));
  assert.ok(built.body.every((line) => line.length <= 240));
});

test('prtext: a big change asks for a review commit by commit; a base that moved is named', (t) => {
  const { repo, ctx } = setup(t);
  repo.write('src/big.js', 'line\n'.repeat(900));
  repo.commit('feat: big');
  ctx.append('base.checked', { ref: 'origin/main', sha: 'abc1234', behind: 2, ahead: 2, fetchedAt: null, overlap: 0, conflicts: 0, published: false });
  const built = prtext.build(ctx);
  assert.ok(built.body.includes('2. Then review commit by commit, one commit per task, in the order of the milestones.'));
  assert.strictEqual(built.body[built.body.indexOf('## Not verified') + 1], '- The branch is behind origin/main by 2 commits.');
  assert.strictEqual(built.stats.commits, 2);
});

test('prtext: credentials in URLs are stripped and a secret is reported without its value', (t) => {
  const key = 'AKIA' + 'IOSFODNN7ABCDEFG';
  const { repo, ctx } = setup(t, { spec: `# Spec: Mirror\n\n## Goals\n- Mirror from https://bob:tok12345@host.example/x.git daily.\n` });
  const clean = prtext.build(ctx);
  assert.ok(clean.body.includes('- Mirror from https://host.example/x.git daily.'));
  assert.ok(!JSON.stringify(clean).includes('tok12345'));
  assert.deepStrictEqual(clean.problems, []);
  repo.write('docs/feat/spec.md', `# Spec: Mirror\n\n## Goals\n- Fine.\n- Use the key ${key} for it.\n`);
  repo.commit('docs: spec');
  const built = prtext.build(ctx);
  assert.deepStrictEqual(built.problems, [{ code: 'secret', text: 'pr: the PR text holds a possible secret at line 5 (aws-key-id). Fix the source document and run again.' }]);
  assert.ok(!JSON.stringify(built.problems).includes(key));
});

test('prtext: a diverged branch gives no push command and no force push is ever printed', (t) => {
  const { repo, ctx } = setup(t);
  repo.git(['push', '-q', 'origin', 'feature/x']);
  repo.git(['commit', '-q', '--amend', '-m', 'feat: rewritten']);
  const built = prtext.build(ctx);
  assert.strictEqual(built.pushCommand, null);
  assert.deepStrictEqual(built.problems, [{ code: 'diverged', text: 'pr: the branch and its remote copy have diverged. Forge prints no force push. Decide yourself.' }]);
  assert.ok(!/--force|-f\b|\+feature/.test(JSON.stringify(built)));
});

test('prtext: no remote and no commit of its own are problems', (t) => {
  const local = setup(t, { remote: false });
  const built = prtext.build(local.ctx);
  assert.strictEqual(built.pushCommand, null);
  assert.deepStrictEqual(built.problems, [{ code: 'no-remote', text: 'pr: no remote. Add one yourself, then run forgectl pr again.' }]);
  assert.ok(built.body.length > 10);
  const empty = setup(t, { commit: false });
  const none = prtext.build(empty.ctx);
  assert.strictEqual(none.pushCommand, null);
  assert.deepStrictEqual(codes(none), ['no-commit']);
  assert.strictEqual(none.problems[0].text, 'pr: nothing to push: the branch has no commit of its own.');
});

test('prtext: a branch name with a shell character is quoted; the title falls back to the idea', (t) => {
  const { ctx } = setup(t, { branch: 'feature/a$b', spec: null, ticket: null });
  const built = prtext.build(ctx);
  assert.strictEqual(built.pushCommand, "git push -u origin 'feature/a$b'");
  assert.strictEqual(built.title, 'refunds, the idea text');
  assert.strictEqual(built.body[1], '- refunds, the idea text');
});

test('prtext: a plugin copy without the template still gives the six sections', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-plugin-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { ctx } = setup(t, { ctx: { pluginRoot: root } });
  assert.strictEqual(prtext.build(ctx).body.filter((line) => line.startsWith('## ')).length, 6);
});

test('prtext: reply gives one row per comment of a person in the newest fix', (t) => {
  const { ctx } = setup(t);
  assert.deepStrictEqual(prtext.reply(ctx), []);
  ctx.append('fix.opened', { n: 1, kind: 'comments', ref: 'PR 4', tree: 'abc' });
  finding(ctx, 'FD-001', { fix: 1, source: 'human', scope: 'fix', title: 'Rename the | method' });
  finding(ctx, 'FD-002', { fix: 1, source: 'human', scope: 'fix', file: null, line: null, title: 'Use a queue' });
  finding(ctx, 'FD-003', { fix: 1, source: 'human', scope: 'fix', title: 'Null check' });
  finding(ctx, 'FD-004', { fix: 1, source: 'ci', scope: 'fix', title: 'Build fails' });
  finding(ctx, 'FD-005', { fix: null, source: 'review', title: 'Old review finding' });
  ctx.append('finding.closed', { id: 'FD-001', end: 'fixed', commit: '3f9a2c1d0e', test: 'RefundTests.Renamed' });
  ctx.append('finding.closed', { id: 'FD-002', end: 'refuted', reason: 'a queue is out of scope, see the spec' });
  assert.deepStrictEqual(prtext.reply(ctx), [
    '| Comment (file:line) | Fixed / Not fixed / Partly fixed | Why | Commit |',
    '|---|---|---|---|',
    '| Rename the / method (src/app.js:2) | Fixed | test RefundTests.Renamed | 3f9a2c1 |',
    '| Use a queue | Not fixed | a queue is out of scope, see the spec | - |',
    '| Null check (src/app.js:2) | Not fixed | still open | - |',
  ]);
  assert.deepStrictEqual(prtext.reply(ctx, 7), []);
});

test('prtext: a CI line of the not-verified list replaces the own CI line, so the body has one CI line', (t) => {
  const { ctx } = setup(t);
  prtext.deps.finalreport = { summary: () => ({ notVerified: ['The CI run: forge does not push.', 'Server-side push rules were not checked.'] }) };
  const body = prtext.build(ctx).body;
  const rows = body.slice(body.indexOf('## Not verified') + 1, body.indexOf('## Notes')).filter((line) => line !== '');
  assert.deepStrictEqual(rows, ['- Server-side push rules were not checked.', '- The CI run: forge does not push.']);
});

test('prtext: the requirement rows saved at the finish approval stay after the evidence records are gone', (t) => {
  const { repo, ctx } = setup(t);
  const rows = [
    { ac: 'AC-001.1', tests: [{ test: 'mul returns the product', status: 'passed' }], state: 'green' },
    { ac: 'AC-001.2', tests: [], state: 'manual' },
  ];
  prtext.deps.evidence = { acStatus: () => rows };
  const file = prtext.freeze(ctx);
  assert.strictEqual(file, path.join(ctx.feature.dir, prtext.FROZEN));
  prtext.deps.evidence = { acStatus: () => rows.map((row) => Object.assign({}, row, { tests: [] })) };
  const body = prtext.build(ctx).body;
  const at = body.indexOf('## Requirements and tests');
  assert.deepStrictEqual(body.slice(at + 1, at + 5), ['| Requirement | Test |', '|---|---|', '| AC-001.1 | mul returns the product |', '| AC-001.2 | manual |']);
  repo.write('src/app.js', 'changed after the approval\n');
  repo.commit('fix: later change');
  ctx.reload();
  const later = prtext.build(ctx).body;
  assert.ok(later.includes('| AC-001.1 | none |'), 'saved rows of another tree are not used: ' + later.join('\n'));
  prtext.deps.evidence = null;
  assert.strictEqual(prtext.freeze(ctx), null, 'no evidence module: nothing is saved');
});
