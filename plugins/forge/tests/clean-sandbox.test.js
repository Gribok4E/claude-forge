'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, envFor, isolateGit } = require('./helpers/store');
const created = require('../scripts/lib/created');
const clean = require('../scripts/commands/clean');

isolateGit();
const SKIP = process.platform === 'win32' || (process.getuid && process.getuid() === 0);
const DEAD = spawnSync(process.execPath, ['-e', '']).pid;

function world(t) {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  const bin = path.join(repo.root, 'fake-bin');
  fs.mkdirSync(bin);
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split('\n').filter(Boolean)); return true; } };
  const ctx = ctxFor(repo, { env: envFor(repo, { PATH: bin, HOME: path.join(repo.root, 'home') }), stream, origin: 'cli', command: 'clean' });
  const records = [];
  function open() {
    for (const dir of records) if (fs.existsSync(dir)) fs.chmodSync(dir, 0o755);
  }
  t.after(() => {
    open();
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
    repo.cleanup();
  });
  return {
    repo, ctx, lines,
    steps: () => lines.filter((line) => line.startsWith('  git -C ')),
    /** An agent worktree with its branch. A read-only record folder plays the sandbox: git deletes the checkout, then stops at the record. */
    agent(name, options) {
      const opts = options || {};
      const dir = path.join(repo.top, '.claude', 'worktrees', name);
      const branch = 'forge/feat/wt-' + name;
      repo.git(['worktree', 'add', '-q', '-b', branch, dir]);
      if (opts.commit) {
        fs.writeFileSync(path.join(dir, 'new.txt'), 'x\n');
        repo.git(['-C', dir, 'add', 'new.txt']);
        repo.git(['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'work']);
      }
      if (opts.dirty) fs.writeFileSync(path.join(dir, 'left.txt'), 'x\n');
      const wt = created.add(ctx, { kind: 'worktree', ref: dir, pid: DEAD }).id;
      const br = created.add(ctx, { kind: 'branch', ref: branch, pid: DEAD }).id;
      const record = path.join(repo.top, '.git', 'worktrees', name);
      if (opts.lock) repo.git(['worktree', 'lock', dir]);
      fs.chmodSync(record, 0o555);
      records.push(record);
      return { wt, br, dir, branch, record };
    },
    async run(...argv) {
      lines.length = 0;
      try {
        return { code: await clean.run(ctx, argv), message: '' };
      } catch (err) {
        if (!Number.isInteger(err.exit)) throw err;
        return { code: err.exit, message: err.message };
      }
    },
    /** The user runs the printed git commands in a terminal, where no sandbox stops git. */
    terminal(wanted) {
      const steps = lines.filter((line) => line.startsWith('  git -C ')).filter(wanted || (() => true));
      assert.ok(steps.length > 0, lines.join('\n'));
      open();
      for (const step of steps) {
        const r = spawnSync('/bin/sh', ['-c', step.trim()], { encoding: 'utf8' });
        assert.strictEqual(r.status, 0, step + '\n' + r.stderr);
      }
    },
  };
}

test('tier M dead end: --drop deletes the folders, git cannot drop the records; the printed commands make --check green', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  const b = w.agent('b2', { dirty: true });
  const drop = await w.run('--drop', [a.wt, b.wt].join(','));
  assert.strictEqual(drop.code, 1);
  assert.ok(!fs.existsSync(a.dir) && !fs.existsSync(b.dir), 'git deleted the folders first, as in the run');
  const text = w.lines.join('\n');
  assert.ok(text.includes('outside Claude Code:'), text);
  assert.ok(!/allowWrite|--drop <ids>/.test(text), 'no advice that does not work: ' + text);
  assert.ok(!text.includes('worktree remove'), 'the folders are gone, prune is enough: ' + text);
  w.terminal();
  const check = await w.run('--check');
  assert.strictEqual(check.code, 0, w.lines.join('\n'));
  assert.strictEqual(w.repo.git(['branch', '--list', 'forge/*']), '');
});

test('tier M loop: after the failed run, clean, --check and --keep each print the same way out, and no removal is claimed', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  await w.run('--drop', a.wt);
  const again = await w.run();
  assert.strictEqual(again.code, 1);
  assert.ok(w.lines.includes('removed 0'), 'the record is still there: ' + w.lines.join('\n'));
  const steps = w.steps();
  assert.strictEqual(steps.length, 2);
  for (const argv of [['--check'], ['--keep', a.br, '--reason', 'later'], ['--keep', a.wt, '--reason', 'later']]) {
    const r = await w.run(...argv);
    assert.strictEqual(r.code, 1, argv.join(' '));
    assert.deepStrictEqual(w.steps(), steps, argv.join(' ') + '\n' + w.lines.join('\n'));
  }
  w.terminal();
  assert.strictEqual((await w.run('--check')).code, 0, w.lines.join('\n'));
});

