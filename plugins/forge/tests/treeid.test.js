'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge treeid test '));
const home = path.join(tmp, 'home');
const hooks = path.join(tmp, 'no-hooks');
const scratch = path.join(tmp, 'scratch');
for (const dir of [home, hooks, scratch]) fs.mkdirSync(dir);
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
  TMPDIR: scratch,
  TMP: scratch,
  TEMP: scratch,
});

const { codeTreeId } = require('../scripts/lib/treeid');

test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const DOCS = 'docs/my-feature';
const TREE_ID = /^[0-9a-f]{40,64}$/;
let count = 0;

function makeRepo(options = {}) {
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
  const file = (rel) => path.join(top, ...rel.split('/'));
  const write = (rel, content) => {
    fs.mkdirSync(path.dirname(file(rel)), { recursive: true });
    fs.writeFileSync(file(rel), content);
  };
  const commit = (message, ...extra) => {
    raw('add', '-A');
    raw('commit', '-q', '-m', message, ...extra);
  };
  const repo = { top, raw, write, commit, file };
  if (!options.empty) {
    write('src/A.cs', 'class A {}\n');
    write('.gitignore', 'bin/\n');
    write(`${DOCS}/spec.md`, '# spec\n');
    commit('base');
  }
  return repo;
}

function indexHash(repo) {
  const file = path.resolve(repo.top, repo.raw('rev-parse', '--git-path', 'index').trim());
  return fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'no index';
}

function id(repo, exclude = [DOCS]) {
  return codeTreeId(repo.top, { exclude });
}

test('returns a git tree id that matches the content', () => {
  const repo = makeRepo();
  assert.match(id(repo), TREE_ID);
  assert.strictEqual(id(repo, []), repo.raw('rev-parse', 'HEAD^{tree}').trim());
  assert.strictEqual(codeTreeId(repo.top), id(repo, []));
  assert.notStrictEqual(id(repo), id(repo, []));
  const names = repo.raw('ls-tree', '-r', '--name-only', id(repo)).trim().split('\n');
  assert.deepStrictEqual(names, ['.gitignore', 'src/A.cs']);
});

test('same id before and after a commit that changes only an excluded path', () => {
  const repo = makeRepo();
  const before = id(repo);
  repo.write(`${DOCS}/verify.md`, 'evidence row\n');
  repo.write(`${DOCS}/spec.md`, '# spec v2\n');
  repo.commit('docs only');
  assert.strictEqual(id(repo), before);
});

test('same id with a dirty file inside an excluded path', () => {
  const repo = makeRepo();
  const before = id(repo);
  repo.write(`${DOCS}/spec.md`, '# spec\nmore notes\n');
  repo.write(`${DOCS}/ui/new.md`, 'untracked\n');
  assert.strictEqual(id(repo), before);
  repo.raw('add', '-A');
  assert.strictEqual(id(repo), before);
});

test('same id after commit --amend with no content change', () => {
  const repo = makeRepo();
  repo.write('src/B.cs', 'class B {}\n');
  repo.commit('code');
  const before = id(repo);
  const head = repo.raw('rev-parse', 'HEAD').trim();
  repo.raw('commit', '-q', '--amend', '-m', 'code (amended)');
  assert.notStrictEqual(repo.raw('rev-parse', 'HEAD').trim(), head);
  assert.strictEqual(id(repo), before);
});

test('a new id when a tracked code file changes, staged or not', () => {
  const repo = makeRepo();
  const before = id(repo);
  repo.write('src/A.cs', 'class A { int x; }\n');
  const dirty = id(repo);
  assert.notStrictEqual(dirty, before);
  repo.raw('add', '-A');
  assert.strictEqual(id(repo), dirty);
  repo.commit('change');
  assert.strictEqual(id(repo), dirty);
  repo.write('src/A.cs', 'class A {}\n');
  assert.strictEqual(id(repo), before);
});

test('a new id when an untracked code file appears', () => {
  const repo = makeRepo();
  const before = id(repo);
  repo.write('src/new folder/Stray.cs', '// stray\n');
  assert.notStrictEqual(id(repo), before);
  fs.rmSync(repo.file('src/new folder'), { recursive: true });
  assert.strictEqual(id(repo), before);
});

