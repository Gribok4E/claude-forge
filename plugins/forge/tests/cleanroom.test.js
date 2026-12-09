'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cleanroom = require('../scripts/lib/cleanroom');
const created = require('../scripts/lib/created');
const paths = require('../scripts/lib/paths');
const { makeToy } = require('./fixtures/05-build-verify/toy');

function withToy(fn) {
  const toy = makeToy({ plan: false });
  try {
    return fn(toy, toy.ctx);
  } finally {
    fs.rmSync(toy.ctx.tempRoot, { recursive: true, force: true });
    toy.cleanup();
  }
}

function worktreeDirs(toy) {
  return toy.repo.git(['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => line.slice(9));
}

test('cleanroom: a detached shared clone of the commit in the temp folder, removed by close', () => withToy((toy, ctx) => {
  const head = toy.repo.git(['rev-parse', 'HEAD']);
  const room = cleanroom.open(ctx, 'HEAD');
  assert.strictEqual(room.sha, head);
  assert.strictEqual(room.dir, path.join(ctx.tempRoot, `final-${head.slice(0, 7)}`));
  assert.ok(paths.isInside(room.dir, os.tmpdir()));
  assert.ok(!paths.isInside(room.dir, toy.top));
  assert.strictEqual(fs.readFileSync(path.join(room.dir, 'src', 'value.txt'), 'utf8'), 'ok\n');
  assert.strictEqual(room.tree, ctx.live.tree());
  assert.strictEqual(worktreeDirs(toy).length, 1, 'no git worktree');
  assert.ok(fs.existsSync(path.join(room.dir, '.git', 'objects', 'info', 'alternates')), 'a shared clone');
  assert.strictEqual(toy.repo.git(['-C', room.dir, 'rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD', 'detached');

  const entries = created.list(ctx, {});
  assert.strictEqual(entries.length, 1);
  assert.strictEqual(entries[0].kind, 'worktree');
  assert.ok(paths.same(entries[0].ref, room.dir));
  assert.strictEqual(entries[0].meta.purpose, 'final');

  room.close();
  room.close();
  assert.ok(!fs.existsSync(room.dir));
  assert.strictEqual(worktreeDirs(toy).length, 1);
  assert.strictEqual(created.list(ctx, {}).length, 0);
  assert.strictEqual(created.list(ctx, { live: false }).length, 1);
}));

test('cleanroom: an untracked or ignored file of the working tree is not in the checkout', () => withToy((toy, ctx) => {
  toy.repo.write('src/extra.txt', 'makes the tests green\n');
  toy.repo.write('out/cache.txt', 'ignored\n');
  ctx.forget();
  const room = cleanroom.open(ctx, toy.repo.git(['rev-parse', 'HEAD']));
  try {
    assert.ok(!fs.existsSync(path.join(room.dir, 'src', 'extra.txt')));
    assert.ok(!fs.existsSync(path.join(room.dir, 'out')));
    assert.notStrictEqual(room.tree, ctx.live.tree(), 'the working tree holds code that is not committed');
  } finally {
    room.close();
  }
  fs.rmSync(path.join(toy.top, 'src', 'extra.txt'));
  ctx.forget();
  const again = cleanroom.open(ctx, 'HEAD');
  try {
    assert.strictEqual(again.tree, ctx.live.tree(), 'an ignored file does not change the tree id');
  } finally {
    again.close();
  }
}));

test('cleanroom: the docs folder of the feature is left out of the tree id', () => withToy((toy, ctx) => {
  toy.repo.write(`${ctx.feature.docsRel}/spec.md`, '# Spec\n');
  toy.repo.commit('docs');
  toy.repo.write(`${ctx.feature.docsRel}/spec.md`, '# Spec, changed and not committed\n');
  ctx.forget();
  const room = cleanroom.open(ctx, 'HEAD');
  try {
    assert.ok(fs.existsSync(path.join(room.dir, ...ctx.feature.docsRel.split('/'), 'spec.md')));
    assert.strictEqual(room.tree, ctx.live.tree());
  } finally {
    room.close();
  }
}));

test('cleanroom: an older commit, and a leftover folder is replaced', () => withToy((toy, ctx) => {
  const first = toy.repo.git(['rev-parse', 'HEAD']);
  toy.repo.write('src/value.txt', 'second\n');
  toy.repo.commit('second');
  const old = cleanroom.open(ctx, first, { purpose: 'Wave Test' });
  assert.strictEqual(path.basename(old.dir), `wave-test-${first.slice(0, 7)}`);
  assert.strictEqual(fs.readFileSync(path.join(old.dir, 'src', 'value.txt'), 'utf8'), 'ok\n');
  fs.writeFileSync(path.join(old.dir, 'left.txt'), 'a killed run left this\n');

  const again = cleanroom.open(ctx, first, { purpose: 'wave-test' });
  assert.strictEqual(again.dir, old.dir);
  assert.ok(!fs.existsSync(path.join(again.dir, 'left.txt')));
  assert.strictEqual(worktreeDirs(toy).length, 1);
  again.close();
  old.close();
  assert.strictEqual(worktreeDirs(toy).length, 1);

  fs.mkdirSync(old.dir, { recursive: true });
  fs.writeFileSync(path.join(old.dir, 'plain.txt'), 'a plain folder, no worktree\n');
  const third = cleanroom.open(ctx, first, { purpose: 'wave-test' });
  assert.ok(!fs.existsSync(path.join(third.dir, 'plain.txt')));
  third.close();
}));

test('cleanroom: a locked worktree left by an older forge is refused; an unlocked one is replaced', () => withToy((toy, ctx) => {
  const head = toy.repo.git(['rev-parse', 'HEAD']);
  const dir = path.join(ctx.tempRoot, `final-${head.slice(0, 7)}`);
  fs.mkdirSync(ctx.tempRoot, { recursive: true });
  toy.repo.git(['worktree', 'add', '--detach', '-q', dir, head]);
  toy.repo.git(['worktree', 'lock', dir]);
  assert.throws(() => cleanroom.open(ctx, 'HEAD'), (err) => err.code === 'EREFUSED' && /exists and is locked/.test(err.message));
  assert.ok(fs.existsSync(path.join(dir, 'dev')));
  toy.repo.git(['worktree', 'unlock', dir]);
  const room = cleanroom.open(ctx, 'HEAD');
  assert.strictEqual(worktreeDirs(toy).length, 1, 'the old worktree is gone');
  room.close();
  assert.ok(!fs.existsSync(room.dir));
}));

test('cleanroom: unknown commit, no repository', () => withToy((toy, ctx) => {
  assert.throws(() => cleanroom.open(ctx, 'no-such-ref'), { code: 'ESHA' });
  assert.throws(() => cleanroom.open(ctx, '--help'), { code: 'ESHA' });
  assert.throws(() => cleanroom.open({ repo: null }, 'HEAD'), { code: 'EREPO' });
  assert.strictEqual(created.list(ctx, { live: false }).length, 0);
  assert.strictEqual(worktreeDirs(toy).length, 1);
}));

test('cleanroom: the clone writes nothing under .git/worktrees, even when .git is read-only', () => withToy((toy, ctx) => {
  const head = toy.repo.git(['rev-parse', 'HEAD']);
  const gitDir = path.join(toy.top, '.git');
  fs.mkdirSync(ctx.tempRoot, { recursive: true });
  created.list(ctx, {});
  const mode = fs.statSync(gitDir).mode & 0o777;
  fs.chmodSync(gitDir, 0o555);
  let room;
  try {
    room = cleanroom.open(ctx, 'HEAD', { purpose: 'final' });
  } finally {
    fs.chmodSync(gitDir, mode);
  }
  try {
    assert.strictEqual(room.sha, head);
    assert.strictEqual(fs.readFileSync(path.join(room.dir, 'src', 'value.txt'), 'utf8'), 'ok\n');
    assert.strictEqual(room.tree, ctx.live.tree());
    assert.strictEqual(worktreeDirs(toy).length, 1);
    assert.ok(!fs.existsSync(path.join(gitDir, 'worktrees')));
    assert.strictEqual(toy.repo.git(['-C', room.dir, 'rev-parse', '--abbrev-ref', 'HEAD']), 'HEAD', 'detached');
  } finally {
    room.close();
  }
  assert.ok(!fs.existsSync(room.dir));
}));
