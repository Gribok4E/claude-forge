'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const store = require('../scripts/lib/store');
const live = require('../scripts/lib/live');
const hash = require('../scripts/lib/hash');
const hookstate = require('../scripts/lib/hookstate');
const changed = require('../scripts/lib/changed');
const harness = require('./fixtures/02/harness');

process.env.XDG_CONFIG_HOME = path.join(require('node:os').tmpdir(), 'forge-no-xdg-config');

const made = [];
test.after(() => made.forEach((item) => item.cleanup()));

function armed(options) {
  const item = harness.armedRepo(options);
  made.push(item);
  return item;
}

function armedWithDirty(dirty, hashes) {
  helper.isolateGit();
  const repo = makeRepo({ files: harness.FILES });
  made.push(repo);
  for (const rel of Object.keys(dirty)) repo.write(rel, dirty[rel]);
  const ctx = helper.ctxFor(repo);
  const dirtyHashes = {};
  for (const rel of Object.keys(dirty)) dirtyHashes[rel] = hashes === 'doc' ? hash.fileDocHash(path.join(repo.top, rel)) : changed.contentHash(path.join(repo.top, rel));
  store.arm(ctx, {
    feature: 'feat', branch: ctx.branch, kind: 'feature', program: null, tier: 'M', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/feat', domainPath: 'docs/domain.md', base: { ref: null, sha: live.head(ctx.repo) },
    dirtyAtIntake: Object.keys(dirty), idea: 'fixture', ticket: null, extra: hashes ? { dirtyHashes } : {},
  });
  ctx.reload();
  return { repo, ctx };
}

function fresh(item) {
  item.ctx.reload();
  return changed.check(item.ctx);
}

test('nothing changed: no file and no skip', () => {
  const item = armed();
  assert.deepStrictEqual(fresh(item), { skip: null, files: [], more: 0, hashes: {} });
});

test('a new file and an edit while locked are listed; documents of the feature are not', () => {
  const item = armed();
  item.repo.write('src/new file.cs', 'class New {}\n');
  item.repo.write('src/app.cs', 'class App { int x; }\n');
  item.repo.write('docs/feat/spec.md', '# Spec\n\nmore\n');
  item.repo.write('docs/feat/ui/kit.html', '<p>kit</p>\n');
  item.repo.write('docs/feat/http/a.http', 'GET /\n');
  item.repo.write('docs/domain.md', '# Domain\n\nBR-001\n');
  item.repo.write('docs/feat/Sample.cs', 'class Sample {}\n');
  item.repo.write('docs/feat/page.html', '<p>code</p>\n');
  item.repo.write('docs/other/readme.md', 'other\n');
  item.repo.write('café/ü.txt', 'x\n');
  const result = fresh(item);
  assert.strictEqual(result.skip, null);
  assert.deepStrictEqual(result.files, ['café/ü.txt', 'docs/feat/Sample.cs', 'docs/feat/page.html', 'docs/other/readme.md', 'src/app.cs', 'src/new file.cs']);
  assert.strictEqual(result.hashes['src/app.cs'], changed.contentHash(path.join(item.top, 'src', 'app.cs')));
});

test('a deleted file is listed with the hash "gone"', () => {
  const item = armed();
  fs.rmSync(path.join(item.top, 'src', 'app.cs'));
  const result = fresh(item);
  assert.deepStrictEqual(result.files, ['src/app.cs']);
  assert.strictEqual(result.hashes['src/app.cs'], 'gone');
});

test('a file is listed once: after mark it is not listed again until its content changes', () => {
  const item = armed();
  item.repo.write('src/new.cs', 'one\n');
  const first = fresh(item);
  assert.deepStrictEqual(first.files, ['src/new.cs']);
  changed.mark(item.ctx.feature.dir, first, Date.now());
  assert.deepStrictEqual(hookstate.read(item.ctx.feature.dir).reported, first.hashes);
  assert.deepStrictEqual(fresh(item).files, []);
  item.repo.write('src/new.cs', 'two\n');
  assert.deepStrictEqual(fresh(item).files, ['src/new.cs']);
});

test('a commit made while locked is listed by the diff against the base commit', () => {
  const item = armed();
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  item.repo.write('docs/feat/design.md', '# Design\n\nDS-01\n');
  item.repo.commit('code while locked');
  assert.strictEqual(item.repo.git(['status', '--porcelain']), '');
  assert.deepStrictEqual(fresh(item).files, ['src/Routes.cs']);
});

test('the dirty set of the intake is not listed (without hashes: by path)', () => {
  const { repo, ctx } = armedWithDirty({ 'appsettings.Development.json': '{ "a": 1 }\n', 'notes with space.txt': 'mine\n' }, null);
  repo.write('src/new.cs', 'x\n');
  assert.deepStrictEqual(changed.check(ctx).files, ['src/new.cs']);
  repo.write('notes with space.txt', 'mine, edited later\n');
  assert.deepStrictEqual(changed.check(ctx).files, ['src/new.cs']);
});

test('the dirty set with hashes: the same content is not listed, a later edit is', () => {
  for (const kind of ['raw', 'doc']) {
    const { repo, ctx } = armedWithDirty({ 'src/app.cs': 'class App { /* user edit */ }\r\n', 'local.txt': 'mine\n' }, kind);
    assert.deepStrictEqual(changed.check(ctx).files, [], kind);
    repo.write('local.txt', 'changed after the intake\n');
    assert.deepStrictEqual(changed.check(ctx).files, ['local.txt'], kind);
  }
});

