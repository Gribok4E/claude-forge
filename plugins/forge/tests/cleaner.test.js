'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, approveFixture, ctxFor, envFor, isolateGit } = require('./helpers/store');
const created = require('../scripts/lib/created');
const cleaner = require('../scripts/lib/cleaner');
const leftovers = require('../scripts/doctor/leftovers');

isolateGit();
const POSIX = process.platform !== 'win32';
/** The pid of a process that has ended. Each test takes a fresh one: Windows soon gives an old pid to a new process. */
let DEAD = spawnSync(process.execPath, ['-e', '']).pid;

function setup(t, options) {
  DEAD = spawnSync(process.execPath, ['-e', '']).pid;
  const opts = options || {};
  const repo = makeRepo({ files: { 'a.txt': 'a\n', '.gitignore': 'bin/\n.dev/\n' } });
  const bin = path.join(repo.root, 'fake-bin');
  fs.mkdirSync(bin);
  const env = envFor(repo, { PATH: bin, HOME: path.join(repo.root, 'home') });
  const ctx = opts.arm ? armFixture(repo, { tier: 'S', ctx: { env } }) : ctxFor(repo, { env });
  t.after(() => {
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
    repo.cleanup();
  });
  return { repo, ctx, env, bin };
}

function toFinish(ctx, repo) {
  repo.write('docs/feat/spec.md', '# spec\n');
  repo.commit('spec');
  approveFixture(ctx, 'spec', ['docs/feat/spec.md']);
  ctx.append('verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: ctx.live.tree() });
  ctx.reload();
  assert.strictEqual(ctx.state().phase, 'finish');
}

function addWorktree(repo, ctx, name) {
  const dir = path.join(ctx.tempRoot, 'wt', name);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const branch = 'forge/feat/' + name;
  created.add(ctx, { kind: 'worktree', ref: dir, pid: DEAD, meta: { branch } });
  repo.git(['worktree', 'add', '-q', '-b', branch, dir]);
  return { dir, branch };
}

function idsOf(list) {
  return list.map((item) => (item.entry ? item.entry.id : item.id)).sort();
}

test('cleaner: path check', async (t) => {
  const { repo, ctx } = setup(t);
  const outside = path.join(repo.root, 'outside');
  fs.mkdirSync(path.join(outside, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'sub', 'keep.txt'), 'precious');
  fs.mkdirSync(ctx.tempRoot, { recursive: true });
  const inside = created.makeTemp(ctx, { purpose: 'ok', pid: DEAD });
  const a = created.add(ctx, { kind: 'dir', ref: outside, pid: DEAD });
  const b = created.add(ctx, { kind: 'dir', ref: repo.top, pid: DEAD });
  const root = created.add(ctx, { kind: 'dir', ref: ctx.tempRoot, pid: DEAD });
  const ledger = created.add(ctx, { kind: 'file', ref: path.join(ctx.controlRoot, 'registry.json'), pid: DEAD });
  fs.writeFileSync(path.join(ctx.controlRoot, 'registry.json'), '{"v":1,"branches":{}}\n');
  const expected = [a.id, b.id, root.id, ledger.id];
  let viaLink = null;
  let link = null;
  if (POSIX) {
    fs.symlinkSync(outside, path.join(ctx.tempRoot, 'link'), 'dir');
    viaLink = created.add(ctx, { kind: 'dir', ref: path.join(ctx.tempRoot, 'link', 'sub'), pid: DEAD });
    link = created.add(ctx, { kind: 'dir', ref: path.join(ctx.tempRoot, 'link'), pid: DEAD });
    expected.push(viaLink.id);
  }
  const plan = cleaner.plan(ctx);
  assert.deepStrictEqual(idsOf(plan.keep), expected.slice().sort());
  assert.ok(plan.keep.every((item) => item.never && item.ask));
  const done = await cleaner.apply(ctx, plan);
  assert.ok(fs.existsSync(path.join(outside, 'sub', 'keep.txt')), 'the outside file must survive');
  assert.ok(fs.existsSync(path.join(repo.top, 'a.txt')));
  assert.ok(fs.existsSync(path.join(ctx.controlRoot, 'registry.json')));
  assert.strictEqual(fs.existsSync(inside.path), false);
  if (POSIX) assert.strictEqual(fs.existsSync(path.join(ctx.tempRoot, 'link')), false, 'the link itself is unlinked');
  assert.strictEqual(done.removed.length, POSIX ? 2 : 1);
  assert.ok(link === null || done.removed.some((item) => item.id === link.id));

  const forced = cleaner.plan(ctx, { drop: [a.id] });
  assert.deepStrictEqual(forced.refused.map((item) => item.id), [a.id]);
  assert.strictEqual(forced.remove.length, 0);
  assert.deepStrictEqual(created.remove(ctx, outside, { force: true }).removed, false);
  assert.ok(fs.existsSync(path.join(outside, 'sub', 'keep.txt')));
});

test('cleaner: an ignored folder inside the repo goes only when it was recorded as ignored', async (t) => {
  const { repo, ctx } = setup(t);
  repo.write('.dev/logs/x.log', 'log');
  repo.write('bin/out.dll', 'bin');
  repo.write('plain/file.txt', 'not ignored');
  const dev = created.add(ctx, { kind: 'dev-folder', ref: path.join(repo.top, '.dev'), pid: DEAD, meta: { ignored: true } });
  const bin = created.add(ctx, { kind: 'dir', ref: path.join(repo.top, 'bin'), pid: DEAD });
  const plain = created.add(ctx, { kind: 'dir', ref: path.join(repo.top, 'plain'), pid: DEAD, meta: { ignored: true } });
  const tracked = created.add(ctx, { kind: 'file', ref: path.join(repo.top, 'a.txt'), pid: DEAD, meta: { ignored: true } });
  const plan = cleaner.plan(ctx);
  assert.deepStrictEqual(plan.remove.map((entry) => entry.id), [dev.id]);
  assert.deepStrictEqual(idsOf(plan.keep), [bin.id, plain.id, tracked.id].sort());
  await cleaner.apply(ctx, plan);
  assert.strictEqual(fs.existsSync(path.join(repo.top, '.dev')), false);
  assert.ok(fs.existsSync(path.join(repo.top, 'bin', 'out.dll')));
  assert.ok(fs.existsSync(path.join(repo.top, 'plain', 'file.txt')));
  assert.ok(fs.existsSync(path.join(repo.top, 'a.txt')));
});

test('cleaner: --drop takes every id of the kept list, also the branch of a dropped worktree', async (t) => {
  const { repo, ctx } = setup(t);
  for (const name of ['T-001', 'T-002']) {
    const wt = addWorktree(repo, ctx, name);
    created.add(ctx, { kind: 'branch', ref: wt.branch, pid: DEAD });
    fs.writeFileSync(path.join(wt.dir, 'new.txt'), 'work');
  }
  const ids = idsOf(cleaner.plan(ctx).keep);
  assert.strictEqual(ids.length, 4);
  const forced = cleaner.plan(ctx, { drop: ids });
  assert.deepStrictEqual(forced.notKept, []);
  assert.deepStrictEqual(forced.refused, []);
  assert.deepStrictEqual(idsOf(forced.remove), ids);
  const done = await cleaner.apply(ctx, forced);
  assert.strictEqual(done.removed.length, 4);
  assert.deepStrictEqual(created.list(ctx), []);
});

test('cleaner: worktree dirty', async (t) => {
  const { repo, ctx } = setup(t);
  const clean = addWorktree(repo, ctx, 'T-001');
  const untracked = addWorktree(repo, ctx, 'T-002');
  const modified = addWorktree(repo, ctx, 'T-003');
  fs.mkdirSync(path.join(clean.dir, 'bin'));
  fs.writeFileSync(path.join(clean.dir, 'bin', 'out.dll'), 'build output');
  fs.writeFileSync(path.join(untracked.dir, 'new.txt'), 'work');
  fs.writeFileSync(path.join(modified.dir, 'a.txt'), 'changed\n');
  const plan = cleaner.plan(ctx);
  assert.deepStrictEqual(plan.remove.map((entry) => entry.ref), [clean.dir]);
  assert.deepStrictEqual(plan.keep.map((item) => item.reason), ['has modified or untracked files', 'has modified or untracked files']);
  const done = await cleaner.apply(ctx, plan);
  assert.strictEqual(done.removed.length, 1);
  assert.ok(done.removed[0].bytes > 0);
  assert.strictEqual(fs.existsSync(clean.dir), false);
  assert.ok(fs.existsSync(path.join(untracked.dir, 'new.txt')), 'a dirty worktree is never removed without --drop');
  assert.ok(fs.existsSync(modified.dir));

  const ids = cleaner.plan(ctx).keep.map((item) => item.entry.id);
  const forced = cleaner.plan(ctx, { drop: ids });
  assert.strictEqual(forced.remove.length, 2);
  await cleaner.apply(ctx, forced);
  assert.strictEqual(fs.existsSync(untracked.dir), false);
  assert.strictEqual(fs.existsSync(modified.dir), false);
  assert.deepStrictEqual(created.list(ctx), []);
});

test('cleaner: branch merged by cherry-pick', async (t) => {
  const { repo, ctx } = setup(t);
  repo.git(['checkout', '-q', '-b', 'forge/feat/T-001']);
  repo.write('one.txt', 'one\n');
  const picked = repo.commit('task one');
  repo.git(['checkout', '-q', 'main']);
  repo.git(['checkout', '-q', '-b', 'forge/feat/T-002']);
  repo.write('two.txt', 'two\n');
  repo.commit('task two');
  repo.git(['checkout', '-q', 'main']);
  repo.write('other.txt', 'other\n');
  repo.commit('main moves');
  repo.git(['cherry-pick', picked]);
  repo.git(['branch', 'forge/feat/T-003']);
  for (const n of ['1', '2', '3']) created.add(ctx, { kind: 'branch', ref: 'forge/feat/T-00' + n, pid: DEAD });
  const feature = created.add(ctx, { kind: 'branch', ref: 'main', pid: DEAD });
  const odd = created.add(ctx, { kind: 'branch', ref: 'release/1.0', pid: DEAD });
  const plan = cleaner.plan(ctx);
  assert.deepStrictEqual(plan.remove.map((entry) => entry.ref).sort(), ['forge/feat/T-001', 'forge/feat/T-003']);
  const kept = plan.keep.find((item) => item.entry.ref === 'forge/feat/T-002');
  assert.strictEqual(kept.reason, 'not merged (1 commit)');
  assert.ok(plan.keep.find((item) => item.entry.id === feature.id).never);
  assert.ok(plan.keep.find((item) => item.entry.id === odd.id).never);
  await cleaner.apply(ctx, plan);
  const left = repo.git(['branch', '--format=%(refname:short)']).split('\n').sort();
  assert.deepStrictEqual(left, ['forge/feat/T-002', 'main']);

  assert.deepStrictEqual(cleaner.plan(ctx, { drop: [feature.id] }).refused.map((item) => item.ref), ['main']);
  await cleaner.apply(ctx, cleaner.plan(ctx, { drop: [kept.entry.id] }));
  assert.strictEqual(repo.git(['branch', '--list', 'forge/*']), '');
});

test('cleaner: a worktree that gets dirty after the plan is kept by git itself', async (t) => {
  const { repo, ctx } = setup(t);
  const wt = addWorktree(repo, ctx, 'T-001');
  const plan = cleaner.plan(ctx);
  assert.strictEqual(plan.remove.length, 1);
  fs.writeFileSync(path.join(wt.dir, 'late.txt'), 'work that came late');
  const done = await cleaner.apply(ctx, plan);
  assert.strictEqual(done.removed.length, 0);
  assert.strictEqual(done.kept.length, 1);
  assert.ok(fs.existsSync(path.join(wt.dir, 'late.txt')), 'forge never forces a removal the user did not ask for');
  assert.strictEqual(created.list(ctx).length, 1);
});

test('cleaner: a branch waits for its kept worktree and goes with it', async (t) => {
  const { repo, ctx } = setup(t);
  const wt = addWorktree(repo, ctx, 'T-001');
  created.add(ctx, { kind: 'branch', ref: wt.branch, pid: DEAD });
  fs.writeFileSync(path.join(wt.dir, 'new.txt'), 'work');
  const first = cleaner.plan(ctx);
  assert.deepStrictEqual(first.keep.map((item) => item.reason), ['has modified or untracked files', 'its worktree is still there']);
  fs.rmSync(path.join(wt.dir, 'new.txt'));
  const done = await cleaner.apply(ctx, cleaner.plan(ctx));
  assert.strictEqual(done.removed.length, 2);
  assert.strictEqual(repo.git(['branch', '--list', 'forge/*']), '');
});

test('cleaner: owner alive', async (t) => {
  const { ctx } = setup(t);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => child.kill());
  const live = created.makeTemp(ctx, { purpose: 'live' });
  const dead = created.makeTemp(ctx, { purpose: 'dead' });
  const lines = fs.readFileSync(path.join(ctx.controlRoot, 'created.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  lines[0].pid = child.pid;
  lines[1].pid = DEAD;
  fs.writeFileSync(path.join(ctx.controlRoot, 'created.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  const plan = cleaner.plan(ctx);
  assert.deepStrictEqual(plan.wait.map((item) => [item.entry.id, item.reason]), [[live.id, `in use by pid ${child.pid}`]]);
  assert.deepStrictEqual(plan.remove.map((entry) => entry.id), [dead.id]);
  await cleaner.apply(ctx, plan);
  assert.ok(fs.existsSync(live.path));
  assert.strictEqual(fs.existsSync(dead.path), false);
  assert.strictEqual(cleaner.check(ctx).ok, true, 'an entry in use is not a leftover');
});

test('cleaner: phase', async (t) => {
  const { repo, ctx } = setup(t, { arm: true });
  const made = created.makeTemp(ctx, { purpose: 'held', scope: 'feature' });
  assert.strictEqual(created.list(ctx)[0].feature, 'feat');
  const before = cleaner.plan(ctx);
  assert.strictEqual(before.phase, 'discover');
  assert.deepStrictEqual(before.wait.map((item) => item.reason), ['in use until phase finish']);
  assert.strictEqual((await cleaner.apply(ctx, before)).removed.length, 0);
  assert.ok(fs.existsSync(made.path));
  assert.strictEqual(cleaner.check(ctx).ok, true);

  toFinish(ctx, repo);
  assert.strictEqual(cleaner.check(ctx).ok, false);
  const after = cleaner.plan(ctx);
  assert.deepStrictEqual(after.remove.map((entry) => entry.id), [made.id]);
  await cleaner.apply(ctx, after);
  assert.strictEqual(fs.existsSync(made.path), false);
  const event = require('../scripts/lib/store').lastEvent(ctx, 'clean.ran');
  assert.deepStrictEqual(Object.keys(event.data), ['removed', 'kept', 'unknown', 'bytes', 'check']);
  assert.strictEqual(event.data.removed, 1);
  assert.strictEqual(event.data.check, false);
});

test('cleaner: unknown', async (t) => {
  const { repo, ctx } = setup(t);
  const known = created.makeTemp(ctx, { purpose: 'known' });
  const nested = path.join(ctx.tempRoot, 'wt', 'T-001');
  created.add(ctx, { kind: 'dir', ref: nested });
  fs.mkdirSync(nested, { recursive: true });
  const extra = path.join(ctx.tempRoot, 'x');
  const sibling = path.join(ctx.tempRoot, 'wt', 'stray');
  fs.mkdirSync(extra);
  fs.mkdirSync(sibling);
  fs.mkdirSync(path.join(ctx.tempRoot, 'logs'));
  repo.git(['branch', 'forge/x/T-9']);
  repo.git(['branch', 'forge/mine']);
  const first = cleaner.scanUnknown(ctx);
  assert.deepStrictEqual(first.map((entry) => [entry.kind, entry.ref]).sort(), [['branch', 'forge/x/T-9'], ['dir', extra], ['dir', sibling]].sort());
  assert.ok(first.every((entry) => /^u-[0-9a-f]{6}$/.test(entry.id)));
  assert.deepStrictEqual(idsOf(cleaner.plan(ctx).unknown), idsOf(first));
  const done = await cleaner.apply(ctx, cleaner.plan(ctx));
  assert.strictEqual(done.removed.length, 0, 'entries of this process are in use');
  assert.ok(fs.existsSync(extra) && fs.existsSync(sibling) && fs.existsSync(known.path));
  assert.ok(repo.git(['branch', '--list', 'forge/x/T-9']).includes('forge/x/T-9'));
  assert.strictEqual(cleaner.check(ctx).leftovers.length, 3);

  const branch = first.find((entry) => entry.kind === 'branch');
  const folder = first.find((entry) => entry.ref === extra);
  created.keep(ctx, branch.id, 'user: demo');
  await cleaner.apply(ctx, cleaner.plan(ctx, { drop: [folder.id] }));
  assert.strictEqual(fs.existsSync(extra), false);
  const left = cleaner.check(ctx).leftovers;
  assert.deepStrictEqual(left.map((item) => item.ref), [sibling]);
  assert.deepStrictEqual(cleaner.plan(ctx, { drop: ['u-000000'] }).notKept, ['u-000000']);
});

test('cleaner: an entry whose thing never came to exist is marked removed', async (t) => {
  const { ctx } = setup(t);
  created.add(ctx, { kind: 'dir', ref: path.join(ctx.tempRoot, 'never-made'), pid: DEAD });
  created.add(ctx, { kind: 'branch', ref: 'forge/feat/T-404', pid: DEAD });
  created.add(ctx, { kind: 'worktree', ref: path.join(ctx.tempRoot, 'wt', 'T-404'), pid: DEAD });
  created.add(ctx, { kind: 'process', ref: DEAD, pid: DEAD });
  const plan = cleaner.plan(ctx);
  assert.strictEqual(plan.gone.length, 4);
  assert.strictEqual(cleaner.check(ctx).ok, true);
  await cleaner.apply(ctx, plan);
  assert.deepStrictEqual(created.list(ctx), []);
  assert.ok(created.list(ctx, { live: false }).every((entry) => entry.how === 'missing'));
});

function fakeDocker(bin, log) {
  const script = [
    '#!/bin/sh',
    `echo "$*" >> "${log}"`,
    'case "$1 $2" in',
    '  "version --format") echo 29.0.0 ;;',
    '  "ps -aq") case "$*" in *project=forge-new*) echo c1; echo c2 ;; *project=oldproj*) echo c3 ;; esac ;;',
    '  "network ls") case "$*" in *project=forge-new*) echo n1 ;; esac ;;',
    '  "volume ls") case "$*" in *project=forge-new*) echo v1 ;; *project=oldproj*) echo v9 ;; *--format*) echo forge-stray ;; esac ;;',
    '  "ps -a") echo forge-new; echo other-app ;;',
    '  "image inspect") echo 1600000000 ;;',
    'esac',
    'exit 0',
  ].join('\n');
  fs.writeFileSync(path.join(bin, 'docker'), script + '\n', { mode: 0o755 });
}

test('cleaner: compose', { skip: !POSIX }, async (t) => {
  const { repo, ctx, bin } = setup(t);
  const log = path.join(repo.root, 'docker.log');
  created.add(ctx, { kind: 'compose-project', name: 'forge-new', pid: DEAD });
  created.add(ctx, { kind: 'compose', ref: 'oldproj', pid: DEAD, meta: { preexisting: true } });
  const image = created.add(ctx, { kind: 'image', ref: 'example.invalid/db:1', pid: DEAD });

  const off = cleaner.plan(ctx);
  assert.strictEqual(off.docker, 'off');
  assert.deepStrictEqual(off.keep.map((item) => item.reason), ['not checked (Docker is not running)', 'not checked (Docker is not running)']);
  assert.strictEqual(cleaner.check(ctx).ok, false);
  assert.strictEqual(cleaner.plan(ctx, { docker: false }).docker, 'skipped');

  fakeDocker(bin, log);
  const plan = cleaner.plan(ctx);
  assert.strictEqual(plan.docker, 'ok');
  assert.strictEqual(plan.remove.length, 2);
  assert.deepStrictEqual(plan.images, [{ id: image.id, ref: 'example.invalid/db:1', bytes: 1600000000, reason: 'ask the user', kept: false }]);
  assert.deepStrictEqual(plan.unknown.map((entry) => [entry.kind, entry.ref]), [['compose', 'forge-stray']]);
  fs.writeFileSync(log, '');
  const done = await cleaner.apply(ctx, plan);
  const calls = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.ok(calls.includes('rm -f c1 c2'));
  assert.ok(calls.includes('network rm n1'));
  assert.ok(calls.includes('volume rm v1'));
  assert.ok(calls.includes('rm -f c3'));
  assert.ok(!calls.some((line) => line.includes('v9') && line.startsWith('volume rm')), 'volumes of a pre-existing project stay');
  assert.ok(!calls.some((line) => /prune|rmi/.test(line)), calls.join(' | '));
  const removals = calls.filter((line) => /^(rm|network rm|volume rm)\b/.test(line));
  assert.strictEqual(removals.length, 4, 'only objects found by the project label are removed');
  assert.strictEqual(done.removed.find((item) => item.kind === 'compose' && item.volumes === 1).keptVolumes, 0);
  assert.deepStrictEqual(created.list(ctx).map((entry) => entry.kind), ['image']);

  fs.writeFileSync(log, '');
  await cleaner.apply(ctx, cleaner.plan(ctx, { images: true }));
  assert.ok(fs.readFileSync(log, 'utf8').split('\n').includes('rmi example.invalid/db:1'));
  assert.deepStrictEqual(created.list(ctx), []);
});

test('cleaner: process entries are killed only with the recorded start time', { skip: !POSIX }, async (t) => {
  const { ctx } = setup(t);
  const start = () => spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', detached: true });
  const mine = start();
  const reused = start();
  const unknown = start();
  t.after(() => [mine, reused, unknown].forEach((child) => child.kill('SIGKILL')));
  const a = created.add(ctx, { kind: 'process', ref: mine.pid, pid: DEAD, meta: { startedAt: created.startedAt(mine.pid) } });
  created.add(ctx, { kind: 'process', ref: reused.pid, pid: DEAD, meta: { startedAt: 'Mon Jan  1 00:00:00 2001' } });
  const c = created.add(ctx, { kind: 'process', ref: unknown.pid, pid: DEAD });
  const plan = cleaner.plan(ctx);
  assert.deepStrictEqual(plan.remove.map((entry) => entry.id), [a.id]);
  assert.strictEqual(plan.gone.length, 1);
  assert.deepStrictEqual(plan.keep.map((item) => item.entry.id), [c.id]);
  const exited = new Promise((resolve) => mine.on('exit', resolve));
  await cleaner.apply(ctx, plan);
  await exited;
  assert.strictEqual(reused.exitCode, null);
  assert.strictEqual(reused.signalCode, null, 'a pid with another start time is never killed');
  assert.strictEqual(unknown.signalCode, null);
});

test('cleaner: check and shrink', async (t) => {
  const { repo, ctx } = setup(t, { arm: true });
  const outside = path.join(repo.root, 'outside');
  fs.mkdirSync(outside);
  const bad = created.add(ctx, { kind: 'dir', ref: outside, scope: 'feature' });
  const temp = created.makeTemp(ctx, { purpose: 'report', scope: 'feature' });
  toFinish(ctx, repo);
  await cleaner.apply(ctx, cleaner.plan(ctx));
  let found = cleaner.check(ctx);
  assert.strictEqual(found.ok, false);
  assert.deepStrictEqual(found.leftovers.map((item) => [item.id, item.kind, item.ref]), [[bad.id, 'dir', outside]]);
  created.keep(ctx, bad.id, 'user: I need it');
  found = cleaner.check(ctx);
  assert.deepStrictEqual(found, { ok: true, leftovers: [] });
  assert.strictEqual(fs.existsSync(temp.path), false);

  assert.throws(() => cleaner.shrink(ctx), { code: 'ESTATE' });
  assert.ok(fs.existsSync(ctx.feature.paths.created), 'a refused shrink removes nothing');
  approveFixture(ctx, 'finish', { 'docs/feat/spec.md': 'sha256:x' });
  ctx.reload();
  fs.writeFileSync(path.join(ctx.feature.dir, 'pr.md'), 'title\n\nbody\n');
  fs.mkdirSync(path.join(ctx.feature.dir, 'evidence'), { recursive: true });
  fs.writeFileSync(path.join(ctx.feature.dir, 'evidence', 'r-1.log'), 'x'.repeat(5000));
  const copy = path.join(ctx.feature.paths.approved, 'spec', 'docs', 'feat', 'spec.md');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, '# spec\n');
  fs.writeFileSync(ctx.feature.paths.baseline, '{}\n');
  fs.writeFileSync(path.join(ctx.feature.dir, 'acrows.json'), '{"v":1,"tree":"t","rows":[]}\n');
  const shrunk = cleaner.shrink(ctx);
  assert.ok(shrunk.bytes >= 5000, 'bytes ' + shrunk.bytes);
  assert.deepStrictEqual(fs.readdirSync(ctx.feature.dir).filter((name) => name !== 'lock').sort(), ['acrows.json', 'approved', 'baseline.json', 'control.json', 'ledger.jsonl', 'pr.md']);
  assert.strictEqual(require('../scripts/lib/approved').text(ctx, 'spec', 'docs/feat/spec.md'), '# spec\n', 'a later /forge:fix still reads the approved copies');
  assert.deepStrictEqual(fs.readdirSync(ctx.controlRoot).filter((name) => name.startsWith('.kept-')), []);
  const carried = created.list(ctx);
  assert.deepStrictEqual(carried.map((entry) => [entry.ref, entry.kept, entry.meta.feature]), [[outside, true, 'feat']]);
  assert.strictEqual(cleaner.check(ctx).ok, true);
  assert.ok(fs.existsSync(outside));
});

test('cleaner: shrink leaves a worktree and a branch that the user keeps, and removes the others', async (t) => {
  const { repo, ctx } = setup(t, { arm: true });
  const kept = addWorktree(repo, ctx, 'T-001');
  const lone = addWorktree(repo, ctx, 'T-002');
  const loose = addWorktree(repo, ctx, 'T-003');
  for (const item of [kept, lone, loose]) created.add(ctx, { kind: 'branch', ref: item.branch, pid: DEAD });
  fs.rmSync(lone.dir, { recursive: true });
  repo.git(['worktree', 'prune']);
  const idOf = (ref) => created.list(ctx).find((entry) => entry.ref === ref).id;
  for (const ref of [kept.dir, kept.branch, lone.branch]) created.keep(ctx, idOf(ref), 'for the review');
  toFinish(ctx, repo);
  approveFixture(ctx, 'finish', { 'docs/feat/spec.md': 'sha256:x' });
  ctx.reload();
  cleaner.shrink(ctx);
  const branches = repo.git(['branch', '--list', 'forge/feat/*', '--format=%(refname:short)']).trim().split('\n').sort();
  assert.deepStrictEqual(branches, [kept.branch, lone.branch]);
  assert.strictEqual(fs.existsSync(kept.dir), true);
  assert.strictEqual(fs.existsSync(loose.dir), false);
  assert.deepStrictEqual(created.list(ctx).map((entry) => [entry.ref, entry.kept]).sort(), [[kept.dir, true], [kept.branch, true], [lone.branch, true]].sort());
  assert.strictEqual(cleaner.check(ctx).ok, true);
});

test('cleaner: the control folder of a finished feature goes when its branch is gone', async (t) => {
  const { repo, ctx } = setup(t);
  repo.git(['checkout', '-q', '-b', 'feat-b']);
  const armed = armFixture(repo, { tier: 'S', ctx: { env: ctx.env } });
  toFinish(armed, repo);
  approveFixture(armed, 'finish', { 'docs/feat/spec.md': 'sha256:x' });
  repo.git(['checkout', '-q', 'main']);
  ctx.reload();
  assert.deepStrictEqual(cleaner.plan(ctx).doneFeatures, []);
  repo.git(['branch', '-D', 'feat-b']);
  const plan = cleaner.plan(ctx);
  assert.deepStrictEqual(plan.doneFeatures, [{ feature: 'feat', branch: 'feat-b' }]);
  assert.strictEqual(cleaner.check(ctx).ok, false);
  await cleaner.apply(ctx, plan);
  assert.strictEqual(fs.existsSync(path.join(ctx.controlRoot, 'feat')), false);
  assert.deepStrictEqual(require('../scripts/lib/store').listFeatures(ctx.repo), []);
  assert.strictEqual(cleaner.check(ctx).ok, true);
});

test('cleaner: ./dev down runs first when the stack is up', { skip: !POSIX }, async (t) => {
  const { repo, ctx } = setup(t);
  const mark = path.join(repo.root, 'down.txt');
  fs.writeFileSync(path.join(repo.top, 'dev'), `#!/bin/sh\necho "$1" > "${mark}"\n`, { mode: 0o755 });
  assert.strictEqual(cleaner.plan(ctx).launcher, false);
  repo.write('.dev/run.json', '{}');
  const plan = cleaner.plan(ctx);
  assert.strictEqual(plan.launcher, true);
  const done = await cleaner.apply(ctx, plan);
  assert.strictEqual(fs.readFileSync(mark, 'utf8').trim(), 'down');
  assert.ok(done.notes.includes('./dev down: done'));
});

test('cleaner: prunable worktree records are pruned and an empty temp root is removed', async (t) => {
  const { repo, ctx } = setup(t);
  const wt = addWorktree(repo, ctx, 'T-001');
  fs.rmSync(wt.dir, { recursive: true, force: true });
  fs.rmSync(path.join(ctx.tempRoot, 'wt'), { recursive: true, force: true });
  created.add(ctx, { kind: 'branch', ref: wt.branch, pid: DEAD });
  const plan = cleaner.plan(ctx);
  assert.strictEqual(plan.prunable, 1);
  assert.strictEqual(cleaner.check(ctx).ok, false);
  const done = await cleaner.apply(ctx, plan);
  assert.strictEqual(done.removed.length, 2);
  assert.strictEqual(repo.git(['branch', '--list', 'forge/*']), '');
  assert.strictEqual(fs.existsSync(ctx.tempRoot), false);
  assert.ok(!repo.git(['worktree', 'list', '--porcelain']).includes('T-001'));
});

test('cleaner: machine lists known repos and removes only the temp root of a repo that is gone', (t) => {
  const { repo, ctx } = setup(t);
  created.makeTemp(ctx, { purpose: 'x' });
  const hash = crypto.randomBytes(6).toString('hex');
  const goneTemp = path.join(os.tmpdir(), 'forge-' + hash);
  const victim = path.join(repo.root, 'victim');
  fs.mkdirSync(goneTemp);
  fs.mkdirSync(victim);
  fs.writeFileSync(path.join(goneTemp, 'f'), 'x'.repeat(2000));
  fs.writeFileSync(path.join(victim, 'f'), 'keep');
  t.after(() => fs.rmSync(goneTemp, { recursive: true, force: true }));
  const file = path.join(ctx.personal, 'cache', 'repos.json');
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  stored.repos.push({ hash, commonDir: path.join(repo.root, 'no-such-repo', '.git'), tempRoot: goneTemp, lastUsed: '2026-01-01' });
  stored.repos.push({ hash: 'aaaaaaaaaaaa', commonDir: path.join(repo.root, 'other-gone', '.git'), tempRoot: victim, lastUsed: '2026-01-01' });
  fs.writeFileSync(file, JSON.stringify(stored));

  const rows = cleaner.machine(ctx.personal);
  assert.deepStrictEqual(rows.map((row) => row.exists), [true, false, false]);
  assert.strictEqual(rows[0].tempRoot, ctx.tempRoot);
  assert.strictEqual(rows[1].tempBytes, 2000);
  assert.strictEqual(rows[2].tempRoot, null, 'a temp root that is not <os temp>/forge-<hash> is never used');

  assert.strictEqual(leftovers.run(ctx).status, 'warn');
  assert.match(leftovers.run(ctx).line, /temp folders of 2 removed repositories/);
  assert.match(leftovers.run(ctx).fix, /forgectl clean --machine/);

  const done = cleaner.machineClean(ctx.personal);
  assert.strictEqual(done.bytes, 2000);
  assert.strictEqual(fs.existsSync(goneTemp), false);
  assert.ok(fs.existsSync(path.join(victim, 'f')));
  assert.ok(fs.existsSync(ctx.tempRoot));
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).repos.length, 1);
  assert.deepStrictEqual(cleaner.machine(path.join(repo.root, 'no-personal')), []);
});

test('doctor leftovers: verdicts', (t) => {
  const { ctx } = setup(t);
  assert.strictEqual(leftovers.name, 'leftovers');
  assert.deepStrictEqual(leftovers.judge({ here: 0, goneRepos: 0, goneBytes: 0, otherRepos: 0 }), { status: 'ok', line: 'no leftovers', fix: '' });
  assert.match(leftovers.judge({ here: null, goneRepos: 0, goneBytes: 0, otherRepos: 2 }).line, /2 other repositories known/);
  const warn = leftovers.judge({ here: 1, goneRepos: 1, goneBytes: 3000000, otherRepos: 0 });
  assert.strictEqual(warn.status, 'warn');
  assert.strictEqual(warn.line, 'leftovers: 1 item in this repository; temp folders of 1 removed repository (3 MB)');
  assert.strictEqual(warn.fix, 'run forgectl clean --dry-run, then forgectl clean; run forgectl clean --machine');

  assert.strictEqual(leftovers.run(ctx).status, 'ok');
  fs.mkdirSync(path.join(ctx.tempRoot, 'stray'), { recursive: true });
  const found = leftovers.run(ctx);
  assert.strictEqual(found.status, 'warn');
  assert.strictEqual(found.line, 'leftovers: 1 item in this repository');
});
