'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, touchAlive, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const live = require('../scripts/lib/live');
const gitrules = require('../scripts/lib/gitrules');

isolateGit();

const NAME = 'Forge Test';
const EMAIL = 'forge-test@example.invalid';

function repoWith(t, subjects) {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' }, commit: false });
  t.after(() => repo.cleanup());
  (subjects || ['initial']).forEach((subject, i) => {
    repo.write('a.txt', `a ${i}\n`);
    repo.commit(subject);
  });
  return repo;
}

function many(n, make) {
  return Array.from({ length: n }, (unused, i) => make(i));
}

function withRemote(repo) {
  const bare = path.join(repo.root, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'ignore' });
  repo.git(['remote', 'add', 'origin', bare]);
  repo.git(['push', '-q', 'origin', 'main']);
  return bare;
}

function arm(repo, base, extra) {
  const ctx = ctxFor(repo);
  fs.mkdirSync(path.join(repo.top, 'docs', 'feat'), { recursive: true });
  store.arm(ctx, {
    feature: 'feat', branch: ctx.branch, kind: 'feature', program: null, tier: 'M', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/feat', domainPath: 'docs/domain.md', base: { ref: base, sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'fixture feature', ticket: null, extra: extra || {},
  });
  touchAlive(repo);
  return ctx.reload();
}

/** main gets 2 commits after the fork, the feature 3; both change shared.txt (experiment e3). */
function behindRepo(t, options) {
  const opts = options || {};
  const repo = repoWith(t);
  repo.write('shared.txt', 'one\ntwo\nthree\n');
  repo.write('base-only.txt', 'x\n');
  repo.commit('shared');
  if (opts.remote !== false) withRemote(repo);
  repo.git(['checkout', '-q', '-b', 'feature/x']);
  repo.write('shared.txt', opts.conflict === false ? 'one\ntwo\nthree\nfour\n' : 'one\nFEATURE\nthree\n');
  repo.commit('feature 1');
  repo.write('mine.txt', 'm\n');
  repo.commit('feature 2');
  repo.write('mine.txt', 'm2\n');
  repo.commit('feature 3');
  repo.git(['checkout', '-q', 'main']);
  repo.write('shared.txt', opts.conflict === false ? 'zero\none\ntwo\nthree\n' : 'one\nBASE\nthree\n');
  repo.commit('base 1');
  repo.write('base-only.txt', 'y\n');
  repo.commit('base 2');
  if (opts.remote !== false) repo.git(['push', '-q', 'origin', 'main']);
  repo.git(['checkout', '-q', 'feature/x']);
  if (opts.remote !== false) {
    repo.git(['reset', '-q', '--hard', 'HEAD']);
    if (opts.fetch !== false) repo.git(['fetch', '-q', 'origin']);
  }
  return repo;
}

test('gitrules: isProtected knows the fixed names, the base and the extra names', () => {
  for (const name of ['main', 'master', 'develop', 'dev', 'trunk', 'release/1.2', 'hotfix/x']) assert.strictEqual(gitrules.isProtected(name, {}), true, name);
  assert.strictEqual(gitrules.isProtected('feature/x'), false);
  assert.strictEqual(gitrules.isProtected(null, { base: 'main' }), false);
  assert.strictEqual(gitrules.isProtected('integration', { base: 'origin/integration' }), true);
  assert.strictEqual(gitrules.isProtected('integration', { base: { ref: 'integration', sha: 'x' } }), true);
  assert.strictEqual(gitrules.isProtected('team/next', { base: 'fork/team/next', remote: 'fork' }), true);
  assert.strictEqual(gitrules.isProtected('stage', { extra: ['stage'] }), true);
  assert.strictEqual(gitrules.isProtected('feature/integration', { base: 'origin/integration' }), false);
});

