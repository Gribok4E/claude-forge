'use strict';
const test = require('node:test');
const assert = require('node:assert');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findRepo, controlRoot } = require('../scripts/lib/gitdir');
const { makeRepo } = require('./helpers/repo');

let repo;
let scratch;

test.before(() => {
  repo = makeRepo({ files: { 'README.md': 'hi\n', 'src/deep/a.txt': 'a\n' } });
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge gitdir-')));
});
test.after(() => {
  repo.cleanup();
  fs.rmSync(scratch, { recursive: true, force: true });
});

function fakeGitDir(dir, head) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'HEAD'), head);
  return dir;
}

test('plain repo', () => {
  const gitDir = path.join(repo.top, '.git');
  assert.deepStrictEqual(findRepo(repo.top), {
    top: repo.top,
    gitDir,
    commonDir: gitDir,
    linked: false,
    head: { branch: 'main', sha: null, detached: false },
  });
});

test('nested folder and file', () => {
  const expected = findRepo(repo.top);
  assert.deepStrictEqual(findRepo(path.join(repo.top, 'src', 'deep')), expected);
  assert.deepStrictEqual(findRepo(path.join(repo.top, 'src', 'deep', 'a.txt')), expected);
  assert.deepStrictEqual(findRepo(path.join(repo.top, 'src', 'deep') + path.sep), expected);
});

test('path that does not exist yet', () => {
  const expected = findRepo(repo.top);
  assert.deepStrictEqual(findRepo(path.join(repo.top, 'new', 'dir', 'file.txt')), expected);
  assert.deepStrictEqual(findRepo(path.join(repo.top, 'src', 'deep', 'a.txt', 'below-a-file')), expected);
});

test('relative start path resolves against the current folder', () => {
  const rel = path.relative(process.cwd(), path.join(repo.top, 'src'));
  assert.deepStrictEqual(findRepo(rel), findRepo(repo.top));
});

test('linked worktree shares the common dir and the control root', () => {
  const wt = path.join(path.dirname(repo.top), 'wt one');
  repo.git(['worktree', 'add', '-q', '-b', 'feature/x', wt]);
  const main = findRepo(repo.top);
  const linked = findRepo(path.join(wt, 'src', 'new.txt'));
  assert.strictEqual(linked.top, wt);
  assert.strictEqual(linked.linked, true);
  assert.strictEqual(linked.commonDir, path.join(repo.top, '.git'));
  assert.strictEqual(path.dirname(linked.gitDir), path.join(repo.top, '.git', 'worktrees'));
  assert.deepStrictEqual(linked.head, { branch: 'feature/x', sha: null, detached: false });
  assert.strictEqual(main.linked, false);
  assert.strictEqual(controlRoot(linked), controlRoot(main));
  assert.strictEqual(controlRoot(main), path.join(repo.top, '.git', 'forge'));
});

test('detached HEAD', () => {
  const other = makeRepo({ files: { 'a.txt': '1' } });
  try {
    const sha = other.git(['rev-parse', 'HEAD']);
    other.git(['checkout', '-q', '--detach']);
    assert.deepStrictEqual(findRepo(other.top).head, { branch: null, sha, detached: true });
  } finally {
    other.cleanup();
  }
});

test('repository without commits', () => {
  const other = makeRepo({ branch: 'trunk' });
  try {
    assert.deepStrictEqual(findRepo(other.top).head, { branch: 'trunk', sha: null, detached: false });
  } finally {
    other.cleanup();
  }
});

test('folder outside any repo', (t) => {
  const outside = path.join(scratch, 'outside', 'sub');
  fs.mkdirSync(outside, { recursive: true });
  let dir = scratch;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return t.skip('the temp folder is inside a repository');
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  assert.strictEqual(findRepo(outside), null);
  assert.strictEqual(findRepo(path.join(outside, 'missing', 'file.txt')), null);
});

