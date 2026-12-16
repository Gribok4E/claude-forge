'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, envFor, approveFixture, touchAlive, isolateGit, sandboxOnConfig } = require('./helpers/store');
const store = require('../scripts/lib/store');
const live = require('../scripts/lib/live');
const pr = require('../scripts/commands/pr');

isolateGit();

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const OWN = ['lib/gitrules.js', 'lib/prtext.js', 'commands/base.js', 'commands/pr.js', 'doctor/git-identity.js', 'doctor/git-signing.js'];
const SPEC = '# Spec: Refunds for captured payments\n\n## Goals\n- Refund a captured payment.\n';
const NOT_APPROVED = 'pr: the gate finish is not approved. Run forgectl propose finish; then the user types the line that it prints.';

function setup(t, options) {
  const opts = Object.assign({ remote: true, approve: true, spec: SPEC, dirty: [] }, options);
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  t.after(() => repo.cleanup());
  const bare = path.join(repo.root, 'remote.git');
  if (opts.remote) {
    execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'ignore' });
    repo.git(['remote', 'add', 'origin', bare]);
    repo.git(['push', '-q', 'origin', 'main']);
  }
  repo.git(['checkout', '-q', '-b', 'feature/x']);
  for (const name of opts.dirty) repo.write(name, 'mine\n');
  const typed = ctxFor(repo);
  store.arm(typed, {
    feature: 'feat', branch: typed.branch, kind: 'feature', program: null, tier: 'S', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/feat', domainPath: 'docs/domain.md', base: { ref: opts.remote ? 'origin/main' : 'main', sha: live.head(typed.repo) },
    dirtyAtIntake: opts.dirty, idea: 'refunds', ticket: 'PAY-12', extra: {},
  });
  touchAlive(repo);
  typed.reload();
  if (opts.commit !== false) {
    repo.write('docs/feat/spec.md', opts.spec);
    repo.write('src/app.js', 'one\ntwo\n');
    repo.git(['add', '--', 'docs', 'src']);
    repo.git(['commit', '-q', '-m', 'feat: refunds']);
  }
  typed.reload();
  if (opts.approve) {
    typed.append('verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: typed.live.tree() });
    approveFixture(typed, 'finish', []);
  }
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).slice(0, -1)); return true; } };
  const ctx = ctxFor(repo, { env: envFor(repo, { CLAUDE_CONFIG_DIR: opts.configDir || sandboxOnConfig() }), stream, origin: 'cli', command: 'pr' });
  return { repo, ctx, typed, lines, bare };
}

async function exitOf(ctx, argv) {
  try {
    const code = await pr.run(ctx, argv || []);
    ctx.out.finish();
    return { code, message: null };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, message: err.message };
  }
}

function prFile(ctx) {
  return path.join(ctx.feature.dir, 'pr.md');
}

test('pr: the module has the command shape', () => {
  assert.strictEqual(pr.name, 'pr');
  assert.deepStrictEqual(pr.needs, { repo: true, feature: true, alive: 'armed' });
  assert.ok(pr.summary.length > 10 && pr.usage.startsWith('forgectl pr'));
});

test('pr: usage errors exit 2', async (t) => {
  const { ctx } = setup(t);
  for (const argv of [['--force'], ['--body', '--update'], ['x']]) {
    assert.deepStrictEqual(await exitOf(ctx, argv), { code: 2, message: 'forgectl pr: usage: forgectl pr [--push-only | --update | --body]' });
  }
});

test('pr: prints the push command, writes pr.md and the event, and pushes nothing', async (t) => {
  const { repo, ctx, lines, bare } = setup(t);
  assert.deepStrictEqual(await exitOf(ctx), { code: 0, message: null });
  const tree = ctx.live.tree();
  const text = fs.readFileSync(prFile(ctx), 'utf8');
  const bodyLines = text.split(/\r?\n/).length - 3;
  assert.deepStrictEqual(lines, [
    `ready: gate finish approved, final verify green for tree ${tree.slice(0, 7)}`,
    'push (run it yourself, forge never pushes):',
    '  git push -u origin feature/x',
    'PR title: PAY-12 Refunds for captured payments',
    `PR text: ${bodyLines} lines. Print it: forgectl pr --body   (copy: .git/forge/feat/pr.md)`,
    'size: 1 commit, 2 files, +2 -1 code lines, +4 lines in docs/feat/',
    'CI was not seen by forge. If it fails, people comment, or a bug comes back: /forge:fix ci | comments | bug',
  ]);
  assert.ok(text.startsWith('PAY-12 Refunds for captured payments\n\n## What\n- Refund a captured payment.\n'));
  assert.ok(bodyLines <= 40);
  assert.deepStrictEqual(store.lastEvent(ctx, 'pr.printed').data, { mode: 'full', tree, commits: 1, files: 2 });
  assert.strictEqual(execFileSync('git', ['--git-dir', bare, 'branch', '--list', 'feature/x'], { encoding: 'utf8' }).trim(), '');
  assert.strictEqual(repo.git(['status', '--porcelain']), '');
});

