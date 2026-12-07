'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { isolateGit } = require('./helpers/store');
const git = require('../scripts/lib/git');
const diff = require('../scripts/lib/diff');

isolateGit();

const U0 = ['diff', '-U0', '--no-color', '--no-ext-diff'];

function withRepo(files, fn) {
  const repo = makeRepo({ files });
  try {
    return fn(repo);
  } finally {
    repo.cleanup();
  }
}

function patch(repo, range) {
  return git.git(repo.top, [...U0, ...range]).stdout;
}

test('diff: parseAdded gives file, line and text of every added line', () => {
  withRepo({ 'src/a.txt': 'one\ntwo\nthree\n', 'src/gone.txt': 'x\n' }, (repo) => {
    const from = repo.git('rev-parse HEAD');
    repo.write('src/a.txt', 'one\nTWO\nthree\nfour\n');
    repo.write('src/new file.txt', 'first\nsecond\n');
    fs.rmSync(path.join(repo.top, 'src', 'gone.txt'));
    repo.commit('change');
    const added = diff.parseAdded(patch(repo, diff.rangeArgs(from, 'HEAD')));
    assert.deepStrictEqual(added, [
      { file: 'src/a.txt', line: 2, text: 'TWO' },
      { file: 'src/a.txt', line: 4, text: 'four' },
      { file: 'src/new file.txt', line: 1, text: 'first' },
      { file: 'src/new file.txt', line: 2, text: 'second' },
    ]);
  });
});

test('diff: parseAdded keeps text that looks like a diff header and drops CR', () => {
  const text = [
    'diff --git a/x.md b/x.md', '--- a/x.md', '+++ b/x.md', '@@ -3,2 +3,3 @@',
    '-++ old', '+++ b/fake.txt', '+-- not a header', '+crlf\r', '\\ No newline at end of file',
  ].join('\n');
  assert.deepStrictEqual(diff.parseAdded(text), [
    { file: 'x.md', line: 3, text: '++ b/fake.txt' },
    { file: 'x.md', line: 4, text: '-- not a header' },
    { file: 'x.md', line: 5, text: 'crlf' },
  ]);
  assert.deepStrictEqual(diff.parseAdded(text.replace(/\n/g, '\r\n')).map((a) => a.line), [3, 4, 5]);
  assert.deepStrictEqual(diff.parseAdded(''), []);
});

test('diff: parseAdded counts context lines of a diff with context', () => {
  const text = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,3 +1,4 @@', ' one', '+new', ' two', '-three', '+THREE'].join('\n');
  assert.deepStrictEqual(diff.parseAdded(text), [{ file: 'x', line: 2, text: 'new' }, { file: 'x', line: 4, text: 'THREE' }]);
});

test('diff: parseAdded reads a path that git wrote in quotes', () => {
  const text = ['diff --git "a/caf\\303\\251 \\"x\\".txt" "b/caf\\303\\251 \\"x\\".txt"', '--- "a/caf\\303\\251 \\"x\\".txt"', '+++ "b/caf\\303\\251 \\"x\\".txt"', '@@ -1 +1 @@', '-a', '+b'].join('\n');
  assert.deepStrictEqual(diff.parseAdded(text), [{ file: 'caf\u00e9 "x".txt', line: 1, text: 'b' }]);
  assert.deepStrictEqual(diff.parseRemoved(text), [{ file: 'caf\u00e9 "x".txt', text: 'a' }]);
});

test('diff: parseRemoved gives the removed lines, also of a deleted file', () => {
  withRepo({ 'src/a.txt': 'one\ntwo\nthree\n', 'src/gone.txt': '-- sql comment\nx\n' }, (repo) => {
    const from = repo.git('rev-parse HEAD');
    repo.write('src/a.txt', 'one\nthree\n');
    fs.rmSync(path.join(repo.top, 'src', 'gone.txt'));
    repo.commit('change');
    assert.deepStrictEqual(diff.parseRemoved(patch(repo, diff.rangeArgs(from, 'HEAD'))), [
      { file: 'src/a.txt', text: 'two' },
      { file: 'src/gone.txt', text: '-- sql comment' },
      { file: 'src/gone.txt', text: 'x' },
    ]);
  });
});

