'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');

test('makeRepo creates a repository on the default branch with a first commit', () => {
  const repo = makeRepo({ files: { 'a.txt': 'one\n', 'src/b.txt': 'two\n' } });
  try {
    assert.ok(fs.statSync(path.join(repo.top, '.git')).isDirectory());
    assert.ok(repo.top.startsWith(fs.realpathSync(os.tmpdir())));
    assert.strictEqual(repo.git(['rev-parse', '--abbrev-ref', 'HEAD']), 'main');
    assert.strictEqual(repo.git(['rev-list', '--count', 'HEAD']), '1');
    assert.strictEqual(repo.git(['status', '--porcelain']), '');
    assert.strictEqual(repo.read('src/b.txt'), 'two\n');
  } finally {
    repo.cleanup();
  }
});

test('options: branch name, commit false, no files', () => {
  const repo = makeRepo({ files: { 'a.txt': 'x' }, commit: false, branch: 'trunk' });
  const empty = makeRepo();
  try {
    assert.strictEqual(repo.git(['symbolic-ref', '--short', 'HEAD']), 'trunk');
    assert.throws(() => repo.git(['rev-parse', '--verify', 'HEAD']));
    assert.match(repo.git(['status', '--porcelain']), /a\.txt/);
    assert.throws(() => empty.git(['rev-parse', '--verify', 'HEAD']));
  } finally {
    repo.cleanup();
    empty.cleanup();
  }
});

test('write, read and commit work together', () => {
  const repo = makeRepo({ files: { 'a.txt': 'one\n' } });
  try {
    repo.write('deep/dir/c.txt', 'three\r\n');
    assert.strictEqual(repo.read('deep/dir/c.txt'), 'three\r\n');
    const sha = repo.commit('second');
    assert.match(sha, /^[0-9a-f]{40,64}$/);
    assert.strictEqual(repo.git(['rev-parse', 'HEAD']), sha);
    assert.strictEqual(repo.git(['log', '-1', '--format=%s|%an|%ae']), 'second|Forge Test|forge-test@example.invalid');
    assert.strictEqual(repo.git(['show', 'HEAD:deep/dir/c.txt']), 'three');
    assert.strictEqual(repo.git(['cat-file', '-s', 'HEAD:deep/dir/c.txt']), '7');
  } finally {
    repo.cleanup();
  }
});

test('git() throws on a non-zero exit with stderr in the message', () => {
  const repo = makeRepo();
  try {
    assert.throws(() => repo.git(['rev-parse', '--verify', 'no-such-ref']), (err) => {
      assert.strictEqual(err.code, 'EGIT');
      assert.match(err.message, /rev-parse/);
      assert.match(err.message, /fatal/);
      return true;
    });
  } finally {
    repo.cleanup();
  }
});

test('local config is set and the global config of the user is not read', () => {
  const saved = { name: process.env.GIT_AUTHOR_NAME, dir: process.env.GIT_DIR };
  process.env.GIT_AUTHOR_NAME = 'Leaked Name';
  process.env.GIT_DIR = path.join(os.tmpdir(), 'forge-no-such-git-dir');
  const repo = makeRepo({ files: { 'a.txt': '1' } });
  try {
    const root = path.dirname(repo.top);
    assert.strictEqual(repo.git(['config', 'user.name']), 'Forge Test');
    assert.strictEqual(repo.git(['config', 'user.email']), 'forge-test@example.invalid');
    assert.strictEqual(repo.git(['config', 'commit.gpgsign']), 'false');
    assert.strictEqual(repo.git(['config', 'core.autocrlf']), 'false');
    const hooks = repo.git(['config', 'core.hooksPath']);
    assert.ok(path.resolve(hooks).startsWith(root));
    assert.deepStrictEqual(fs.readdirSync(hooks), []);

    const scopes = repo.git(['config', '--list', '--show-scope']).split(/\r?\n/).map((l) => l.split(/\s/)[0]);
    assert.ok(scopes.length > 0);
    assert.deepStrictEqual([...new Set(scopes)], ['local']);

    repo.git(['config', '--global', 'forge.probe', 'yes']);
    const found = [];
    const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).forEach((e) => {
      const p = path.join(dir, e.name);
      if (p === repo.top) return;
      if (e.isDirectory()) walk(p); else if (fs.readFileSync(p, 'utf8').includes('probe')) found.push(p);
    });
    walk(root);
    assert.strictEqual(found.length, 1, 'the global config file lives inside the temp folder');

    assert.strictEqual(repo.git(['log', '-1', '--format=%an']), 'Forge Test');
  } finally {
    repo.cleanup();
    for (const [k, v] of [['GIT_AUTHOR_NAME', saved.name], ['GIT_DIR', saved.dir]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('cleanup removes the temp folder and linked worktrees', () => {
  const repo = makeRepo({ files: { 'a.txt': '1' } });
  const root = path.dirname(repo.top);
  const inside = path.join(root, 'wt inside');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wt-'));
  const outsideWt = path.join(outside, 'wt');
  try {
    repo.git(['worktree', 'add', '-q', '-b', 'one', inside]);
    repo.git(['worktree', 'add', '-q', '-b', 'two', outsideWt]);
    assert.ok(fs.existsSync(path.join(outsideWt, 'a.txt')));
    repo.cleanup();
    assert.strictEqual(fs.existsSync(root), false);
    assert.strictEqual(fs.existsSync(outsideWt), false);
    repo.cleanup();
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});