test('gitrules: refPrefixFree names the branch that blocks forge/<feature>/', (t) => {
  const repo = repoWith(t);
  assert.deepStrictEqual(gitrules.refPrefixFree(repo.top, 'feat'), { ok: true, blocker: null });
  repo.git(['branch', 'forge/feat']);
  assert.deepStrictEqual(gitrules.refPrefixFree(repo.top, 'feat'), { ok: false, blocker: 'forge/feat' });
  assert.deepStrictEqual(gitrules.refPrefixFree(repo.top, 'other'), { ok: true, blocker: null });
  repo.git(['branch', '-D', 'forge/feat']);
  repo.git(['branch', 'forge']);
  assert.deepStrictEqual(gitrules.refPrefixFree(repo.top, 'other'), { ok: false, blocker: 'forge' });
});

test('gitrules: detectMessage finds each of the 5 templates', (t) => {
  const cases = [
    ['{ticket} {text}', (i) => `PAY-${i + 1} Add part ${i}`],
    ['{ticket}: {text}', (i) => `PAY-${i + 1}: add part ${i}`],
    ['{type}: {text}', (i) => `${i % 2 ? 'feat' : 'fix(api)'}: add part ${i}`],
    ['{type}: {text} ({ticket})', (i) => `feat: add part ${i} (PAY-${i + 1})`],
    ['{text}', (i) => `Add part ${i}`],
  ];
  for (const [template, make] of cases) {
    const repo = repoWith(t, many(17, make).concat(['Merge something odd', 'tmp', 'x']));
    const found = gitrules.detectMessage(repo.top, 'main');
    assert.strictEqual(found.template, template);
    assert.strictEqual(found.needsTicket, template.includes('{ticket}'));
    if (template !== '{text}') {
      assert.strictEqual(found.source, '17 of 20 subjects on main');
      assert.strictEqual(found.example, make(16));
    }
  }
});

test('gitrules: detectMessage gives {text} for a mixed history and reads a commitlint file', (t) => {
  const mixed = many(7, (i) => `PAY-${i} Add ${i}`).concat(many(7, (i) => `feat: add ${i}`), many(6, (i) => `Add ${i}`));
  const repo = repoWith(t, mixed);
  const found = gitrules.detectMessage(repo.top, 'main');
  assert.strictEqual(found.template, '{text}');
  assert.strictEqual(found.needsTicket, false);
  repo.write('commitlint.config.js', 'module.exports = {};\n');
  const linted = gitrules.detectMessage(repo.top, 'main');
  assert.strictEqual(linted.template, '{type}: {text}');
  assert.match(linted.source, /commitlint/);
});

test('gitrules: detectMessage needs 12 of 20, not 11', (t) => {
  const eleven = repoWith(t, many(11, (i) => `feat: add ${i}`).concat(many(9, (i) => `Add ${i}`)));
  assert.strictEqual(gitrules.detectMessage(eleven.top, 'main').template, '{text}');
  const twelve = repoWith(t, many(12, (i) => `feat: add ${i}`).concat(many(8, (i) => `Add ${i}`)));
  assert.strictEqual(gitrules.detectMessage(twelve.top, 'main').template, '{type}: {text}');
});

test('gitrules: subject fills the stored template and cuts at 72 characters', () => {
  const control = (template, ticket) => ({ ticket: ticket || null, extra: { git: { message: { template } } } });
  assert.strictEqual(gitrules.subject(control('{ticket} {text}', 'PAY-12'), { type: 'feat', text: 'Add refund endpoint' }), 'PAY-12 Add refund endpoint');
  assert.strictEqual(gitrules.subject(control('{type}: {text} ({ticket})', 'PAY-12'), { type: 'fix', text: 'reject  a refund\nabove paid' }), 'fix: reject a refund above paid (PAY-12)');
  assert.strictEqual(gitrules.subject({ extra: {} }, { text: 'Add it' }), 'Add it');
  const long = gitrules.subject(control('{type}: {text} ({ticket})', 'PAY-12'), { type: 'feat', text: 'x'.repeat(200) });
  assert.strictEqual(long.length, 72);
  assert.ok(long.startsWith('feat: xxx') && long.endsWith(' (PAY-12)'));
  assert.throws(() => gitrules.subject(control('{type}: {text}'), { type: 'feature', text: 'x' }), { code: 'ETYPE' });
  assert.throws(() => gitrules.subject(control('{ticket} {text}'), { text: 'x' }), { code: 'ENOTICKET' });
  assert.throws(() => gitrules.subject(control('{text}'), { text: '  ' }), { code: 'ETEXT' });
});