test('diff: nameStatus reads added, modified, deleted and renamed files', () => {
  const body = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\n';
  withRepo({ 'a.txt': 'a\n', 'old name.txt': body, 'del.txt': 'd\n' }, (repo) => {
    const from = repo.git('rev-parse HEAD');
    repo.write('a.txt', 'b\n');
    repo.write('new.txt', 'n\n');
    fs.renameSync(path.join(repo.top, 'old name.txt'), path.join(repo.top, 'new name.txt'));
    fs.rmSync(path.join(repo.top, 'del.txt'));
    repo.commit('change');
    const rows = diff.nameStatus(repo.top, diff.rangeArgs(from, 'HEAD')).sort((x, y) => x.path.localeCompare(y.path));
    assert.deepStrictEqual(rows, [
      { status: 'M', path: 'a.txt' },
      { status: 'D', path: 'del.txt' },
      { status: 'R', path: 'new name.txt', from: 'old name.txt' },
      { status: 'A', path: 'new.txt' },
    ]);
  });
});

test('diff: numstat counts lines, marks a binary file and can ignore whitespace', () => {
  withRepo({ 'a.txt': 'one\ntwo\n', 'ws.txt': 'if (x) {\n}\n' }, (repo) => {
    const from = repo.git('rev-parse HEAD');
    repo.write('a.txt', 'one\n2\nthree\n');
    repo.write('ws.txt', 'if (x)   {\n}\n');
    repo.write('img.bin', Buffer.from([0, 1, 2, 0, 255, 0, 7]));
    repo.commit('change');
    const range = diff.rangeArgs(from, 'HEAD');
    const plain = diff.numstat(repo.top, range, false);
    assert.deepStrictEqual(plain.get('a.txt'), { added: 2, deleted: 1 });
    assert.deepStrictEqual(plain.get('ws.txt'), { added: 1, deleted: 1 });
    assert.deepStrictEqual(plain.get('img.bin'), { added: null, deleted: null });
    const noWs = diff.numstat(repo.top, range, true);
    assert.ok(!noWs.has('ws.txt') || noWs.get('ws.txt').added === 0);
    assert.deepStrictEqual(noWs.get('a.txt'), { added: 2, deleted: 1 });
  });
});

test('diff: numstat names a renamed file by its new path', () => {
  const body = 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\n';
  withRepo({ 'old.txt': body }, (repo) => {
    const from = repo.git('rev-parse HEAD');
    fs.renameSync(path.join(repo.top, 'old.txt'), path.join(repo.top, 'new.txt'));
    repo.write('new.txt', body + 'line 7\n');
    repo.commit('rename');
    const map = diff.numstat(repo.top, diff.rangeArgs(from, 'HEAD'), false);
    assert.deepStrictEqual([...map.keys()], ['new.txt']);
    assert.deepStrictEqual(map.get('new.txt'), { added: 1, deleted: 0 });
  });
});

test('diff: untracked lists new files that are not ignored', () => {
  withRepo({ '.gitignore': 'bin/\n', 'a.txt': 'a\n' }, (repo) => {
    repo.write('bin/out.dll', 'x');
    repo.write('src/new one.cs', 'class A {}\n');
    repo.write(' lead.txt', 'x');
    assert.deepStrictEqual(diff.untracked(repo.top).sort(), [' lead.txt', 'src/new one.cs']);
  });
});

