'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, ctxFor, envFor, isolateGit, touchAlive } = require('./helpers/store');
const created = require('../scripts/lib/created');
const store = require('../scripts/lib/store');
const clean = require('../scripts/commands/clean');

isolateGit();
const POSIX = process.platform !== 'win32';
/** The pid of a process that has ended. Each test takes a fresh one: Windows soon gives an old pid to a new process. */
let DEAD = spawnSync(process.execPath, ['-e', '']).pid;
const SCRIPTS = path.join(__dirname, '..', 'scripts');

function setup(t, options) {
  DEAD = spawnSync(process.execPath, ['-e', '']).pid;
  const opts = options || {};
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  const bin = path.join(repo.root, 'fake-bin');
  fs.mkdirSync(bin);
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split('\n').filter(Boolean)); return true; } };
  const env = envFor(repo, { PATH: bin, HOME: path.join(repo.root, 'home') });
  const ctx = opts.arm ? armFixture(repo, { tier: 'S', ctx: { env, stream, origin: 'cli', command: 'clean' } }) : ctxFor(repo, { env, stream, origin: 'cli', command: 'clean' });
  t.after(() => {
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
    repo.cleanup();
  });
  return { repo, ctx, env, bin, lines };
}

function toFinish(ctx, repo) {
  repo.write('docs/feat/spec.md', '# spec\n');
  repo.commit('spec');
  const typed = ctxFor(repo, { env: ctx.env });
  approveFixture(typed, 'spec', ['docs/feat/spec.md']);
  typed.append('verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: typed.live.tree() });
  ctx.reload();
}

async function exitOf(ctx, argv) {
  try {
    return { code: await clean.run(ctx, argv), message: null };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, message: err.message };
  }
}

test('clean: the module has the command shape and needs no feature', () => {
  assert.strictEqual(clean.name, 'clean');
  assert.deepStrictEqual(clean.needs, { repo: false, feature: false, alive: 'never' });
  assert.ok(clean.summary.length > 10 && clean.usage.startsWith('forgectl clean'));
});

test('clean: usage errors exit 2', async (t) => {
  const { ctx } = setup(t);
  for (const argv of [['--nope'], ['--keep', 'c-1'], ['--reason', 'x'], ['--drop'], ['--drop', '--check'], ['--check', '--dry-run'], ['extra']]) {
    const r = await exitOf(ctx, argv);
    assert.strictEqual(r.code, 2, argv.join(' '));
    assert.match(r.message, /^forgectl clean: usage: forgectl clean /);
  }
});

test('clean: a plain run removes, prints the report and exits 1 while something is kept', async (t) => {
  const { repo, ctx, lines } = setup(t, { arm: true });
  toFinish(ctx, repo);
  const temp = created.makeTemp(ctx, { purpose: 'report', scope: 'feature' });
  fs.writeFileSync(path.join(temp.path, 'f'), 'x'.repeat(3000));
  repo.git(['checkout', '-q', '-b', 'forge/feat/T-001']);
  repo.write('one.txt', 'one\n');
  repo.commit('not merged');
  repo.git(['checkout', '-q', 'main']);
  const branch = created.add(ctx, { kind: 'branch', ref: 'forge/feat/T-001', scope: 'feature' });
  const extra = path.join(ctx.tempRoot, 'x');
  fs.mkdirSync(extra);

  const dry = await exitOf(ctx, ['--dry-run']);
  assert.strictEqual(dry.code, 0);
  assert.ok(lines.includes('would remove 1: 1 temp folder'));
  assert.ok(lines.includes('would free 3 KB'));
  assert.ok(fs.existsSync(temp.path), '--dry-run removes nothing');
  lines.length = 0;

  const run = await exitOf(ctx, []);
  assert.strictEqual(run.code, 1);
  assert.strictEqual(lines[0], 'clean: feature feat, phase finish');
  assert.strictEqual(lines[1], 'removed 1: 1 temp folder');
  assert.strictEqual(lines[2], 'freed 3 KB');
  assert.strictEqual(lines[3], 'kept 2:');
  assert.strictEqual(lines[4], `  ${branch.id} branch forge/feat/T-001  not merged (1 commit) -> ask the user`);
  assert.match(lines[5], /^ {2}u-[0-9a-f]{6} temp folder <temp>\/forge-[0-9a-f]{12}\/x {2}not in the list -> ask the user$/);
  assert.strictEqual(lines[6], 'next: ask the user about the 2 kept items, then: forgectl clean --drop <ids>  or  --keep <id> --reason "<text>"');
  assert.ok(lines.length <= 40);
  assert.ok(!lines.join('\n').includes(os.homedir()));
  assert.strictEqual(fs.existsSync(temp.path), false);
  const unknownId = lines[5].trim().split(' ')[0];
  lines.length = 0;

  const check = await exitOf(ctx, ['--check']);
  assert.strictEqual(check.code, 1);
  assert.strictEqual(lines[1], 'check: 2 leftovers:');
  const event = store.lastEvent(ctx, 'clean.ran');
  assert.deepStrictEqual(event.data, { removed: 0, kept: 1, unknown: 1, bytes: 0, check: true });
  assert.ok(fs.existsSync(extra), '--check removes nothing');
  lines.length = 0;

  const keep = await exitOf(ctx, ['--keep', unknownId, '--reason', 'still needed for a demo']);
  assert.strictEqual(keep.code, 0);
  assert.strictEqual(created.marks(ctx)[unknownId].reason, 'user: still needed for a demo');
  const drop = await exitOf(ctx, ['--drop', branch.id]);
  assert.strictEqual(drop.code, 0);
  assert.strictEqual(repo.git(['branch', '--list', 'forge/*']), '');
  lines.length = 0;
  const again = await exitOf(ctx, ['--check']);
  assert.strictEqual(again.code, 0);
  assert.strictEqual(lines[1], 'check: clean (0 in use, 1 kept by the user)');
});

