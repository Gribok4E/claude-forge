'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { isolateGit } = require('./helpers/store');
const repocheck = require('../scripts/lib/repocheck');

isolateGit();

const repos = [];
const dirs = [];
test.after(() => {
  repos.forEach((repo) => repo.cleanup());
  dirs.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
});

function repo(options) {
  const made = makeRepo(Object.assign({ files: { 'src/app.cs': 'class App {}\n', 'README.md': '# app\n' } }, options));
  repos.push(made);
  return made;
}

function kinds(result) {
  return result.findings.map((finding) => finding.kind);
}

test('inspectRepo: no repository gives NO_REPO with the text for a new product', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-norepo-')));
  dirs.push(dir);
  const result = repocheck.inspectRepo(dir);
  assert.strictEqual(result.ok, false);
  assert.deepStrictEqual(result.refusal, {
    code: 'NO_REPO',
    message: 'Not a git repository. For a new product: ask the user, run "git init -b main", then run intake check again.',
  });
});

test('inspectRepo: a detached HEAD is refused', () => {
  const r = repo();
  r.git(['checkout', '-q', '--detach']);
  const result = repocheck.inspectRepo(r.top);
  assert.deepStrictEqual(result.refusal, { code: 'DETACHED', message: 'HEAD is detached. Switch to a branch first.' });
});

test('inspectRepo: merge, rebase, cherry-pick and bisect in progress are refused by name', () => {
  const cases = [['MERGE_HEAD', 'merge'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['BISECT_LOG', 'bisect']];
  for (const [file, name] of cases) {
    const r = repo();
    fs.mkdirSync(path.join(r.top, '.git', file));
    const result = repocheck.inspectRepo(r.top);
    assert.deepStrictEqual(result.refusal, { code: 'IN_PROGRESS', message: `A ${name} is in progress. Finish or abort it first.` });
    assert.strictEqual(result.inProgress, name);
  }
});

test('inspectRepo: an unborn branch is a new repo, its own default branch, with no base commit', () => {
  const r = repo({ files: null });
  r.write('idea.txt', 'x\n');
  const result = repocheck.inspectRepo(r.top);
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(
    [result.unborn, result.headSha, result.repoKind, result.branch, result.defaultBranch, result.onDefault, result.base],
    [true, null, 'new', 'main', 'main', true, { branch: 'main', sha: null }],
  );
  assert.deepStrictEqual(result.dirtySet, ['idea.txt']);
});

test('inspectRepo: an existing repo on its default branch', () => {
  const r = repo({ files: { 'src/app.cs': 'class App {}\n', 'CLAUDE.md': 'rules\n', '.editorconfig': 'root = true\n', 'compose.yml': 'services: {}\n' } });
  const head = r.git(['rev-parse', 'HEAD']);
  const result = repocheck.inspectRepo(path.join(r.top, 'src'));
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.top, r.top);
  assert.deepStrictEqual([result.repoKind, result.onDefault, result.linkedWorktree, result.hasRemote, result.lastFetchAt], ['existing', true, false, false, null]);
  assert.deepStrictEqual(result.base, { branch: 'main', sha: head });
  assert.deepStrictEqual(result.ruleFiles, ['CLAUDE.md', '.editorconfig']);
  assert.deepStrictEqual(result.stack, ['dotnet', 'docker']);
});

test('inspectRepo: a repo with only documents is new; the extension list can be passed', () => {
  const r = repo({ files: { 'notes.md': 'idea\n', 'data.xyz': '1\n' } });
  assert.strictEqual(repocheck.inspectRepo(r.top).repoKind, 'new');
  assert.strictEqual(repocheck.inspectRepo(r.top, { codeExtensions: ['.xyz'] }).repoKind, 'existing');
});

test('inspectRepo: the base of a feature branch is the merge base with the default branch', () => {
  const r = repo();
  const start = r.git(['rev-parse', 'HEAD']);
  r.git(['switch', '-q', '-c', 'feature/abc']);
  r.write('b.txt', 'b\n');
  r.commit('b');
  const result = repocheck.inspectRepo(r.top);
  assert.deepStrictEqual([result.onDefault, result.defaultBranch], [false, 'main']);
  assert.deepStrictEqual(result.base, { branch: 'main', sha: start });
  assert.notStrictEqual(result.headSha, start);
});