test('pr: --body prints only the body', async (t) => {
  const { ctx, lines } = setup(t);
  assert.strictEqual((await exitOf(ctx, ['--body'])).code, 0);
  assert.strictEqual(lines[0], '## What');
  assert.ok(lines.length <= 40 && lines.includes('## Not verified'));
  assert.deepStrictEqual(lines.filter((line) => /\bCI\b/.test(line)), ['- The CI run: forge does not push.']);
  assert.deepStrictEqual(fs.readFileSync(prFile(ctx), 'utf8').split(/\r?\n/).slice(2, -1), lines);
  assert.strictEqual(store.lastEvent(ctx, 'pr.printed').data.mode, 'body');
});

test('pr: with the sandbox off, the body and pr.md list "sandbox off" first under "Not verified"; with it on they do not', async (t) => {
  const repo = makeRepo({ files: {} });
  t.after(() => repo.cleanup());
  const off = setup(t, { configDir: repo.root });
  assert.strictEqual((await exitOf(off.ctx, ['--body'])).code, 0);
  const at = off.lines.indexOf('## Not verified');
  assert.strictEqual(off.lines[at + 1], '- Weakened: sandbox off, approvals are not protected against a model');
  assert.match(fs.readFileSync(prFile(off.ctx), 'utf8'), /- Weakened: sandbox off/);
  const on = setup(t);
  assert.strictEqual((await exitOf(on.ctx, ['--body'])).code, 0);
  assert.ok(!on.lines.some((line) => /sandbox/.test(line)));
});

test('pr: --push-only works before the gate finish and writes no PR text', async (t) => {
  const { ctx, lines } = setup(t, { approve: false });
  assert.deepStrictEqual(await exitOf(ctx), { code: 1, message: NOT_APPROVED });
  assert.deepStrictEqual(await exitOf(ctx, ['--body']), { code: 1, message: NOT_APPROVED });
  assert.strictEqual((await exitOf(ctx, ['--push-only'])).code, 0);
  assert.deepStrictEqual(lines, [
    'push only: the gate finish is not approved. This early push only tests the rules of the server.',
    'push (run it yourself, forge never pushes):',
    '  git push -u origin feature/x',
    'size: 1 commit, 2 files, +2 -1 code lines, +4 lines in docs/feat/',
  ]);
  assert.strictEqual(fs.existsSync(prFile(ctx)), false);
  assert.strictEqual(store.lastEvent(ctx, 'pr.printed').data.mode, 'push-only');
});

test('pr: --push-only refuses without a commit of its own', async (t) => {
  const { ctx } = setup(t, { approve: false, commit: false });
  assert.deepStrictEqual(await exitOf(ctx, ['--push-only']), { code: 1, message: 'pr: nothing to push: the branch has no commit of its own.' });
  assert.strictEqual(store.lastEvent(ctx, 'pr.printed'), null);
});

test('pr: refuses when the code changed after the final verify', async (t) => {
  const { repo, ctx } = setup(t);
  repo.write('src/app.js', 'changed\n');
  repo.commit('fix: late change');
  ctx.reload();
  assert.deepStrictEqual(await exitOf(ctx), { code: 1, message: 'pr: the code changed after the final verify. The user types /forge:fix, or run forgectl verify --final.' });
  assert.strictEqual(fs.existsSync(prFile(ctx)), false);
});

test('pr: an approved finish without final evidence on this machine (an adopted feature) asks for verify --final', async (t) => {
  const { repo, ctx } = setup(t, { approve: false });
  approveFixture(ctxFor(repo), 'finish', []);
  ctx.reload();
  assert.deepStrictEqual(await exitOf(ctx), { code: 1, message: 'pr: no final evidence on this machine. Run forgectl verify --final.' });
});

test('pr: refuses for files that are not committed, but not for files that were dirty at intake', async (t) => {
  const { repo, ctx } = setup(t, { dirty: ['my notes.txt'] });
  assert.strictEqual((await exitOf(ctx)).code, 0);
  repo.write('docs/feat/verify.md', '# Verification\n');
  repo.write('docs/feat/zz.md', 'z\n');
  assert.deepStrictEqual(await exitOf(ctx), { code: 1, message: 'pr: 2 files are not committed (first: docs/feat/verify.md). Commit them first.' });
  fs.rmSync(path.join(repo.top, 'docs', 'feat', 'zz.md'));
  assert.deepStrictEqual(await exitOf(ctx), { code: 1, message: 'pr: 1 file is not committed (first: docs/feat/verify.md). Commit them first.' });
});

test('pr: refuses while a fix is open', async (t) => {
  const { ctx } = setup(t);
  ctx.append('fix.opened', { n: 2, kind: 'comments', ref: 'PR 4', tree: 'abc' });
  ctx.reload();
  const message = 'pr: fix F2 is open. Finish it: forgectl propose finish; then the user types the line that it prints.';
  assert.deepStrictEqual(await exitOf(ctx), { code: 1, message });
  assert.deepStrictEqual(await exitOf(ctx, ['--update']), { code: 1, message });
});