test('skip: merge, cherry-pick, revert or rebase in progress', () => {
  const item = armed();
  item.repo.write('src/new.cs', 'x\n');
  const gitDir = path.join(item.top, '.git');
  for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD']) {
    fs.writeFileSync(path.join(gitDir, name), '0'.repeat(40) + '\n');
    assert.deepStrictEqual(fresh(item), { skip: 'git-busy', files: [], more: 0, hashes: {} }, name);
    fs.rmSync(path.join(gitDir, name));
  }
  for (const name of ['rebase-merge', 'rebase-apply']) {
    fs.mkdirSync(path.join(gitDir, name));
    assert.strictEqual(fresh(item).skip, 'git-busy', name);
    fs.rmdirSync(path.join(gitDir, name));
  }
  assert.deepStrictEqual(fresh(item).files, ['src/new.cs']);
});

test('skip: code was open once (also when a document changed later), paused, quick, program, no feature', () => {
  const open = armed();
  open.repo.write('src/new.cs', 'x\n');
  open.approveAll();
  assert.strictEqual(fresh(open).skip, 'plan-approved');
  open.repo.write('docs/feat/design.md', '# Design\n\nchanged\n');
  assert.strictEqual(fresh(open).skip, 'plan-approved');

  const small = armed({ tier: 'S' });
  small.repo.write('src/new.cs', 'x\n');
  assert.strictEqual(fresh(small).skip, null);
  helper.approveFixture(small.ctx, 'spec', ['docs/feat/spec.md']);
  assert.strictEqual(fresh(small).skip, 'plan-approved');

  const paused = armed();
  paused.repo.write('src/new.cs', 'x\n');
  store.setState(paused.ctx, 'paused');
  assert.strictEqual(fresh(paused).skip, 'paused');

  assert.strictEqual(fresh(armed({ kind: 'quick' })).skip, 'not-armed');
  assert.strictEqual(fresh(armed({ kind: 'program', tier: 'L' })).skip, 'not-gated');

  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(plain);
  plain.write('b.txt', 'b\n');
  assert.strictEqual(changed.check(helper.ctxFor(plain)).skip, 'no-feature');
});

test('at most 20 names; the rest is a count; the text never says revert or delete', () => {
  const item = armed();
  for (let i = 0; i < 23; i += 1) item.repo.write(`src/f${String(i).padStart(2, '0')}.cs`, 'x\n');
  const result = fresh(item);
  assert.strictEqual(result.files.length, 20);
  assert.strictEqual(result.more, 3);
  assert.deepStrictEqual(Object.keys(result.hashes), result.files);
  const text = changed.message(item.ctx, result);
  assert.ok(text.startsWith('forge: these files outside docs/feat/ changed while code is locked (before the first approval that unlocks code): src/f00.cs, src/f01.cs, '), text);
  assert.ok(text.endsWith('src/f19.cs and 3 more. Report them to the user in your reply. If your own last command created a file by mistake, say so. Leave every file as it is.'), text);
  assert.ok(!/revert|delete|checkout|restore|git clean|reset/i.test(text));
  changed.mark(item.ctx.feature.dir, result);
  const rest = fresh(item);
  assert.deepStrictEqual(rest.files, ['src/f20.cs', 'src/f21.cs', 'src/f22.cs']);
  assert.strictEqual(rest.more, 0);
  assert.ok(!changed.message(item.ctx, rest).includes(' more'));
});

test('agent worktrees under .claude/worktrees are not listed; a task worktree is checked on its own', () => {
  const item = armed({ files: { '.gitignore': 'vendor/\n' } });
  const agentTop = path.join(item.top, '.claude', 'worktrees', 'agent-a1');
  item.repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-a1', agentTop]);
  item.repo.write('.claude/settings.local.json', '{}\n');
  assert.deepStrictEqual(fresh(item).files, ['.claude/settings.local.json']);
  const taskTop = path.join(item.repo.root, 'wt task');
  item.repo.git(['worktree', 'add', '-q', '-b', 'forge/feat/t-001', taskTop]);
  fs.writeFileSync(path.join(taskTop, 'src', 'in-task.cs'), 'x\n');
  const taskCtx = helper.ctxFor(item.repo, { cwd: taskTop, env: helper.envFor(item.repo) });
  assert.deepStrictEqual(changed.check(taskCtx).files, ['src/in-task.cs']);
});

test('snapshot: the status hash moves with a new file and with a new edit of a changed file', () => {
  const item = armed();
  const a = changed.snapshot(item.ctx).statusHash;
  assert.strictEqual(changed.snapshot(item.ctx).statusHash, a);
  item.repo.write('src/app.cs', 'class App { int x; }\n');
  const b = changed.snapshot(item.ctx).statusHash;
  assert.notStrictEqual(b, a);
  item.repo.write('src/app.cs', 'class App { int x; int yy; }\n');
  assert.notStrictEqual(changed.snapshot(item.ctx).statusHash, b);
});

test('a git error is an Error with the code ECHANGED', () => {
  const item = armed();
  const ctx = Object.assign({}, item.ctx, { repo: Object.assign({}, item.ctx.repo, { top: path.join(item.repo.root, 'missing') }) });
  assert.throws(() => changed.check(ctx), (err) => err instanceof Error && err.code === 'ECHANGED');
});