test('clean: refusals of --drop and --keep', async (t) => {
  const { repo, ctx } = setup(t);
  const outside = path.join(repo.root, 'outside');
  fs.mkdirSync(outside);
  const bad = created.add(ctx, { kind: 'dir', ref: outside, pid: DEAD });
  const feature = created.add(ctx, { kind: 'branch', ref: 'main', pid: DEAD });
  const live = created.makeTemp(ctx, { purpose: 'mine' });

  let r = await exitOf(ctx, ['--drop', 'c-nope-0000']);
  assert.deepStrictEqual(r, { code: 1, message: 'clean: c-nope-0000 is not a kept item. Run forgectl clean --dry-run to see the ids.' });
  r = await exitOf(ctx, ['--drop', live.id]);
  assert.strictEqual(r.message, `clean: ${live.id} is not a kept item. Run forgectl clean --dry-run to see the ids.`);
  r = await exitOf(ctx, ['--drop', feature.id]);
  assert.deepStrictEqual(r, { code: 1, message: 'clean: main is never deleted by forge.' });
  const held = path.join(repo.root, 'held');
  repo.git(['worktree', 'add', '-q', '-b', 'forge/feat/wt-held', held]);
  const tree = created.add(ctx, { kind: 'worktree', ref: held, pid: DEAD });
  const branch = created.add(ctx, { kind: 'branch', ref: 'forge/feat/wt-held', pid: DEAD });
  fs.writeFileSync(path.join(held, 'left.txt'), 'x\n');
  r = await exitOf(ctx, ['--drop', branch.id]);
  assert.deepStrictEqual(r, { code: 1, message: `clean: forge/feat/wt-held was not removed: its worktree is still there. Drop the worktree too: forgectl clean --drop ${tree.id},${branch.id}` });
  assert.ok(fs.existsSync(path.join(held, 'left.txt')) && repo.git(['branch', '--list', 'forge/feat/wt-held']) !== '');
  repo.git(['worktree', 'add', '-q', '-b', 'forge/feat/wt-own', path.join(repo.root, 'own')]);
  const alone = created.add(ctx, { kind: 'branch', ref: 'forge/feat/wt-own', pid: DEAD });
  r = await exitOf(ctx, ['--drop', alone.id]);
  assert.deepStrictEqual(r, { code: 1, message: 'clean: forge/feat/wt-own was not removed: its worktree is still there.' });
  r = await exitOf(ctx, ['--drop', bad.id]);
  assert.strictEqual(r.code, 1);
  assert.match(r.message, /^clean: .*outside is never deleted by forge\.$/);
  r = await exitOf(ctx, ['--keep', 'u-ffffff', '--reason', 'x']);
  assert.deepStrictEqual(r, { code: 1, message: 'clean: u-ffffff is not a kept item. Run forgectl clean --dry-run to see the ids.' });
  assert.ok(fs.existsSync(outside) && fs.existsSync(live.path));
  assert.strictEqual(repo.git(['branch', '--list', 'main']).includes('main'), true);
});

