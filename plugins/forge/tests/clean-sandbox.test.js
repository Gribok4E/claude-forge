'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { approveFixture, armFixture, ctxFor, envFor, isolateGit } = require('./helpers/store');
const created = require('../scripts/lib/created');
const clean = require('../scripts/commands/clean');
const cleaner = require('../scripts/lib/cleaner');
const { createOutput } = require('../scripts/lib/out');

isolateGit();
const SKIP = process.platform === 'win32' || (process.getuid && process.getuid() === 0);
/** The pid of a process that has ended. Each test takes a fresh one: Windows soon gives an old pid to a new process. */
let DEAD = spawnSync(process.execPath, ['-e', '']).pid;

function world(t, options) {
  DEAD = spawnSync(process.execPath, ['-e', '']).pid;
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  const bin = path.join(repo.root, 'fake-bin');
  fs.mkdirSync(bin);
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split('\n').filter(Boolean)); return true; } };
  const arm = Boolean(options && options.arm);
  if (arm) repo.git(['checkout', '-q', '-b', 'feature/x']);
  const ctx = (arm ? (r, extra) => armFixture(r, { ctx: extra }) : ctxFor)(repo, { env: envFor(repo, { PATH: bin, HOME: path.join(repo.root, 'home') }), stream, origin: 'cli', command: 'clean' });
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
    repo, ctx, lines, open,
    /** The state after git deleted the folder and stopped at the record. */
    gone(...agents) {
      for (const one of agents) fs.rmSync(one.dir, { recursive: true, force: true });
    },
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
    /** Each forgectl call is a new process, so each run gets its own 40 lines, cut at 240 characters as in ctx.js. */
    async run(...argv) {
      lines.length = 0;
      const inner = createOutput({ stream });
      const each = (cut) => (text) => String(text).replace(/\r?\n$/, '').split(/\r?\n/).forEach((part) => inner.line(cut && part.length > 240 ? part.slice(0, 237) + '...' : part));
      ctx.out = { line: each(true), lines: (list) => list.forEach(each(true)), long: each(false), longLines: (list) => list.forEach(each(false)), finish: inner.finish };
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

test('tier M --drop of a blocked worktree is refused: nothing is deleted, and the printed commands make --check green', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  const b = w.agent('b2', { dirty: true });
  const drop = await w.run('--drop', [a.wt, b.wt].join(','));
  assert.strictEqual(drop.code, 1);
  assert.ok(fs.existsSync(path.join(a.dir, 'left.txt')) && fs.existsSync(path.join(b.dir, 'left.txt')), 'the uncommitted files stay');
  const text = w.lines.join('\n');
  assert.ok(w.lines.includes('removed 0'), text);
  assert.ok(w.lines.includes('not dropped 4: 2 worktrees, 2 branches. The sandbox blocks .git/worktrees, so nothing was deleted'), text);
  assert.ok(w.lines.includes('The user runs these commands in a terminal outside Claude Code. They delete the uncommitted files of these worktrees:'), text);
  assert.ok(!/allowWrite|--drop <ids>|deleted only the folder/.test(text), 'no advice that does not work: ' + text);
  assert.strictEqual(w.steps().filter((line) => line.includes('worktree remove --force')).length, 2, text);
  assert.strictEqual((await w.run('--check')).code, 1, 'the refusal changed nothing');
  await w.run('--drop', [a.wt, b.wt].join(','));
  w.terminal();
  const check = await w.run('--check');
  assert.strictEqual(check.code, 0, w.lines.join('\n'));
  assert.strictEqual(w.repo.git(['branch', '--list', 'forge/*']), '');
});