test('gitrules: checkSubjects names pattern, length, fixup and co-author problems and skips merges', (t) => {
  const repo = repoWith(t);
  const from = repo.git(['rev-parse', 'HEAD']);
  const commit = (message) => {
    repo.write('a.txt', message + '\n');
    repo.git(['add', '-A']);
    repo.git(['commit', '-q', '-m', message]);
  };
  commit('feat: add the endpoint');
  commit('Added stuff');
  commit('fixup! feat: add the endpoint');
  commit('WIP more');
  commit('fix: ' + 'y'.repeat(80));
  commit('docs: the spec\n\nTask T-001\n\nCo-Authored-By: Some Bot <bot@example.invalid>');
  repo.git(['checkout', '-q', '-b', 'side', from]);
  repo.write('side.txt', 's\n');
  repo.commit('test: side');
  repo.git(['checkout', '-q', 'main']);
  repo.git(['merge', '-q', '--no-ff', '-m', 'Merge branch side', 'side']);
  const control = { extra: { git: { message: { template: '{type}: {text}' }, coAuthor: 'none' } } };
  const found = gitrules.checkSubjects(repo.top, { from, to: 'HEAD', control });
  assert.deepStrictEqual(found.map((item) => item.problem).sort(), ['co-author trailer', 'fixup or wip', 'fixup or wip', 'longer than 72', 'pattern']);
  assert.strictEqual(found.find((item) => item.problem === 'pattern').subject, 'Added stuff');
  assert.ok(found.every((item) => /^[0-9a-f]{7}$/.test(item.sha)));
  const relaxed = gitrules.checkSubjects(repo.top, { from, to: 'HEAD', control: { extra: { git: { message: { template: '{type}: {text}' } } } } });
  assert.ok(!relaxed.some((item) => item.problem === 'co-author trailer'));
});

test('gitrules: signing reads the state', (t) => {
  const repo = repoWith(t);
  assert.deepStrictEqual(gitrules.signing(repo.top), { on: false, format: 'openpgp', keyFile: null, keyFileExists: null });
  repo.git(['config', 'commit.gpgsign', 'true']);
  repo.git(['config', 'user.signingkey', 'ABCDEF12']);
  assert.deepStrictEqual(gitrules.signing(repo.top), { on: true, format: 'openpgp', keyFile: null, keyFileExists: null });
  repo.git(['config', 'gpg.format', 'ssh']);
  const key = path.join(repo.root, 'key with space.pub');
  repo.git(['config', 'user.signingkey', key]);
  assert.deepStrictEqual(gitrules.signing(repo.top), { on: true, format: 'ssh', keyFile: key, keyFileExists: false });
  fs.writeFileSync(key, 'ssh-ed25519 AAAA\n');
  assert.strictEqual(gitrules.signing(repo.top).keyFileExists, true);
  repo.git(['config', 'user.signingkey', 'ssh-ed25519 AAAAC3Nza']);
  assert.deepStrictEqual(gitrules.signing(repo.top), { on: true, format: 'ssh', keyFile: null, keyFileExists: null });
});

test('gitrules: identity gives booleans and never the values', (t) => {
  const repo = repoWith(t);
  const full = gitrules.identity(repo.top);
  assert.deepStrictEqual(full, { name: true, email: true });
  assert.ok(!JSON.stringify(full).includes(NAME) && !JSON.stringify(full).includes(EMAIL));
  repo.git(['config', '--unset', 'user.email']);
  assert.deepStrictEqual(gitrules.identity(repo.top), { name: true, email: false });
});

test('gitrules: isPublished is true only for a commit that a remote branch holds', (t) => {
  const repo = repoWith(t);
  withRemote(repo);
  const pushed = repo.git(['rev-parse', 'HEAD']);
  repo.write('a.txt', 'local\n');
  const local = repo.commit('local');
  assert.strictEqual(gitrules.isPublished(repo.top, pushed), true);
  assert.strictEqual(gitrules.isPublished(repo.top, local), false);
});