test('diff: rangeArgs builds the three forms and leaves the docs folder out', () => {
  withRepo({ 'src/a.txt': 'a\n', 'docs/feat/spec.md': 's\n' }, (repo) => {
    const from = repo.git('rev-parse HEAD');
    repo.write('src/a.txt', 'b\n');
    repo.write('docs/feat/spec.md', 't\n');
    const tree = diff.rangeArgs(from, null, 'docs/feat');
    assert.strictEqual(tree[0], from);
    assert.deepStrictEqual(diff.nameStatus(repo.top, tree), [{ status: 'M', path: 'src/a.txt' }]);
    assert.strictEqual(diff.nameStatus(repo.top, diff.rangeArgs(from, null)).length, 2);

    const staged = diff.rangeArgs(from, '--cached', 'docs/feat');
    assert.deepStrictEqual(diff.nameStatus(repo.top, staged), []);
    repo.git(['add', 'src/a.txt']);
    assert.deepStrictEqual(diff.nameStatus(repo.top, staged), [{ status: 'M', path: 'src/a.txt' }]);

    const to = repo.commit('both');
    assert.deepStrictEqual(diff.nameStatus(repo.top, diff.rangeArgs(from, to, 'docs/feat')), [{ status: 'M', path: 'src/a.txt' }]);
    assert.deepStrictEqual(diff.nameStatus(repo.top, diff.rangeArgs(from, to, 'docs\\feat')), [{ status: 'M', path: 'src/a.txt' }]);
  });
});

test('diff: rangeArgs refuses a missing start and a value that git would read as an option', () => {
  assert.throws(() => diff.rangeArgs('', 'HEAD'), { code: 'EDIFFRANGE' });
  assert.throws(() => diff.rangeArgs('--output=x', 'HEAD'), { code: 'EDIFFRANGE' });
  assert.throws(() => diff.rangeArgs('HEAD', '--no-index'), { code: 'EDIFFRANGE' });
});

test('diff: git errors come as EGIT', () => {
  withRepo({ 'a.txt': 'a\n' }, (repo) => {
    assert.throws(() => diff.nameStatus(repo.top, diff.rangeArgs('0000000000000000000000000000000000000001', 'HEAD')), { code: 'EGIT' });
    assert.throws(() => diff.numstat(repo.top, ['nope..nope2'], false), { code: 'EGIT' });
  });
});

test('diff: globToRe supports *, **, ? and {a,b}, without case', () => {
  const yes = [
    ['*.cs', 'A.cs'], ['**/*.cs', 'A.cs'], ['**/*.cs', 'src/x/A.CS'], ['src/**', 'src/a/b.txt'], ['**/tests/**', 'tests/a.js'],
    ['**/tests/**', 'x/tests/y/a.js'], ['a?.txt', 'ab.txt'], ['**/*.{csproj,props,targets}', 'src/App.props'],
    ['compose*.y*ml', 'compose.override.yaml'], ['**/attack/**/guard.*', 'tests/attack/sub/guard.ts'], ['a,b.txt', 'a,b.txt'],
    ['dev', 'dev'], ['.github/workflows/**', '.github/workflows/ci.yml'], ['a+b(1).txt', 'a+b(1).txt'], ['[x].txt', '[x].txt'],
  ];
  const no = [
    ['*.cs', 'src/A.cs'], ['a?.txt', 'a/.txt'], ['a?.txt', 'a.txt'], ['**/*.{csproj,props}', 'src/App.targets'], ['a,b.txt', 'a'],
    ['dev', 'dev.cmd'], ['dev', 'src/dev'], ['*.cs', 'A.csx'], ['a.b', 'axb'], ['**/tests/**', 'mytests/a.js'], ['[x].txt', 'x.txt'],
  ];
  for (const [glob, file] of yes) assert.ok(diff.globToRe(glob).test(file), `${glob} must match ${file}`);
  for (const [glob, file] of no) assert.ok(!diff.globToRe(glob).test(file), `${glob} must not match ${file}`);
});

test('diff: anyGlob matches one of the globs and reads backslash paths', () => {
  const isTest = diff.anyGlob(['**/tests/**', '**/*.test.*']);
  assert.strictEqual(isTest('src/a.test.js'), true);
  assert.strictEqual(isTest('x\\tests\\a.cs'), true);
  assert.strictEqual(isTest('src/a.js'), false);
  assert.strictEqual(diff.anyGlob([])('a'), false);
});

test('diff: a glob is fast on a long path', () => {
  const re = diff.globToRe('**/a/**/b/**/*.{x,y}');
  const long = 'a/'.repeat(2000) + 'c.z';
  const started = Date.now();
  assert.strictEqual(re.test(long), false);
  assert.ok(Date.now() - started < 1000);
});