test('a new id when a file is deleted', () => {
  const repo = makeRepo();
  repo.write('src/B.cs', 'class B {}\n');
  repo.commit('code');
  const before = id(repo);
  fs.rmSync(repo.file('src/B.cs'));
  assert.notStrictEqual(id(repo), before);
});

test('the real index, the staged diff and the status stay the same', () => {
  const repo = makeRepo();
  repo.write('src/A.cs', 'class A { int staged; }\n');
  repo.raw('add', 'src/A.cs');
  repo.write('src/A.cs', 'class A { int staged; int unstaged; }\n');
  repo.write('src/Untracked.cs', 'x\n');
  repo.write(`${DOCS}/spec.md`, '# spec dirty\n');
  fs.rmSync(repo.file('.gitignore'));

  const status = repo.raw('status', '--porcelain');
  const staged = repo.raw('diff', '--cached');
  const hash = indexHash(repo);
  const content = fs.readFileSync(repo.file('src/A.cs'), 'utf8');

  assert.match(id(repo), TREE_ID);

  assert.strictEqual(indexHash(repo), hash);
  assert.strictEqual(repo.raw('diff', '--cached'), staged);
  assert.strictEqual(repo.raw('status', '--porcelain'), status);
  assert.strictEqual(fs.readFileSync(repo.file('src/A.cs'), 'utf8'), content);
  assert.match(status, /^MM src\/A\.cs$/m);
  assert.match(status, /^\?\? src\/Untracked\.cs$/m);
});

test('leaves no temp file behind', () => {
  const repo = makeRepo();
  const gitFiles = () => fs.readdirSync(path.join(repo.top, '.git')).sort();
  const before = gitFiles();
  id(repo);
  assert.throws(() => id(repo, ['../outside']), { code: 'EEXCLUDE' });
  assert.deepStrictEqual(gitFiles(), before);
  assert.deepStrictEqual(fs.readdirSync(scratch), []);
});

test('works in a repo without commits', () => {
  const repo = makeRepo({ empty: true });
  const empty = id(repo);
  assert.strictEqual(empty, repo.raw('hash-object', '-t', 'tree', '/dev/null').trim());
  repo.write(`${DOCS}/spec.md`, '# spec\n');
  assert.strictEqual(id(repo), empty);
  repo.write('src/A.cs', 'class A {}\n');
  const withCode = id(repo);
  assert.notStrictEqual(withCode, empty);
  assert.strictEqual(repo.raw('status', '--porcelain'), '?? docs/\n?? src/\n');
  assert.strictEqual(indexHash(repo), 'no index');
  repo.commit('first');
  assert.strictEqual(id(repo), withCode);
});

test('works in a linked worktree', () => {
  const repo = makeRepo();
  const linkedTop = path.join(tmp, `linked tree ${count}`);
  repo.raw('worktree', 'add', '-q', '-b', 'forge/task', linkedTop, 'HEAD');
  const linked = { top: linkedTop, raw: (...args) => execFileSync('git', ['-C', linkedTop, ...args], { encoding: 'utf8' }) };
  const mainId = id(repo);
  assert.strictEqual(id(linked), mainId);

  fs.writeFileSync(path.join(linkedTop, 'src', 'B.cs'), 'class B {}\n');
  const hash = indexHash(linked);
  const status = linked.raw('status', '--porcelain');
  assert.notStrictEqual(id(linked), mainId);
  assert.strictEqual(indexHash(linked), hash);
  assert.strictEqual(linked.raw('status', '--porcelain'), status);
  assert.strictEqual(id(repo), mainId);
});

test('works when the excluded path does not exist', () => {
  const repo = makeRepo();
  assert.strictEqual(id(repo, ['docs/not-there', 'nope.txt']), id(repo, []));
  assert.strictEqual(id(repo, [DOCS, 'docs/not-there']), id(repo));
});

test('a file that the checkout leaves out (skip-worktree) stays in the id', () => {
  const repo = makeRepo();
  const before = id(repo);
  repo.raw('update-index', '--skip-worktree', 'src/A.cs');
  fs.rmSync(repo.file('src/A.cs'));
  assert.strictEqual(repo.raw('status', '--porcelain'), '');
  assert.strictEqual(id(repo), before);
});