test('tier M --drop is refused as a whole: a named branch, a kept branch and a worktree that was not named all stay', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  const b = w.agent('b2', { dirty: true });
  const c = w.agent('c3', { dirty: true });
  const temp = created.makeTemp(w.ctx, { purpose: 'x', pid: DEAD });
  assert.strictEqual((await w.run('--keep', a.br, '--reason', 'look later')).code, 0, w.lines.join('\n'));
  const keptSha = w.repo.git(['rev-parse', a.branch]);
  for (let round = 0; round < 2; round += 1) {
    const drop = await w.run('--drop', [a.wt, b.wt, b.br].join(','));
    assert.strictEqual(drop.code, 1);
    const text = w.lines.join('\n');
    assert.ok(w.lines.includes('not dropped 3: 2 worktrees, 1 branch. The sandbox blocks .git/worktrees, so nothing was deleted'), text);
    for (const id of [a.wt, b.wt, b.br]) assert.ok(w.lines.some((line) => line.startsWith(`  ${id} `)), id + '\n' + text);
    assert.ok(!text.includes(a.branch) && !text.includes(c.dir), 'only what was named is in the commands: ' + text);
    for (const one of [a, b, c]) assert.ok(fs.existsSync(path.join(one.dir, 'left.txt')), 'no folder is deleted');
    assert.ok(fs.existsSync(temp.path), 'the run removed nothing else');
  }
  assert.strictEqual(w.repo.git(['rev-parse', a.branch]), keptSha, 'a kept branch is not touched');
  assert.notStrictEqual(w.repo.git(['branch', '--list', b.branch]), '');
});

test('tier M --drop of a blocked worktree with no changes is refused too, also after --keep; an open id in the same command is named', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1');
  const b = w.agent('b2');
  fs.mkdirSync(path.join(w.repo.top, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(w.repo.top, '.git', 'info', 'exclude'), 'cache/\n');
  fs.mkdirSync(path.join(a.dir, 'cache'));
  fs.writeFileSync(path.join(a.dir, 'cache', 'big.bin'), 'x\n');
  assert.strictEqual((await w.run('--keep', b.wt, '--reason', 'later')).code, 0, w.lines.join('\n'));
  const temp = created.makeTemp(w.ctx, { purpose: 'x', pid: DEAD });
  const outside = path.join(w.repo.root, 'free');
  w.repo.git(['worktree', 'add', '-q', '-b', 'forge/feat/wt-free', outside]);
  fs.writeFileSync(path.join(outside, 'left.txt'), 'x\n');
  const free = created.add(w.ctx, { kind: 'worktree', ref: outside, pid: DEAD }).id;
  const drop = await w.run('--drop', [a.wt, b.wt, free].join(','));
  assert.strictEqual(drop.code, 1);
  const text = w.lines.join('\n');
  assert.ok(fs.existsSync(path.join(a.dir, 'cache', 'big.bin')) && fs.existsSync(b.dir), 'no folder is deleted: ' + text);
  assert.ok(fs.existsSync(path.join(outside, 'left.txt')) && fs.existsSync(temp.path), 'nothing else is removed: ' + text);
  assert.ok(w.lines.some((line) => line.startsWith('not dropped ') && line.includes('2 worktrees')), text);
  assert.ok(w.lines.includes(`also not dropped in this run: ${free}. The sandbox does not block them: forgectl clean --drop ${free}`), text);
  assert.strictEqual((await w.run('--drop', free)).code, 1, 'the open id alone is dropped; the blocked ones keep the exit code 1');
  assert.ok(!fs.existsSync(outside) && fs.existsSync(b.dir), w.lines.join('\n'));
});

test('tier M plain clean of a blocked worktree with no changes: the output names the deleted folders, and no file is lost', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1');
  const b = w.agent('b2');
  const run = await w.run();
  assert.strictEqual(run.code, 1);
  assert.ok(!fs.existsSync(a.dir) && !fs.existsSync(b.dir), 'git deleted the folders first');
  const text = w.lines.join('\n');
  assert.ok(w.lines.includes('deleted only the folder of 2: 2 worktrees. git keeps their records (the sandbox stopped git)'), text);
  assert.ok(w.lines.some((line) => line.startsWith(`  ${a.wt} worktree `) && line.endsWith('no uncommitted file lost')), text);
  assert.ok(!/^freed 0 B$/m.test(text), 'the deleted folders freed space: ' + text);
  assert.ok(!text.includes('worktree remove'), 'the folders are gone, prune is enough: ' + text);
});