test('pr: refuses for a possible secret in the text and writes nothing', async (t) => {
  const key = 'AKIA' + 'IOSFODNN7ABCDEFG';
  const { ctx, lines } = setup(t, { spec: `# Spec: Keys\n\n## Goals\n- Use ${key} for the upload.\n` });
  assert.deepStrictEqual(await exitOf(ctx), { code: 1, message: 'pr: the PR text holds a possible secret at line 4 (aws-key-id). Fix the source document and run again.' });
  assert.strictEqual(fs.existsSync(prFile(ctx)), false);
  assert.deepStrictEqual(lines, []);
});

test('pr: no remote refuses but still writes the PR text', async (t) => {
  const { ctx, lines } = setup(t, { remote: false });
  assert.deepStrictEqual(await exitOf(ctx), { code: 1, message: 'pr: no remote. Add one yourself, then run forgectl pr again.' });
  assert.ok(fs.readFileSync(prFile(ctx), 'utf8').startsWith('PAY-12 Refunds for captured payments\n'));
  assert.deepStrictEqual(lines, []);
  assert.deepStrictEqual(await exitOf(ctx, ['--push-only']), { code: 1, message: 'pr: no remote. Add one yourself, then run forgectl pr again.' });
  assert.strictEqual((await exitOf(ctx, ['--body'])).code, 0, '--body pushes nothing, so it prints the text without a remote');
  assert.strictEqual(lines[0], '## What');
});

test('pr: a diverged branch refuses in every mode and never prints a force push', async (t) => {
  const { repo, ctx, lines } = setup(t, { approve: false });
  repo.git(['push', '-q', 'origin', 'feature/x']);
  repo.git(['commit', '-q', '--amend', '-m', 'feat: rewritten']);
  const typed = ctxFor(repo);
  typed.append('verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: typed.live.tree() });
  approveFixture(typed, 'finish', []);
  ctx.reload();
  const message = 'pr: the branch and its remote copy have diverged. Forge prints no force push. Decide yourself.';
  for (const argv of [[], ['--push-only'], ['--update'], ['--body']]) {
    const result = await exitOf(ctx, argv);
    assert.deepStrictEqual(result, { code: 1, message }, argv.join(' '));
  }
  assert.ok(!/--force|push -f|push \+/.test(lines.join('\n')));
  assert.deepStrictEqual(lines, []);
});

test('pr: --update prints the push command and the reply table', async (t) => {
  const { ctx, typed, lines } = setup(t, { approve: false });
  typed.append('fix.opened', { n: 1, kind: 'comments', ref: 'PR 4', tree: 'abc' });
  typed.append('finding.added', {
    id: 'FD-001', round: 0, scope: 'fix', milestone: null, fix: 1, source: 'human', lens: null, severity: 'minor', title: 'Rename the method',
    file: 'src/app.js', line: 2, refs: [], evidence: 'The reviewer asked for a better name here.', fingerprint: 'aaaabbbbcccc', tree: 'abc',
  });
  typed.append('finding.closed', { id: 'FD-001', end: 'fixed', commit: '3f9a2c1d0e', noTest: 'a rename' });
  typed.append('fix.closed', { n: 1, findings: ['FD-001'], tree: 'abc' });
  typed.append('verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: typed.live.tree() });
  approveFixture(typed, 'finish', []);
  ctx.reload();
  assert.strictEqual((await exitOf(ctx, ['--update'])).code, 0);
  assert.deepStrictEqual(lines.slice(1, 7), [
    'push (run it yourself, forge never pushes):',
    '  git push -u origin feature/x',
    'reply table (post it yourself, forge never posts a comment):',
    '  | Comment (file:line) | Fixed / Not fixed / Partly fixed | Why | Commit |',
    '  |---|---|---|---|',
    '  | Rename the method (src/app.js:2) | Fixed | a rename | 3f9a2c1 |',
  ]);
  assert.strictEqual(store.lastEvent(ctx, 'pr.printed').data.mode, 'update');
});

test('pr: --update without a comment of a person says so', async (t) => {
  const { ctx, lines } = setup(t);
  assert.strictEqual((await exitOf(ctx, ['--update'])).code, 0);
  assert.strictEqual(lines[3], 'reply table: no comment of a person was recorded in the last fix.');
});

test('no-push scan: no script of this group starts a push, a fetch or a host program', () => {
  for (const rel of OWN) {
    const text = fs.readFileSync(path.join(SCRIPTS, ...rel.split('/')), 'utf8');
    assert.ok(!/child_process|proc\.run|runAsync|spawn|execFile/.test(text), rel + ' starts a process itself');
    const calls = text.match(/\b(?:git|gitOk|out|configGet)\(\s*\w+\s*,\s*\[[^\]]*\]/g) || [];
    for (const call of calls) assert.ok(!/['"](?:push|fetch|pull|clone|ls-remote|merge|rebase|reset|checkout|commit|stash|clean)['"]/.test(call), `${rel}: ${call}`);
    assert.ok(!/['"`](?:gh|hub)['"`]/.test(text), rel + ' names a host program');
    assert.ok(!/--force|--no-gpg-sign['"`]\s*[,\]]/.test(text.replace(/=== '--no-gpg-sign'/g, '')), rel + ' holds a forbidden flag');
  }
});