test('clean: outside a repository only --machine works', async (t) => {
  const { repo, ctx, lines } = setup(t);
  created.makeTemp(ctx, { purpose: 'x' });
  const plain = fs.mkdtempSync(path.join(repo.root, 'plain-'));
  const out = [];
  const outside = ctxFor(plain, { env: ctx.env, stream: { write(text) { out.push(String(text).trim()); return true; } } });
  assert.strictEqual(outside.repo, null);
  assert.deepStrictEqual(await exitOf(outside, []), { code: 3, message: 'forgectl: not inside a git repository' });
  assert.strictEqual((await exitOf(outside, ['--machine'])).code, 0);
  assert.strictEqual(out[0], 'clean: 1 repo known on this machine');
  assert.match(out[1], /temp \d+ B {2}features: none$/);
  assert.strictEqual(out[2], 'next: run forgectl clean inside each listed repo');
  assert.deepStrictEqual(lines, []);
});

test('clean: never git clean', { skip: !POSIX }, (t) => {
  const { repo, ctx, bin, env } = setup(t, { arm: true });
  toFinish(ctx, repo);
  const wt = path.join(ctx.tempRoot, 'wt', 'T-001');
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  created.add(ctx, { kind: 'worktree', ref: wt, scope: 'feature' });
  created.add(ctx, { kind: 'branch', ref: 'forge/feat/T-001', scope: 'feature' });
  repo.git(['worktree', 'add', '-q', '-b', 'forge/feat/T-001', wt]);
  created.makeTemp(ctx, { purpose: 'clone', scope: 'feature' });
  repo.write('untracked-user-file.txt', 'mine');
  repo.git(['stash', 'push', '-q', '--include-untracked', '-m', 'user stash']);
  repo.write('untracked-user-file.txt', 'mine again');

  const realGit = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const log = path.join(repo.root, 'git.log');
  fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$*" >> "${log}"\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  touchAlive(repo);
  const childEnv = Object.assign({}, process.env, env, { PATH: bin });
  const run = spawnSync(process.execPath, [path.join(SCRIPTS, 'cli.js'), 'clean'], { cwd: repo.top, env: childEnv, encoding: 'utf8' });
  assert.strictEqual(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /^clean: feature feat, phase finish\nremoved 3: 1 worktree, 1 branch, 1 temp folder\n/m);
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => (/ -C \S+ (\S+)/.exec(line) || [null, line.split(' ')[0]])[1]);
  assert.ok(calls.includes('worktree') && calls.includes('branch'), calls.join(' '));
  for (const banned of ['clean', 'stash', 'gc', 'push', 'fetch', 'pull', 'reset', 'checkout']) {
    assert.ok(!calls.includes(banned), `git ${banned} was called`);
  }
  assert.strictEqual(fs.readFileSync(path.join(repo.top, 'untracked-user-file.txt'), 'utf8'), 'mine again');
  assert.match(repo.git(['stash', 'list']), /user stash/);
  assert.strictEqual(fs.existsSync(wt), false);
  const events = store.events(ctx, { type: ['clean.ran', 'cmd.run'] });
  assert.deepStrictEqual(events.map((event) => event.type), ['clean.ran']);
});

test('clean: --machine runs with hooks down and with a damaged ledger; the other modes are refused', (t) => {
  const { repo, ctx, env } = setup(t, { arm: true });
  const childEnv = Object.assign({}, process.env, env, { PATH: process.env.PATH });
  const cli = (...args) => spawnSync(process.execPath, [path.join(SCRIPTS, 'cli.js'), 'clean', ...args], { cwd: repo.top, env: childEnv, encoding: 'utf8' });
  fs.rmSync(touchAlive(repo), { force: true });
  const machine = cli('--machine');
  assert.strictEqual(machine.status, 0, machine.stdout + machine.stderr);
  assert.match(machine.stdout, /^clean: \d+ repos? known on this machine/m);
  const check = cli('--check');
  assert.strictEqual(check.status, 3, check.stdout + check.stderr);
  assert.match(check.stdout + check.stderr, /forgectl: forge hooks are not running: run \/forge:doctor/);
  touchAlive(repo);
  fs.writeFileSync(ctx.feature.paths.ledger, '{broken\n' + fs.readFileSync(ctx.feature.paths.ledger, 'utf8'));
  assert.strictEqual(cli('--machine').status, 0);
  const damaged = cli('--check');
  assert.strictEqual(damaged.status, 1, damaged.stdout + damaged.stderr);
  assert.match(damaged.stdout + damaged.stderr, /forgectl: .*(damaged|broken|ledger)/i);
});