test('tier M loop: after the failed run, clean and --check each print the same way out, and no removal is claimed', { skip: SKIP }, async (t) => {
  const w = world(t);
  w.agent('a1');
  await w.run();
  const again = await w.run();
  assert.strictEqual(again.code, 1);
  assert.ok(w.lines.includes('removed 0'), 'the record is still there: ' + w.lines.join('\n'));
  const steps = w.steps();
  assert.strictEqual(steps.length, 2);
  for (const argv of [['--check'], []]) {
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

test('kept for later: --keep takes the records and the branches that the sandbox blocks, --check is green with no terminal command', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  const b = w.agent('b2', { lock: true });
  w.gone(a, b);
  await w.run();
  const ids = ['prune', a.br, b.br].join(',');
  const way = `or ask the user to keep them for now: forgectl clean --keep ${ids} --reason "<text>". The finish report then lists them with these commands.`;
  assert.ok(w.lines.includes(way), w.lines.join('\n'));
  assert.strictEqual((await w.run('--check')).code, 1);
  assert.ok(w.lines.includes(way), w.lines.join('\n'));
  const keep = await w.run('--keep', ids, '--reason', 'I do it after the merge');
  assert.strictEqual(keep.code, 0, keep.message);
  assert.strictEqual(w.lines[0], `clean: ${a.wt}, ${b.wt}, ${a.br}, ${b.br} are kept (I do it after the merge). The check no longer names them.`);
  assert.strictEqual((await w.run('--check')).code, 0, w.lines.join('\n'));
  assert.match(w.lines.join('\n'), /4 kept by the user/);
  const again = await w.run();
  assert.strictEqual(again.code, 0, w.lines.join('\n'));
  assert.ok(!w.lines.some((line) => line.includes('outside Claude Code')), w.lines.join('\n'));

  const kept = cleaner.kept(w.ctx);
  assert.deepStrictEqual(kept.items.map((item) => [item.kind, item.ref]), [['worktree', '.claude/worktrees/a1'], ['worktree', '.claude/worktrees/b2'], ['branch', a.branch], ['branch', b.branch]]);
  assert.ok(kept.items.every((item) => item.reason === 'user: I do it after the merge'));
  assert.deepStrictEqual(kept.steps.map((step) => [step.command, step.reason, step.losing]).slice(-3), [
    ['git worktree prune', 'records of worktree folders that are already gone', false],
    [`git branch -D '${a.branch}'`, 'I do it after the merge', false], [`git branch -D '${b.branch}'`, 'I do it after the merge', false],
  ]);
  w.open();
  for (const step of kept.steps) assert.strictEqual(spawnSync('/bin/sh', ['-c', step.command], { cwd: w.repo.top, encoding: 'utf8' }).status, 0, step.command);
  assert.deepStrictEqual(cleaner.kept(w.ctx).items, [], 'nothing is left to list');
  assert.strictEqual((await w.run('--check')).code, 0, w.lines.join('\n'));
  assert.strictEqual(w.repo.git(['branch', '--list', 'forge/*']), '');
});

test('kept for later: one record alone; --drop prune takes a kept record again, and no record means nothing to keep', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  w.gone(a);
  await w.run();
  assert.strictEqual((await w.run('--keep', a.wt, '--reason', 'later')).code, 0);
  assert.strictEqual((await w.run('--check')).code, 1, 'the branch still needs a decision');
  assert.strictEqual((await w.run('--drop', 'prune')).code, 1, 'the sandbox still blocks it');
  w.open();
  assert.strictEqual((await w.run('--drop', 'prune')).code, 0, w.lines.join('\n'));
  assert.strictEqual(w.repo.git(['worktree', 'list', '--porcelain']).includes('worktrees/a1'), false);
  assert.strictEqual((await w.run('--keep', 'prune', '--reason', 'later')).code, 1, 'no record is left');
});

test('kept for later: work that would be lost is named apart, and other kinds are never kept without a decision', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { commit: true });
  const b = w.agent('b2', { dirty: true });
  await w.run();
  assert.strictEqual((await w.run('--keep', ['prune', a.br, b.wt, b.br].join(','), '--reason', 'my work')).code, 0, w.lines.join('\n'));
  const at = w.lines.indexOf('These delete work that is not merged or not committed:');
  assert.ok(at > 0 && w.lines.findIndex((line) => line.includes('branch -D')) > at, 'the commands that lose work are marked: ' + w.lines.join('\n'));
  assert.strictEqual((await w.run('--check')).code, 0, w.lines.join('\n'));
  const kept = cleaner.kept(w.ctx);
  assert.deepStrictEqual(kept.steps.filter((step) => !step.losing).map((step) => step.command), ['git worktree prune']);
  assert.deepStrictEqual(kept.steps.filter((step) => step.losing).map((step) => step.command), ["git worktree remove --force '.claude/worktrees/b2'", `git branch -D '${a.branch}'`, `git branch -D '${b.branch}'`]);
  assert.ok(fs.existsSync(path.join(b.dir, 'left.txt')));
  const temp = created.makeTemp(w.ctx, { purpose: 'x', pid: DEAD });
  const refused = await w.run('--keep', temp.id + ',' + a.br, '--reason', 'x');
  assert.deepStrictEqual([refused.code, refused.message], [1, `clean: ${temp.id} needs no decision of the user. Run forgectl clean, it removes the item.`]);
});

