'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge git test '));
const home = path.join(tmp, 'home');
const hooks = path.join(tmp, 'no-hooks');
fs.mkdirSync(home);
fs.mkdirSync(hooks);
fs.writeFileSync(path.join(home, 'gitconfig'), '');
for (const name of Object.keys(process.env)) {
  if (/^GIT_/i.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  XDG_CONFIG_HOME: path.join(home, 'xdg'),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
});

const lib = require('../scripts/lib/git');

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let count = 0;
function makeRepo() {
  count += 1;
  const top = path.join(tmp, `repo ${count}`);
  fs.mkdirSync(top);
  const raw = (...args) => execFileSync('git', ['-C', top, ...args], { encoding: 'utf8', timeout: 60000 });
  raw('init', '-q');
  raw('symbolic-ref', 'HEAD', 'refs/heads/main');
  raw('config', 'user.name', 'Forge Test');
  raw('config', 'user.email', 'forge-test@example.invalid');
  raw('config', 'commit.gpgsign', 'false');
  raw('config', 'core.hooksPath', hooks);
  const write = (rel, content) => {
    const file = path.join(top, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  };
  const commit = (message) => {
    raw('add', '-A');
    raw('commit', '-q', '--allow-empty', '-m', message);
    return raw('rev-parse', 'HEAD').trim();
  };
  return { top, raw, write, commit };
}

test('git: runs in the given folder and returns code, stdout and stderr', () => {
  const repo = makeRepo();
  const ok = lib.git(repo.top, ['rev-parse', '--show-toplevel']);
  assert.strictEqual(ok.code, 0);
  assert.strictEqual(fs.realpathSync(ok.stdout.trim()), fs.realpathSync(repo.top));
  const bad = lib.git(repo.top, ['rev-parse', '--verify', 'no-such-ref']);
  assert.notStrictEqual(bad.code, 0);
  assert.match(bad.stderr, /fatal/);
  assert.deepStrictEqual(Object.keys(ok).sort(), ['code', 'stderr', 'stdout']);
});

test('git: sets the no-prompt and no-lock variables, passes env and input', () => {
  const repo = makeRepo();
  const out = lib.git(repo.top, ['-c', 'alias.show-env=!node -e "console.log([process.env.GIT_TERMINAL_PROMPT, process.env.GIT_OPTIONAL_LOCKS, process.env.FORGE_X].join())"', 'show-env'], {
    env: { FORGE_X: 'yes', GIT_TERMINAL_PROMPT: '1' },
  });
  assert.strictEqual(out.stdout.trim(), '0,0,yes');
  const hashed = lib.git(repo.top, ['hash-object', '--stdin'], { input: 'hello\n' });
  assert.strictEqual(hashed.stdout.trim(), 'ce013625030ba8dba906f756967f9e9ca394464a');
});

test('git: refuses fetch, pull, push and clone', () => {
  const repo = makeRepo();
  const cases = [
    ['push'],
    ['fetch', '--all'],
    ['pull', '--rebase'],
    ['clone', 'x', 'y'],
    ['-c', 'a.b=c', 'push', 'origin', 'main'],
    ['--no-pager', 'fetch'],
    ['-C', 'sub', '--git-dir', '.git', 'push'],
    ['--git-dir=.git', 'PUSH'.toLowerCase()],
  ];
  for (const args of cases) {
    assert.throws(() => lib.git(repo.top, args), { code: 'EGITNET' }, args.join(' '));
    assert.throws(() => lib.gitOk(repo.top, args), { code: 'EGITNET' }, args.join(' '));
  }
  assert.strictEqual(lib.git(repo.top, ['-c', 'x.y=push', 'status', '--short']).code, 0);
  repo.write('push', 'a file named like a command\n');
  assert.strictEqual(lib.git(repo.top, ['add', '--', 'push']).code, 0);
});

test('gitOk: returns trimmed stdout and throws EGIT with the command and stderr', () => {
  const repo = makeRepo();
  repo.commit('first');
  assert.strictEqual(lib.gitOk(repo.top, ['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
  assert.throws(
    () => lib.gitOk(repo.top, ['rev-parse', '--verify', 'no-such-ref']),
    (err) => {
      assert.strictEqual(err.code, 'EGIT');
      assert.match(err.message, /rev-parse --verify no-such-ref/);
      assert.match(err.message, /fatal/);
      assert.notStrictEqual(err.exitCode, 0);
      return true;
    },
  );
  assert.throws(() => lib.gitOk(path.join(tmp, 'not there'), ['status']), { code: 'EGIT' });
});

test('statusPorcelain: clean repo gives an empty list', () => {
  const repo = makeRepo();
  repo.write('a.txt', 'a\n');
  repo.commit('first');
  assert.deepStrictEqual(lib.statusPorcelain(repo.top), []);
});

test('statusPorcelain: rename, untracked file in a new folder, space and non-ASCII names', () => {
  const repo = makeRepo();
  repo.write('old name.txt', 'one\ntwo\nthree\nfour\n');
  repo.write('mod.txt', 'a\n');
  repo.write('gone.txt', 'a\n');
  repo.commit('first');

  repo.raw('mv', 'old name.txt', 'new name.txt');
  repo.write('mod.txt', 'b\n');
  fs.rmSync(path.join(repo.top, 'gone.txt'));
  repo.write('new folder/deep/note one.txt', 'x\n');
  repo.write('zażółć ü.txt', 'x\n');
  repo.write('staged.txt', 'x\n');
  repo.raw('add', 'staged.txt');

  const byPath = {};
  for (const e of lib.statusPorcelain(repo.top)) byPath[e.path.normalize('NFC')] = e;
  assert.deepStrictEqual(byPath['new name.txt'], { x: 'R', y: ' ', path: 'new name.txt', origPath: 'old name.txt' });
  assert.deepStrictEqual(byPath['mod.txt'], { x: ' ', y: 'M', path: 'mod.txt', origPath: null });
  assert.deepStrictEqual(byPath['gone.txt'], { x: ' ', y: 'D', path: 'gone.txt', origPath: null });
  assert.deepStrictEqual(byPath['new folder/deep/note one.txt'], { x: '?', y: '?', path: 'new folder/deep/note one.txt', origPath: null });
  assert.deepStrictEqual(byPath['staged.txt'], { x: 'A', y: ' ', path: 'staged.txt', origPath: null });
  const odd = byPath['zażółć ü.txt'.normalize('NFC')];
  assert.ok(odd, 'the non-ASCII name is not quoted or escaped');
  assert.strictEqual(odd.x + odd.y, '??');
  assert.strictEqual(Object.keys(byPath).length, 6);
});

test('statusPorcelain: throws outside a repository', () => {
  const plain = path.join(tmp, 'plain folder');
  fs.mkdirSync(plain);
  assert.throws(() => lib.statusPorcelain(plain), { code: 'EGIT' });
});

test('headSha and currentBranch: repo without commits, normal and detached', () => {
  const repo = makeRepo();
  assert.strictEqual(lib.headSha(repo.top), null);
  assert.strictEqual(lib.currentBranch(repo.top), 'main');
  repo.write('untracked.txt', 'x\n');
  assert.deepStrictEqual(lib.statusPorcelain(repo.top), [{ x: '?', y: '?', path: 'untracked.txt', origPath: null }]);

  const sha = repo.commit('first');
  assert.match(sha, /^[0-9a-f]{40,64}$/);
  assert.strictEqual(lib.headSha(repo.top), sha);
  repo.raw('checkout', '-q', '-b', 'feature/with-slash');
  assert.strictEqual(lib.currentBranch(repo.top), 'feature/with-slash');
  repo.raw('checkout', '-q', '--detach');
  assert.strictEqual(lib.currentBranch(repo.top), null);
  assert.strictEqual(lib.headSha(repo.top), sha);

  const plain = path.join(tmp, 'plain 2');
  fs.mkdirSync(plain);
  assert.throws(() => lib.headSha(plain), { code: 'EGIT' });
  assert.throws(() => lib.currentBranch(plain), { code: 'EGIT' });
});

test('isAncestor and mergeBase', () => {
  const repo = makeRepo();
  repo.write('a.txt', '1\n');
  const base = repo.commit('base');
  repo.raw('checkout', '-q', '-b', 'side');
  repo.write('b.txt', '1\n');
  const side = repo.commit('side');
  repo.raw('checkout', '-q', 'main');
  repo.write('c.txt', '1\n');
  const main = repo.commit('main');

  assert.strictEqual(lib.isAncestor(repo.top, base, side), true);
  assert.strictEqual(lib.isAncestor(repo.top, base, base), true);
  assert.strictEqual(lib.isAncestor(repo.top, side, base), false);
  assert.strictEqual(lib.isAncestor(repo.top, side, main), false);
  assert.strictEqual(lib.isAncestor(repo.top, 'main', 'side'), false);
  assert.throws(() => lib.isAncestor(repo.top, 'no-such-ref', main), { code: 'EGIT' });

  assert.strictEqual(lib.mergeBase(repo.top, side, main), base);
  assert.strictEqual(lib.mergeBase(repo.top, 'side', 'main'), base);
  assert.strictEqual(lib.mergeBase(repo.top, base, side), base);
  repo.raw('checkout', '-q', '--orphan', 'island');
  const island = repo.commit('island');
  assert.strictEqual(lib.mergeBase(repo.top, island, main), null);
  assert.throws(() => lib.mergeBase(repo.top, 'no-such-ref', main), { code: 'EGIT' });
});

test('localClone: a local repository is cloned with its history; the source is not changed', () => {
  const repo = makeRepo();
  repo.write('src/a.txt', 'a\n');
  const sha = repo.commit('one');
  repo.write('dirty.txt', 'not committed\n');
  const target = path.join(tmp, 'clone with space ' + count);
  const r = lib.localClone(repo.top, target);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(lib.headSha(target), sha);
  assert.strictEqual(fs.readFileSync(path.join(target, 'src', 'a.txt'), 'utf8'), 'a\n');
  assert.strictEqual(fs.existsSync(path.join(target, 'dirty.txt')), false, 'only committed content is cloned');
  assert.strictEqual(lib.headSha(repo.top), sha);
  assert.strictEqual(fs.existsSync(path.join(repo.top, 'dirty.txt')), true);
});

test('localClone: refuses a target with content, a missing source and anything that is not a local folder', () => {
  const repo = makeRepo();
  repo.commit('one');
  const full = path.join(tmp, 'full ' + count);
  fs.mkdirSync(full);
  fs.writeFileSync(path.join(full, 'keep.txt'), 'x\n');
  assert.throws(() => lib.localClone(repo.top, full), { code: 'ECLONE' });
  assert.deepStrictEqual(fs.readdirSync(full), ['keep.txt']);
  for (const from of ['https://example.invalid/repo.git', 'ssh://example.invalid/repo.git', 'git@example.invalid:repo.git', 'ext::sh -c true', path.join(tmp, 'not-there'), '', null]) {
    const to = path.join(tmp, 'never ' + (count += 1));
    assert.throws(() => lib.localClone(from, to), { code: 'ECLONE' }, String(from));
    assert.strictEqual(fs.existsSync(to), false, String(from));
  }
  const notRepo = path.join(tmp, 'plain ' + count);
  fs.mkdirSync(notRepo);
  const failed = lib.localClone(notRepo, path.join(tmp, 'never ' + (count += 1)));
  assert.notStrictEqual(failed.code, 0);
});

test('localClone: git gets the rule "file protocol only"', () => {
  const repo = makeRepo();
  repo.write('.gitmodules', '[submodule "lib"]\n\tpath = lib\n\turl = https://example.invalid/lib.git\n');
  repo.commit('modules');
  const target = path.join(tmp, 'clone modules ' + count);
  const r = lib.localClone(repo.top, target);
  assert.strictEqual(r.code, 0, r.stderr);
  assert.strictEqual(fs.existsSync(path.join(target, 'lib', '.git')), false, 'no submodule is fetched');
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'git.js'), 'utf8');
  assert.ok(source.includes("'protocol.allow=never'") && source.includes("'protocol.file.allow=always'"));
});