test('gitrules: baseState gives behind, ahead, overlap and the conflict and leaves the working tree alone', (t) => {
  const repo = behindRepo(t);
  repo.write('dirty.txt', 'not committed\n');
  const before = repo.git(['status', '--porcelain']);
  const head = repo.git(['rev-parse', 'HEAD']);
  const state = gitrules.baseState(arm(repo, 'origin/main'));
  assert.strictEqual(state.known, true);
  assert.deepStrictEqual([state.remote, state.base, state.ref], ['origin', 'main', 'origin/main']);
  assert.deepStrictEqual([state.behind, state.ahead], [2, 3]);
  assert.strictEqual(state.sha, repo.git(['rev-parse', '--short=7', 'origin/main']));
  assert.deepStrictEqual(state.overlap, ['shared.txt']);
  assert.deepStrictEqual(state.rehearsal, { ok: false, conflicts: ['shared.txt'] });
  assert.strictEqual(state.published, false);
  assert.ok(!Number.isNaN(Date.parse(state.fetchedAt)));
  assert.strictEqual(repo.git(['status', '--porcelain']), before);
  assert.strictEqual(repo.git(['rev-parse', 'HEAD']), head);
  assert.strictEqual(repo.read('shared.txt'), 'one\nFEATURE\nthree\n');
});

test('gitrules: baseState with a clean rehearsal, a stored local name and a published branch', (t) => {
  const repo = behindRepo(t, { conflict: false });
  repo.git(['push', '-q', 'origin', 'feature/x']);
  const state = gitrules.baseState(arm(repo, 'main'));
  assert.strictEqual(state.ref, 'origin/main');
  assert.deepStrictEqual(state.overlap, ['shared.txt']);
  assert.deepStrictEqual(state.rehearsal, { ok: true, conflicts: [] });
  assert.strictEqual(state.published, true);
});

test('gitrules: baseState never fetched gives fetchedAt null; no remote compares with the local base', (t) => {
  const never = behindRepo(t, { fetch: false });
  const first = gitrules.baseState(arm(never, 'origin/main'));
  assert.strictEqual(first.fetchedAt, null);
  assert.strictEqual(first.remote, 'origin');
  const local = behindRepo(t, { remote: false });
  const state = gitrules.baseState(arm(local, 'main'));
  assert.deepStrictEqual([state.known, state.remote, state.ref, state.fetchedAt], [true, null, 'main', null]);
  assert.deepStrictEqual([state.behind, state.ahead, state.published], [2, 3, false]);
});

test('gitrules: baseState throws ENOBASE without a stored base and is not known for a missing ref', (t) => {
  const repo = repoWith(t);
  assert.throws(() => gitrules.baseState(arm(repo, null)), { code: 'ENOBASE' });
  const other = repoWith(t);
  const state = gitrules.baseState(arm(other, 'origin/nowhere'));
  assert.deepStrictEqual([state.known, state.behind, state.rehearsal], [false, null, null]);
});

test('gitrules: remoteName and remoteCopy', (t) => {
  const repo = repoWith(t);
  assert.strictEqual(gitrules.remoteName(repo.top, { base: { ref: 'main' }, extra: {} }), null);
  withRemote(repo);
  assert.strictEqual(gitrules.remoteName(repo.top, { base: { ref: 'main' }, extra: {} }), 'origin');
  assert.strictEqual(gitrules.remoteName(repo.top, { base: { ref: 'main' }, extra: { git: { remote: 'gone' } } }), 'origin');
  repo.git(['checkout', '-q', '-b', 'feature/x']);
  assert.strictEqual(gitrules.remoteCopy(repo.top, 'origin', 'feature/x'), 'none');
  repo.write('a.txt', 'one\n');
  repo.commit('one');
  repo.git(['push', '-q', 'origin', 'feature/x']);
  assert.strictEqual(gitrules.remoteCopy(repo.top, 'origin', 'feature/x'), 'same');
  repo.write('a.txt', 'two\n');
  repo.commit('two');
  assert.strictEqual(gitrules.remoteCopy(repo.top, 'origin', 'feature/x'), 'ahead');
  repo.git(['reset', '-q', '--hard', 'HEAD~2']);
  assert.strictEqual(gitrules.remoteCopy(repo.top, 'origin', 'feature/x'), 'behind');
  repo.write('a.txt', 'other\n');
  repo.commit('other');
  assert.strictEqual(gitrules.remoteCopy(repo.top, 'origin', 'feature/x'), 'diverged');
});