test('kept for later: the approval of finish leaves the kept branch and record alone', { skip: SKIP }, async (t) => {
  const w = world(t, { arm: true });
  const a = w.agent('a1', { dirty: true });
  w.gone(a);
  await w.run();
  assert.strictEqual((await w.run('--keep', 'prune,' + a.br, '--reason', 'later')).code, 0, w.lines.join('\n'));
  w.ctx.origin = 'typed';
  approveFixture(w.ctx, 'finish', { 'docs/feat/spec.md': 'sha256:x' });
  w.ctx.reload();
  cleaner.shrink(w.ctx);
  assert.notStrictEqual(w.repo.git(['branch', '--list', a.branch]), '');
  assert.deepStrictEqual(cleaner.kept(w.ctx).items.map((item) => item.kind), ['worktree', 'branch']);
  assert.strictEqual(cleaner.check(w.ctx).ok, true);
});

test('the finish report lists what was kept and the commands to remove it later, without a path of this machine', () => {
  const report = require('../scripts/lib/finalreport');
  const { makeFinishWorld, clearFakes } = require('./fixtures/07-finish-review-git-cleanup/finish-world');
  const w = makeFinishWorld();
  try {
    assert.ok(report.summary(w.ctx).extra.includes('Cleanup: clean'));
    report.deps.cleaner.kept = () => ({
      items: [{ id: 'c-1', kind: 'worktree', ref: '.claude/worktrees/a1', reason: 'user: later' }, { id: 'c-2', kind: 'branch', ref: 'forge/pay/T-1', reason: 'user: later' }],
      steps: [{ command: 'git worktree prune', reason: 'old records', losing: false }, { command: "git branch -D 'forge/pay/T-1'", reason: 'later', losing: true }], other: 0,
    });
    const extra = report.summary(w.ctx).extra;
    const at = extra.indexOf('Cleanup: clean; 2 kept by the user');
    assert.ok(at > 0, extra.join('\n'));
    assert.deepStrictEqual(extra.slice(-5), [
      '  kept: worktree .claude/worktrees/a1 (user: later), branch forge/pay/T-1 (user: later)',
      '  You keep these. Delete one only when you no longer need it, in a terminal outside Claude Code, in the repository folder:', '    (old records)  git worktree prune',
      '  These delete work that is not merged or not committed:', "    (later)  git branch -D 'forge/pay/T-1'",
    ]);
    const text = report.sections(w.ctx).find((section) => section.heading === 'Final report').lines.join('\n');
    assert.match(text, /Cleanup: clean; 2 kept by the user \(worktree \.claude\/worktrees\/a1, branch forge\/pay\/T-1\)\. The user keeps these\. Each command deletes one of them, only for when it is no longer needed, in a terminal outside Claude Code\. `git worktree prune` \(old records\)\. Deletes work that is not merged or not committed: `git branch -D 'forge\/pay\/T-1'` \(later\)/);
  } finally {
    clearFakes();
    w.repo.cleanup();
  }
});