test('the user prunes and keeps the branches: --keep settles each one, --check is green and clean leaves them', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  const b = w.agent('b2', { dirty: true });
  await w.run('--drop', [a.wt, b.wt].join(','));
  w.terminal((step) => !step.includes('branch -D'));
  assert.strictEqual((await w.run('--check')).code, 1, 'branches with no decision still count');
  for (const id of [a.br, b.br]) assert.strictEqual((await w.run('--keep', id, '--reason', 'for the review')).code, 0, w.lines.join('\n'));
  assert.strictEqual((await w.run('--check')).code, 0, w.lines.join('\n'));
  assert.strictEqual((await w.run()).code, 0, w.lines.join('\n'));
  assert.notStrictEqual(w.repo.git(['branch', '--list', a.branch]), '', 'a kept branch is not removed');
  assert.strictEqual((await w.run('--drop', a.br)).code, 0, w.lines.join('\n'));
  assert.strictEqual(w.repo.git(['branch', '--list', a.branch]), '', '--drop still takes it');
});

test('after the prune alone, forgectl clean removes the branches itself', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  await w.run('--drop', a.wt);
  assert.ok(w.lines.some((line) => line.includes('after the prune forgectl clean removes them')), w.lines.join('\n'));
  w.terminal((step) => !step.includes('branch -D'));
  assert.strictEqual((await w.run()).code, 0, w.lines.join('\n'));
  assert.strictEqual(w.repo.git(['branch', '--list', 'forge/*']), '');
});

test('a locked worktree: unlock comes first, and --check is green after the commands', { skip: SKIP }, async (t) => {
  const w = world(t);
  w.agent('a1', { lock: true });
  assert.strictEqual((await w.run()).code, 1);
  assert.match(w.steps()[0], /worktree unlock/);
  w.terminal();
  assert.strictEqual((await w.run('--check')).code, 0, w.lines.join('\n'));
});

test('a locked record whose folder is gone is no silent leftover: clean removes it when git can write', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { lock: true });
  fs.rmSync(a.dir, { recursive: true, force: true });
  assert.strictEqual((await w.run('--check')).code, 1);
  assert.strictEqual((await w.run()).code, 1);
  fs.chmodSync(a.record, 0o755);
  assert.strictEqual((await w.run()).code, 0, w.lines.join('\n'));
  assert.strictEqual((await w.run('--check')).code, 0, w.lines.join('\n'));
});

test('wrong work is still refused: dirty and unmerged work keeps --check red and is in no printed command', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { commit: true });
  const b = w.agent('b2', { dirty: true });
  await w.run();
  assert.ok(fs.existsSync(path.join(b.dir, 'left.txt')), 'a dirty worktree stays');
  assert.ok(!w.steps().some((line) => line.includes('branch -D') || line.includes(b.dir)), w.lines.join('\n'));
  await w.run('--check');
  const text = w.lines.join('\n');
  assert.ok(!text.includes('branch -D'), 'the unmerged branch is not in the commands: ' + text);
  assert.ok(w.lines.some((line) => /prune worktree 1 worktree record/.test(line)), text);
  w.terminal();
  assert.strictEqual((await w.run('--check')).code, 1, 'the unmerged branch and the dirty worktree still need the user');
  assert.ok(w.lines.some((line) => line.includes(a.br)) && w.lines.some((line) => line.includes(b.wt)), w.lines.join('\n'));
  assert.notStrictEqual(w.repo.git(['branch', '--list', a.branch]), '');
});

test('a locked record that forge did not create is never unlocked or named', { skip: SKIP }, async (t) => {
  const w = world(t);
  const dir = path.join(w.repo.root, 'usb');
  w.repo.git(['worktree', 'add', '-q', '-b', 'mine', dir]);
  w.repo.git(['worktree', 'lock', dir]);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.strictEqual((await w.run('--check')).code, 0, w.lines.join('\n'));
  assert.strictEqual((await w.run()).code, 0);
  assert.match(w.repo.git(['worktree', 'list', '--porcelain']), /\nlocked/);
});