test('gitrules: checkCommitCommand passes a plain commit and ignores other commands', () => {
  const facts = { branch: 'feature/x', base: { ref: 'origin/main', sha: 'x' }, headPublished: true };
  for (const command of [
    'git commit -m "feat: add it"',
    'git add -- src/a.js "src/b c.js" && git commit -m "feat: add it"',
    'git -C "/some dir/repo" commit -m "docs: never use --no-verify, -a or --amend here"',
    'git commit -F message.txt',
    'git commit -m "x" -- src/a.js',
    "git commit -m 'feat: a; git add -A'",
    'git status && git log -n 3',
    'echo "git commit --amend"',
    'git add -A',
  ]) assert.strictEqual(gitrules.checkCommitCommand(command, facts), null, command);
});

test('gitrules: checkCommitCommand finds each of the 5 rules with its text', () => {
  const facts = { branch: 'feature/x', base: { ref: 'origin/develop', sha: 'x' }, headPublished: false };
  const rule = (command, extra) => {
    const found = gitrules.checkCommitCommand(command, Object.assign({}, facts, extra));
    return found === null ? null : found.rule;
  };
  assert.strictEqual(rule('git commit -m x', { branch: 'main' }), 'protected-branch');
  assert.strictEqual(rule('git commit -m x', { branch: 'develop' }), 'protected-branch');
  assert.strictEqual(rule('git commit -m x', { branch: 'integration', base: 'origin/integration' }), 'protected-branch');
  assert.strictEqual(rule('git commit --amend -m x', { headPublished: true }), 'amend-published');
  assert.strictEqual(rule('git commit --amend -m x'), null);
  for (const command of ['git commit --no-verify -m x', 'git commit -n -m x', 'git commit -nm x', 'FOO=1 git commit -qn -m x']) assert.strictEqual(rule(command), 'no-verify', command);
  for (const command of ['git commit --no-gpg-sign -m x', 'git -c commit.gpgsign=false commit -m x', 'git -c commit.gpgSign=0 commit -m x']) assert.strictEqual(rule(command), 'no-sign', command);
  for (const command of ['git commit -a -m x', 'git commit -am x', 'git commit --all -m x', 'git add -A && git commit -m x', 'git add . ; git commit -m x', 'git add -u\ngit commit -m x', 'git commit -m x .']) {
    assert.strictEqual(rule(command), 'add-all', command);
  }
  const text = (command, extra) => gitrules.checkCommitCommand(command, Object.assign({}, facts, extra)).message;
  assert.strictEqual(text('git commit -m x', { branch: 'main' }), 'forge: commit refused: main is a protected branch. Work on the feature branch.');
  assert.strictEqual(text('git commit --amend', { headPublished: true }), 'forge: commit refused: the last commit is already on a remote branch. Make a new commit instead of --amend.');
  assert.strictEqual(text('git commit -n'), "forge: commit refused: --no-verify skips the repo's own checks. Fix what the hook reports, or tell the user.");
  assert.strictEqual(text('git commit --no-gpg-sign'), 'forge: commit refused: forge never turns commit signing off. If signing fails, stop and tell the user.');
  assert.strictEqual(text('git commit -a'), 'forge: commit refused: stage explicit paths (git add -- <path> ...), never -a, -A, "." or -u.');
});

test('gitrules: stripCredentials removes user and token from URLs only', () => {
  assert.strictEqual(gitrules.stripCredentials('see https://bob:tok123@host.example/x.git now'), 'see https://host.example/x.git now');
  assert.strictEqual(gitrules.stripCredentials('http://ghp_abc@host.example/x'), 'http://host.example/x');
  assert.strictEqual(gitrules.stripCredentials('ssh://deploy:pw@host.example/x and ssh://git@host.example/y'), 'ssh://host.example/x and ssh://git@host.example/y');
  assert.strictEqual(gitrules.stripCredentials('mail me@example.invalid or git@host.example:org/repo.git'), 'mail me@example.invalid or git@host.example:org/repo.git');
});