test('--keep does not push the removal: it says that the user keeps the branch, with one command and one reason for each', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  const b = w.agent('b2', { dirty: true });
  w.gone(a, b);
  await w.run();
  assert.strictEqual((await w.run('--keep', a.br, '--reason', 'I look at it later')).code, 0, w.lines.join('\n'));
  await w.run('--keep', 'prune,' + b.br, '--reason', 'no terminal now');
  assert.deepStrictEqual(w.lines.slice(1), [
    'You keep these. Delete one only when you no longer need it, in a terminal outside Claude Code, in the repository folder:',
    '  (records of worktree folders that are already gone)  git worktree prune',
    `  (I look at it later)  git branch -D '${a.branch}'`,
    `  (no terminal now)  git branch -D '${b.branch}'`,
  ]);
  const many = { steps: Array.from({ length: 9 }, (_, i) => ({ command: 'git branch -D ' + i, reason: 'r', losing: i > 7 })) };
  const short = cleaner.keptLines(many, 7);
  assert.deepStrictEqual([short.length, short[8]], [9, '  2 more commands: the line "Cleanup" of verify.md lists them all']);
});

test('--check names the way that works: a blocked record goes to the user first, an open one to forgectl clean', { skip: SKIP }, async (t) => {
  const w = world(t);
  const a = w.agent('a1', { dirty: true });
  const b = w.agent('b2', { dirty: true });
  w.gone(a);
  await w.run();
  const c = w.agent('c3');
  assert.strictEqual((await w.run('--check')).code, 1);
  const text = w.lines.join('\n');
  const user = w.lines.findIndex((line) => line.startsWith('next: forgectl clean cannot do this here, the sandbox blocks .git/worktrees. The user runs'));
  const others = w.lines.findIndex((line) => line.startsWith('next for the other 2: ask the user about what stays: forgectl clean --drop <ids>'));
  assert.ok(user > 0 && others > user, text);
  for (const id of [a.br, c.wt, c.br, 'prune']) assert.match(w.lines.find((line) => line.startsWith(`  ${id} `)), /the sandbox blocks git here: the user removes it/, id);
  assert.ok(!/run forgectl clean(?! --check)/i.test(text), text);
  assert.ok(text.includes(`forgectl clean --keep prune,${[c.wt, a.br, c.br].join(',')} `), text);
  assert.ok(!w.steps().some((line) => line.includes(b.branch) || line.includes(b.dir)), 'the dirty worktree still needs an answer: ' + text);
  assert.ok(cleaner.check(w.ctx).leftovers.some((item) => item.blocked), 'the gate reads the same');
  w.open();
  assert.strictEqual((await w.run('--check')).code, 1, 'it is still red');
  assert.ok(w.lines.some((line) => line.startsWith('next: forgectl clean, then ask the user')), w.lines.join('\n'));
  assert.ok(w.lines.some((line) => line.startsWith(`  ${a.br} `) && line.endsWith('can be removed: run forgectl clean')), w.lines.join('\n'));
});

test('many blocked items: the commands stay inside 40 lines and the way to keep them is printed', { skip: SKIP }, async (t) => {
  const w = world(t);
  const all = Array.from({ length: 10 }, (_, i) => w.agent('n' + i));
  assert.strictEqual((await w.run('--check')).code, 1);
  w.ctx.out.finish();
  const steps = w.steps();
  assert.strictEqual(steps.length, 12, steps.join('\n'));
  assert.ok(all.every((one) => steps[11].includes(one.branch)), 'one command for the branches');
  assert.ok(w.lines.length <= 40 && w.lines.some((line) => line.startsWith('or ask the user to keep them for now: forgectl clean --keep ')), w.lines.join('\n'));
  w.terminal();
  assert.strictEqual(cleaner.check(w.ctx).leftovers.some((item) => item.kind === 'branch' || item.kind === 'worktree'), false);
});