test('default branch: origin/HEAD wins, then main, master, develop, dev, then none', () => {
  const r = repo({ branch: 'work' });
  assert.strictEqual(repocheck.inspectRepo(r.top).defaultBranch, null, 'no remote and no known name');
  assert.strictEqual(repocheck.inspectRepo(r.top).base, null);
  r.git(['update-ref', 'refs/remotes/origin/dev', 'HEAD']);
  assert.strictEqual(repocheck.inspectRepo(r.top).defaultBranch, 'dev');
  r.git(['branch', 'develop']);
  assert.strictEqual(repocheck.inspectRepo(r.top).defaultBranch, 'develop');
  r.git(['update-ref', 'refs/remotes/origin/trunk', 'HEAD']);
  r.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
  const withHead = repocheck.inspectRepo(r.top);
  assert.strictEqual(withHead.defaultBranch, 'trunk');
  assert.strictEqual(withHead.base.branch, 'trunk');
  r.git(['symbolic-ref', '-d', 'refs/remotes/origin/HEAD']);
  assert.strictEqual(repocheck.inspectRepo(r.top).defaultBranch, 'develop', 'a deleted origin/HEAD falls back to the name list');
});

test('lastFetchAt is the time of FETCH_HEAD', () => {
  const r = repo();
  const file = path.join(r.top, '.git', 'FETCH_HEAD');
  fs.writeFileSync(file, '');
  const when = new Date('2026-12-01T10:00:00Z');
  fs.utimesSync(file, when, when);
  assert.strictEqual(repocheck.inspectRepo(r.top).lastFetchAt.getTime(), when.getTime());
});

test('readDirtySet: a space, a non-ASCII name and a rename; the set is equal after switch -c', () => {
  const r = repo({ files: { 'a.txt': 'a\n', 'b.txt': 'some longer text to rename\n' } });
  r.write('a.txt', 'changed\n');
  r.git(['mv', 'b.txt', 'c.txt']);
  r.write('a b.txt', 'x\n');
  r.write('ü.txt', 'x\n');
  const before = repocheck.readDirtySet(r.top);
  assert.deepStrictEqual(before.slice().sort(), ['a b.txt', 'a.txt', 'b.txt', 'c.txt', 'ü.txt'].sort());
  r.git(['switch', '-q', '-c', 'feature/x']);
  assert.deepStrictEqual(repocheck.readDirtySet(r.top), before);
  assert.deepStrictEqual(repocheck.inspectRepo(r.top).dirtySet, before);
});

test('makeSlug: ticket or date first, lower case, cut at a word, at most 40 characters', () => {
  const date = new Date('2026-12-06T10:00:00Z');
  assert.strictEqual(repocheck.makeSlug({ title: 'Invoice export', ticket: 'FIN-1234', date }), 'fin-1234-invoice-export');
  assert.strictEqual(repocheck.makeSlug({ title: 'Invoice export', date }), '20261206-invoice-export');
  assert.strictEqual(repocheck.makeSlug({ title: "O'Brien; rm -rf $(x)", date }), '20261206-o-brien-rm-rf-x');
  assert.strictEqual(repocheck.makeSlug({ title: '', ticket: 'FIN-1', date }), 'fin-1');
  const long = repocheck.makeSlug({ title: 'A very long title that goes on and on and never stops', ticket: 'FIN-1234', date });
  assert.strictEqual(long, 'fin-1234-a-very-long-title-that-goes-on');
  assert.ok(long.length <= 40 && /^[a-z0-9-]+$/.test(long));
});

test('proposeBranch: feature/ by default, feat/ when the repo uses it more; exists is reported', () => {
  const r = repo();
  assert.deepStrictEqual(repocheck.proposeBranch(r.top, 'fin-1-x'), { name: 'feature/fin-1-x', prefix: 'feature/', exists: false });
  r.git(['branch', 'feature/one']);
  r.git(['branch', 'feat/one']);
  r.git(['update-ref', 'refs/remotes/origin/feat/two', 'HEAD']);
  assert.deepStrictEqual(repocheck.proposeBranch(r.top, 'one'), { name: 'feat/one', prefix: 'feat/', exists: true });
  assert.strictEqual(repocheck.proposeBranch(r.top, 'new').exists, false);
});