test('no-push scan: the scripts of this group never start a push, a prune or gh', () => {
  const files = ['lib/created.js', 'lib/cleaner.js', 'lib/findings.js', 'commands/clean.js', 'doctor/leftovers.js'];
  for (const file of files) {
    const text = fs.readFileSync(path.join(SCRIPTS, file), 'utf8');
    assert.ok(!/['"`](push|fetch|pull|gc|stash)['"`]/.test(text), file + ' names a banned git command');
    assert.ok(!/['"`]clean['"`]\s*[,\]]/.test(text.replace(/name: 'clean',/, '')), file + ' may run git clean');
    assert.ok(!/system['"`],\s*['"`]prune|volume['"`],\s*['"`]prune|image['"`],\s*['"`]prune/.test(text), file + ' may run a docker prune');
    assert.ok(!/run\(\s*['"`]gh['"`]/.test(text), file + ' starts gh');
  }
});

test('clean: manualSteps lists git commands only when the sandbox stopped a worktree or a branch', () => {
  const eperm = 'error: failed to delete \'.git/worktrees/agent-1\': Operation not permitted';
  const wt = { entry: { kind: 'worktree', ref: '/r/.claude/worktrees/agent-1' }, reason: eperm };
  const br = { entry: { kind: 'branch', ref: 'worktree-agent-1' }, reason: 'error: cannot delete branch used by worktree' };
  const dir = { entry: { kind: 'dir', ref: '/t/x' }, reason: 'EPERM' };
  assert.deepStrictEqual(clean.manualSteps('/r', [wt, br, dir]), [
    "git -C '/r' worktree remove --force '/r/.claude/worktrees/agent-1'",
    "git -C '/r' worktree prune",
    "git -C '/r' branch -D 'worktree-agent-1'",
  ]);
  assert.deepStrictEqual(clean.manualSteps("/it's", [{ entry: br.entry, reason: 'Permission denied' }]), [
    "git -C '/it'\\''s' worktree prune",
    "git -C '/it'\\''s' branch -D 'worktree-agent-1'",
  ]);
  assert.deepStrictEqual(clean.manualSteps('/r', [br]), [], 'no EPERM: no commands');
  assert.deepStrictEqual(clean.manualSteps('/r', [dir]), [], 'only worktrees and branches');
  assert.deepStrictEqual(clean.manualSteps('/r', []), []);
});

test('clean: --drop that fails with EPERM prints the git commands in one block', async (t) => {
  const { ctx, lines } = setup(t);
  const cleaner = require('../scripts/lib/cleaner');
  const realPlan = cleaner.plan;
  const realApply = cleaner.apply;
  t.after(() => {
    cleaner.plan = realPlan;
    cleaner.apply = realApply;
  });
  const old = { entry: { id: 'c-old', kind: 'branch', ref: 'forge/feat/T-9' }, reason: 'not merged', ask: true, decided: false };
  const wtRef = path.join(ctx.repo.top, '.claude', 'worktrees', 'agent-1');
  const view = { phase: 'build', keep: [old], unknown: [], wait: [], images: [], notKept: [], refused: [], foreignWorktrees: 0, records: [], named: ['c-wt', 'c-br'], blocked: { items: [], records: false } };
  cleaner.plan = () => view;
  cleaner.apply = async () => ({
    removed: [], bytes: 0, notes: [],
    kept: [old,
      { entry: { id: 'c-wt', kind: 'worktree', ref: wtRef }, reason: "error: failed to delete '.git/worktrees/agent-1': Operation not permitted", ask: true, decided: false },
      { entry: { id: 'c-br', kind: 'branch', ref: 'worktree-agent-1' }, reason: "error: cannot delete branch 'worktree-agent-1' used by worktree", ask: true, decided: false }],
  });
  const r = await exitOf(ctx, ['--drop', 'c-wt,c-br']);
  assert.strictEqual(r.code, 1);
  const at = lines.indexOf('the sandbox stopped git (operation not permitted). Run these commands yourself, in a terminal outside Claude Code:');
  assert.ok(at > 0, lines.join('\n'));
  const top = "'" + ctx.repo.top + "'";
  assert.deepStrictEqual(lines.slice(at + 1, at + 4), [
    `  git -C ${top} worktree remove --force '${wtRef}'`,
    `  git -C ${top} worktree prune`,
    `  git -C ${top} branch -D 'worktree-agent-1'`,
  ]);
  assert.match(lines[at + 4], /^then: forgectl clean --check\./);
  assert.ok(!lines.join('\n').includes('forge/feat/T-9\''), 'an item kept before the run is not in the block');
});