test('an edit of the same size in the second of the last git add changes the id, also a second later', () => {
  const repo = makeRepo();
  const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  wait(1000 - (Date.now() % 1000));
  repo.write('cfg.json', '{"a":1}\n');
  repo.raw('add', '-A');
  const added = repo.raw('write-tree').trim();
  repo.write('cfg.json', '{"a":2}\n');
  wait(1100);
  assert.notStrictEqual(id(repo, []), added, 'the edit must change the id');
  repo.write('cfg.json', '{"a":1}\n');
  assert.strictEqual(id(repo, []), added, 'the same files as in the index: the comparison is fair');
});

test('an edit under assume-unchanged or skip-worktree changes the id; the real index keeps its bits', () => {
  const repo = makeRepo();
  repo.write('cfg.json', '{"a":1}\n');
  repo.commit('cfg');
  const before = id(repo);
  repo.raw('update-index', '--assume-unchanged', 'cfg.json');
  repo.write('cfg.json', '{"a":2}\n');
  const assumed = id(repo);
  assert.notStrictEqual(assumed, before);
  repo.raw('update-index', '--skip-worktree', 'src/A.cs');
  repo.write('src/A.cs', 'class A { int y; }\n');
  const skipped = id(repo);
  assert.notStrictEqual(skipped, assumed);
  const tags = repo.raw('ls-files', '-v', 'cfg.json', 'src/A.cs').trim().split('\n').map((line) => line[0]);
  assert.deepStrictEqual(tags, ['h', 'S']);
  repo.write('cfg.json', '{"a":1}\n');
  repo.write('src/A.cs', 'class A {}\n');
  assert.strictEqual(id(repo), before);
});

test('an ignored file does not change the id (known limit)', () => {
  const repo = makeRepo();
  const before = id(repo);
  repo.write('bin/out.dll', 'binary\n');
  assert.strictEqual(id(repo), before);
});

test('a path with a space, a single file and odd characters in the exclude list', () => {
  const repo = makeRepo();
  const before = id(repo, []);
  repo.write('docs/my feature/spec one.md', '# spec\n');
  repo.write('notes [draft].md', 'x\n');
  const star = process.platform === 'win32' ? 'src/star.cs' : 'src/*.cs';
  repo.write(star, 'not a glob\n');
  const exclude = ['docs/my feature', 'notes [draft].md', star];
  assert.strictEqual(id(repo, exclude), before);
  assert.notStrictEqual(id(repo, ['docs/my feature']), before);
  repo.commit('all');
  assert.strictEqual(id(repo, exclude), before);
  assert.strictEqual(id(repo, ['docs\\my feature\\', './notes [draft].md', star]), before);
});

test('refuses exclude paths that are not inside the repo', () => {
  const repo = makeRepo();
  for (const bad of ['', '.', '../x', 'a/../../x', path.resolve(repo.top, 'src'), 42]) {
    assert.throws(() => id(repo, [bad]), { code: 'EEXCLUDE' }, String(bad));
  }
  assert.throws(() => codeTreeId(repo.top, { exclude: 'docs' }), { code: 'EEXCLUDE' });
});

test('throws outside a repository', () => {
  const plain = path.join(tmp, 'plain folder');
  fs.mkdirSync(plain);
  assert.throws(() => codeTreeId(plain, { exclude: [DOCS] }), { code: 'EGIT' });
});

test('.claude/worktrees is always left out, with and without an exclude list', () => {
  const repo = makeRepo();
  const before = id(repo);
  const beforePlain = id(repo, []);
  repo.write('.claude/worktrees/agent-a1/src/A.cs', 'class Other {}\n');
  repo.write('.claude/worktrees/agent-a1/new.txt', 'x\n');
  assert.strictEqual(id(repo), before);
  assert.strictEqual(id(repo, []), beforePlain);
  assert.strictEqual(codeTreeId(repo.top), beforePlain, 'also without options');
  repo.write('.claude/settings.json', '{}\n');
  assert.notStrictEqual(id(repo), before, 'other files under .claude still count');
});

test('.claude/worktrees: a linked worktree inside it does not change the id or the real index', () => {
  const repo = makeRepo();
  const before = id(repo);
  const hash = indexHash(repo);
  const linkedTop = path.join(repo.top, '.claude', 'worktrees', 'agent-b2');
  repo.raw('worktree', 'add', '-q', '-b', 'worktree-agent-b2', linkedTop, 'HEAD');
  fs.writeFileSync(path.join(linkedTop, 'src', 'B.cs'), 'class B {}\n');
  assert.strictEqual(id(repo), before);
  assert.strictEqual(indexHash(repo), hash);
});