test('.git file with a relative gitdir (CRLF line end)', () => {
  const base = path.join(scratch, 'relative');
  const real = fakeGitDir(path.join(base, 'store', 'real.git'), 'ref: refs/heads/topic\r\n');
  const work = path.join(base, 'work');
  fs.mkdirSync(path.join(work, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(work, '.git'), 'gitdir: ../store/real.git\r\n');
  assert.deepStrictEqual(findRepo(path.join(work, 'sub')), {
    top: work,
    gitDir: real,
    commonDir: real,
    linked: false,
    head: { branch: 'topic', sha: null, detached: false },
  });
});

test('commondir file with a relative path makes a linked worktree', () => {
  const base = path.join(scratch, 'common');
  const common = fakeGitDir(path.join(base, 'main', '.git'), 'ref: refs/heads/main\n');
  const sha = 'a'.repeat(40);
  const wtGit = fakeGitDir(path.join(common, 'worktrees', 'w'), sha + '\n');
  fs.writeFileSync(path.join(wtGit, 'commondir'), '../..\n');
  const work = path.join(base, 'w');
  fs.mkdirSync(work, { recursive: true });
  fs.writeFileSync(path.join(work, '.git'), 'gitdir: ' + wtGit + '\n');
  const found = findRepo(work);
  assert.strictEqual(found.commonDir, common);
  assert.strictEqual(found.gitDir, wtGit);
  assert.strictEqual(found.linked, true);
  assert.deepStrictEqual(found.head, { branch: null, sha, detached: true });
});

test('a path with spaces', () => {
  const top = path.join(scratch, 'my project (v2)', 'the repo');
  const gitDir = fakeGitDir(path.join(top, '.git'), 'ref: refs/heads/main\n');
  const found = findRepo(path.join(top, 'some folder', 'new file.txt'));
  assert.strictEqual(found.top, top);
  assert.strictEqual(found.gitDir, gitDir);
  assert.strictEqual(controlRoot(found), path.join(gitDir, 'forge'));
});

test('symlinks of the existing ancestor are resolved', (t) => {
  const link = path.join(scratch, 'link');
  try {
    fs.symlinkSync(path.join(repo.top, 'src'), link, 'dir');
  } catch (err) {
    return t.skip('no symlink permission: ' + err.code);
  }
  assert.strictEqual(findRepo(path.join(link, 'deep', 'x.txt')).top, repo.top);
});

test('a broken .git entry gives null or is skipped, and never throws', () => {
  const base = path.join(scratch, 'broken');
  const outer = path.join(base, 'outer');
  fakeGitDir(path.join(outer, '.git'), 'ref: refs/heads/main\n');
  const emptyGit = path.join(outer, 'inner');
  fs.mkdirSync(path.join(emptyGit, '.git'), { recursive: true });
  assert.strictEqual(findRepo(emptyGit).top, outer, 'a .git folder without HEAD is not a repository');

  const dangling = path.join(outer, 'dangling');
  fs.mkdirSync(dangling);
  fs.writeFileSync(path.join(dangling, '.git'), 'gitdir: ../no-such-dir\n');
  assert.strictEqual(findRepo(dangling), null);

  const garbage = path.join(outer, 'garbage');
  fs.mkdirSync(garbage);
  fs.writeFileSync(path.join(garbage, '.git'), 'not a pointer\n');
  assert.strictEqual(findRepo(garbage), null);

  const oddHead = path.join(base, 'odd');
  fakeGitDir(path.join(oddHead, '.git'), 'ref: refs/remotes/origin/main\n');
  assert.deepStrictEqual(findRepo(oddHead).head, { branch: null, sha: null, detached: false });
});

test('bad input gives null', () => {
  assert.strictEqual(findRepo(undefined), null);
  assert.strictEqual(findRepo(null), null);
  assert.strictEqual(findRepo(''), null);
  assert.strictEqual(findRepo(42), null);
  assert.strictEqual(findRepo('bad\u0000path'), null);
});

test('findRepo starts no child process', () => {
  const wt = path.join(path.dirname(repo.top), 'wt two');
  repo.git(['worktree', 'add', '-q', '-b', 'feature/y', wt]);
  const emptyBin = path.join(scratch, 'empty-bin');
  fs.mkdirSync(emptyBin);
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const saved = { PATH: process.env.PATH, Path: process.env.Path };
  const original = {};
  let calls = 0;
  for (const name of names) {
    original[name] = childProcess[name];
    childProcess[name] = () => { calls += 1; throw new Error('child process started: ' + name); };
  }
  delete process.env.Path;
  process.env.PATH = emptyBin;
  try {
    assert.strictEqual(findRepo(path.join(repo.top, 'src', 'x.txt')).top, repo.top);
    const linked = findRepo(wt);
    assert.strictEqual(linked.commonDir, path.join(repo.top, '.git'));
    assert.strictEqual(linked.head.branch, 'feature/y');
    assert.strictEqual(calls, 0);
  } finally {
    for (const name of names) childProcess[name] = original[name];
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
  const source = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'gitdir.js'), 'utf8');
  assert.doesNotMatch(source, /child_process/);
});