test('checkDocsPath: a clean repo has no finding', () => {
  const r = repo({ files: { 'src/app.cs': 'x\n', 'docs/a.md': 'a\n', 'package.json': '{"scripts":{"test":"node --test"}}\n' } });
  assert.deepStrictEqual(repocheck.checkDocsPath(r.top, 'docs'), { ok: true, findings: [] });
});

test('checkDocsPath: sparse checkout in cone mode without docs, with docs, and without cone mode', () => {
  const r = repo({ files: { 'src/app.cs': 'x\n', 'docs/a.md': 'a\n' } });
  r.git(['sparse-checkout', 'set', '--cone', 'src']);
  assert.deepStrictEqual(kinds(repocheck.checkDocsPath(r.top, 'docs')), ['sparse']);
  r.git(['sparse-checkout', 'set', '--cone', 'src', 'docs']);
  assert.deepStrictEqual(kinds(repocheck.checkDocsPath(r.top, 'docs')), []);
  assert.deepStrictEqual(kinds(repocheck.checkDocsPath(r.top, 'docs/inner')), [], 'a parent in the cone list is enough');
  r.git(['sparse-checkout', 'set', '--no-cone', '/*', '!/docs/']);
  assert.deepStrictEqual(kinds(repocheck.checkDocsPath(r.top, 'docs')), ['sparse-unknown']);
});

test('checkDocsPath: a docs site is found by its config file, a file in the docs folder or a pages workflow', () => {
  assert.deepStrictEqual(repocheck.checkDocsPath(repo({ files: { 'mkdocs.yml': 'site_name: x\n' } }).top, 'docs').findings, [{ kind: 'docs-site', evidence: 'mkdocs.yml' }]);
  assert.deepStrictEqual(kinds(repocheck.checkDocsPath(repo({ files: { 'docusaurus.config.ts': 'x\n' } }).top, 'docs')), ['docs-site']);
  assert.deepStrictEqual(repocheck.checkDocsPath(repo({ files: { 'docs/conf.py': 'x\n' } }).top, 'docs').findings, [{ kind: 'docs-site', evidence: 'docs/conf.py' }]);
  const flow = repo({ files: { '.github/workflows/site.yml': 'uses: actions/deploy-pages@v4\nwith:\n  path: docs\n' } });
  assert.deepStrictEqual(repocheck.checkDocsPath(flow.top, 'docs').findings, [{ kind: 'docs-site', evidence: '.github/workflows/site.yml' }]);
  assert.deepStrictEqual(kinds(repocheck.checkDocsPath(flow.top, 'specs')), [], 'another folder is free');
});

test('checkDocsPath: markdown lint is found by its config file, a workflow or a package script', () => {
  assert.deepStrictEqual(repocheck.checkDocsPath(repo({ files: { '.markdownlint.json': '{}\n' } }).top, 'docs').findings, [{ kind: 'md-lint', evidence: '.markdownlint.json' }]);
  assert.deepStrictEqual(kinds(repocheck.checkDocsPath(repo({ files: { '.github/workflows/ci.yaml': 'run: npx markdownlint-cli2 "**/*.md"\n' } }).top, 'docs')), ['md-lint']);
  const scripts = repo({ files: { 'package.json': '{"scripts":{"lint:md":"vale docs"}}\n' } });
  assert.deepStrictEqual(repocheck.checkDocsPath(scripts.top, 'docs').findings, [{ kind: 'md-lint', evidence: 'package.json scripts' }]);
  assert.deepStrictEqual(kinds(repocheck.checkDocsPath(repo({ files: { 'package.json': '{"scripts":{"x":"evaluate"},"name":"remarkable"}\n' } }).top, 'docs')), []);
});

test('detectStack: tags by extension and file name, in a fixed order', () => {
  assert.deepStrictEqual(repocheck.detectStack('', ['web/app.tsx', 'package.json', 'api/Api.csproj', 'Dockerfile', 'x.md']), ['dotnet', 'typescript', 'node', 'docker']);
  assert.deepStrictEqual(repocheck.detectStack('', ['notes.md']), []);
});
