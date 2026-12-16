'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWaveWorld, deadPid } = require('./fixtures/06-parallel/wave-world');
const store = require('../scripts/lib/store');
const wavestore = require('../scripts/lib/wavestore');
const wavemerge = require('../scripts/lib/wavemerge');
const wave = require('../scripts/commands/wave');

const CARDS = [
  { task: 'T-002', title: 'Part a', size: 'M', files: ['src/a/**'] },
  { task: 'T-003', title: 'Part b', size: 'M', files: ['src/b/**'] },
  { task: 'T-004', title: 'Part c', size: 'M', files: ['src/c/**'] },
];

function open(w, count) {
  const ctx = w.mainCtx();
  const cards = CARDS.slice(0, count || 3);
  const plan = { milestone: 1, width: cards.length, hot: ['**/Program.cs'], protected: ['.husky/**'], cards };
  const record = wavestore.createWave(ctx, plan, w.head(), wavestore.codeTree(ctx));
  ctx.append('wave.started', { wave: record.id, milestone: 1, base: record.base, mainTree: record.mainTree, tasks: cards.map((card) => card.task) });
  return record;
}

function merge(w) {
  const ctx = w.mainCtx();
  return wavemerge.mergeWave(ctx, wavestore.openWave(ctx));
}

async function codeOf(promise) {
  try {
    await promise;
  } catch (err) {
    return { code: err.code, message: err.message };
  }
  return { code: null, message: null };
}

function commitsOver(w, from) {
  return w.git(w.repo.top, ['log', '--format=%s', `${from}..HEAD`]).split(/\r?\n/).filter(Boolean);
}

function tempWorktrees(w) {
  return w.git(w.repo.top, ['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length;
}

test('wavemerge: 3 tasks, one conflict -> 2 merged, conflict kept, feature branch fast-forwarded, dirty docs file untouched', async (t) => {
  const w = makeWaveWorld(t);
  open(w);
  const a = w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n', 'shared/money.txt': 'from a\n' });
  const b = w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n', 'shared/money.txt': 'from b\n' });
  const c = w.builder('T-004', 'cccc3333', { 'src/c/three.txt': 'three\n' });
  w.repo.write('docs/feat/notes.md', 'my notes\n');
  const r = await merge(w);
  assert.deepStrictEqual([r.state, r.result, r.merged, r.notMerged], ['failed', 'conflict', ['T-002', 'T-004'], { 'T-003': 'conflict' }]);
  assert.strictEqual(r.why['T-003'], 'cherry-pick conflict');
  assert.strictEqual(r.test.status, 'green');
  assert.strictEqual(r.bisectRounds, 0);
  assert.strictEqual(w.head(), r.head);
  assert.notStrictEqual(r.head, w.start);
  assert.deepStrictEqual(commitsOver(w, w.start), ['T-004: work 1 of 1', 'T-002: work 1 of 1']);
  assert.strictEqual(w.repo.read('src/a/one.txt'), 'one\n');
  assert.strictEqual(w.repo.read('shared/money.txt'), 'from a\n');
  assert.strictEqual(w.repo.read('src/c/three.txt'), 'three\n');
  assert.ok(!fs.existsSync(path.join(w.repo.top, 'src', 'b', 'two.txt')));
  assert.strictEqual(w.repo.read('docs/feat/notes.md'), 'my notes\n');
  assert.strictEqual(w.git(w.repo.top, ['status', '--porcelain']), '?? docs/feat/notes.md');
  assert.ok(w.branches().includes(b.branch));
  assert.ok(!w.branches().includes(a.branch) && !w.branches().includes(c.branch));
  const record = wavestore.allWaves(w.mainCtx())[0];
  assert.deepStrictEqual(record.tasks.map((item) => item.state), ['merged', 'conflict', 'merged']);
  assert.strictEqual(record.state, 'failed');
  const event = store.lastEvent(w.mainCtx(), 'wave.merged');
  assert.deepStrictEqual([event.data.wave, event.data.result, event.data.merged, event.data.notMerged, event.data.head, event.data.bisectRounds],
    ['w1', 'conflict', ['T-002', 'T-004'], { 'T-003': 'conflict' }, r.head, 0]);
  assert.strictEqual(typeof event.data.gain, 'number');
  assert.deepStrictEqual(store.events(w.mainCtx(), { type: 'wave.picked' }).map((e) => e.data.task), ['T-002', 'T-004']);
  assert.strictEqual(wavestore.history(w.mainCtx(), 1).failedInMilestone, 1);
  assert.strictEqual(tempWorktrees(w), 1);
  assert.strictEqual(wave.taskStates(w.mainCtx())['T-002'], 'done');
  assert.strictEqual(wave.taskStates(w.mainCtx())['T-003'], 'started');
});

test('wavemerge: the integration checkout is a shared clone, so a merge works when .git/worktrees cannot be written', async (t) => {
  const w = makeWaveWorld(t);
  open(w, 2);
  w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n' });
  w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n' });
  const dir = path.join(w.repo.top, '.git', 'worktrees');
  const before = fs.readdirSync(dir).sort();
  const mode = fs.statSync(dir).mode & 0o777;
  fs.chmodSync(dir, 0o555);
  let r;
  try {
    r = await merge(w);
  } finally {
    fs.chmodSync(dir, mode);
  }
  assert.deepStrictEqual([r.state, r.merged], ['merged', ['T-002', 'T-003']]);
  assert.strictEqual(w.head(), r.head);
  assert.strictEqual(w.repo.read('src/b/two.txt'), 'two\n');
  assert.ok(fs.readdirSync(dir).every((name) => before.includes(name)), 'no new entry under .git/worktrees');
});

test('wavemerge: interaction bug -> bisect names the task, the rest is merged', async (t) => {
  const w = makeWaveWorld(t);
  open(w);
  w.builder('T-002', 'aaaa1111', { 'src/a/boom.txt': 'a\n' });
  w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n' });
  const c = w.builder('T-004', 'cccc3333', { 'src/c/boom.txt': 'c\n' });
  const ctx = w.mainCtx();
  let code = null;
  try {
    code = await wave.run(ctx, ['merge']);
  } catch (err) {
    assert.fail(err.message);
  }
  const lines = w.lines(ctx);
  assert.strictEqual(code, 1);
  assert.match(lines[0], /^wave w1 \(M1\): 3 tasks, base [0-9a-f]{7}$/);
  assert.match(lines[1], /^ {2}T-002 picked [0-9a-f]{7} {3}T-003 picked [0-9a-f]{7} {3}T-004 picked [0-9a-f]{7}$/);
  assert.match(lines[2], /^test: RED {2}log: .+\.log$/);
  assert.strictEqual(lines[3], 'bisect: first bad = T-004');
  assert.strictEqual(lines[4], 'without T-004: test GREEN');
  assert.match(lines[5], /^merged: T-002 T-003 -> feature\/feat [0-9a-f]{7} \(fast-forward\)$/);
  assert.strictEqual(lines[6], 'main thread takes over: T-004 (guilty)');
  assert.strictEqual(lines[7], `  git cherry-pick --no-commit ${w.start.slice(0, 7)}..${c.branch}`);
  assert.match(lines[8], /^wave w1: FAILED \(1 of 2 allowed in M1\)\. gain [\d.]+x$/);
  assert.strictEqual(lines[9], 'what failed in the test of the wave:');
  assert.ok(lines.length > 10, 'without result files the last lines of the output follow');
  assert.ok(lines.length <= 40);
  assert.deepStrictEqual(commitsOver(w, w.start).length, 2);
  assert.ok(fs.existsSync(path.join(w.repo.top, 'src', 'a', 'boom.txt')));
  assert.ok(!fs.existsSync(path.join(w.repo.top, 'src', 'c', 'boom.txt')));
  assert.ok(w.branches().includes(c.branch));
  const event = store.lastEvent(w.mainCtx(), 'wave.merged');
  assert.deepStrictEqual([event.data.result, event.data.notMerged, event.data.bisectRounds], ['red', { 'T-004': 'guilty' }, 1]);
  assert.ok(fs.existsSync(lines[2].split('log: ')[1]));
});

test('wavemerge: red after 2 bisect rounds -> nothing merged, feature branch unchanged', async (t) => {
  const w = makeWaveWorld(t);
  open(w);
  const agents = [
    w.builder('T-002', 'aaaa1111', { 'src/a/bad.txt': 'a\n' }),
    w.builder('T-003', 'bbbb2222', { 'src/b/bad.txt': 'b\n' }),
    w.builder('T-004', 'cccc3333', { 'src/c/bad.txt': 'c\n' }),
  ];
  const r = await merge(w);
  assert.deepStrictEqual([r.state, r.result, r.merged, r.bisectRounds], ['failed', 'red', [], 2]);
  assert.deepStrictEqual(r.notMerged, { 'T-002': 'guilty', 'T-003': 'guilty', 'T-004': 'guilty' });
  assert.strictEqual(w.head(), w.start);
  assert.strictEqual(r.head, w.start);
  assert.strictEqual(w.git(w.repo.top, ['status', '--porcelain']), '');
  for (const agent of agents) assert.ok(w.branches().includes(agent.branch));
  assert.strictEqual(wavestore.openWave(w.mainCtx()), null);
  assert.strictEqual(tempWorktrees(w), 1);
});

test('wavemerge: red at the base -> EWAVE_BASE_RED, no bisect, no task blamed', async (t) => {
  const w = makeWaveWorld(t);
  w.repo.write('RED', 'red\n');
  const base = w.repo.commit('break the base');
  open(w, 2);
  const a = w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n' });
  w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n' });
  const r = await codeOf(merge(w));
  assert.strictEqual(r.code, 'EWAVE_BASE_RED');
  assert.strictEqual(r.message, `refused: the wave test is red at the base ${base.slice(0, 7)}: fix the feature branch first, then run forgectl wave merge again`);
  assert.strictEqual(w.head(), base);
  const record = wavestore.openWave(w.mainCtx());
  assert.strictEqual(record.state, 'open');
  assert.deepStrictEqual(wavestore.withStates(w.mainCtx(), record).tasks.map((item) => item.state), ['ready', 'ready']);
  assert.strictEqual(store.lastEvent(w.mainCtx(), 'wave.merged'), null);
  assert.ok(w.branches().includes(a.branch));
  assert.ok(fs.existsSync(a.dir));
  assert.strictEqual(tempWorktrees(w), 3);
});

test('wavemerge: code of the main checkout changed during the wave -> EWAVE_MAIN_CHANGED; a docs-only commit passes', async (t) => {
  const w = makeWaveWorld(t);
  open(w, 2);
  w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n' });
  w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n' });
  w.repo.write('src/z/stray.txt', 'stray\n');
  const r = await codeOf(merge(w));
  assert.strictEqual(r.code, 'EWAVE_MAIN_CHANGED');
  assert.strictEqual(r.message,
    'refused: the main checkout changed during the wave: src/z/stray.txt. Commit or restore them, then run forgectl wave merge again');
  assert.strictEqual(w.head(), w.start);
  fs.rmSync(path.join(w.repo.top, 'src', 'z'), { recursive: true });
  w.repo.write('docs/feat/notes.md', 'notes\n');
  w.git(w.repo.top, ['add', '--', 'docs/feat/notes.md']);
  w.git(w.repo.top, ['commit', '-q', '-m', 'docs only']);
  const docsHead = w.head();
  const ok = await merge(w);
  assert.deepStrictEqual([ok.state, ok.result, ok.merged], ['merged', 'ok', ['T-002', 'T-003']]);
  assert.deepStrictEqual(commitsOver(w, docsHead).length, 2);
  assert.strictEqual(w.repo.read('docs/feat/notes.md'), 'notes\n');
});

test('wavemerge: a locked worktree is unlocked and removed; branches of merged tasks are gone; child records removed', async (t) => {
  const w = makeWaveWorld(t);
  open(w, 2);
  const a = w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n' });
  const b = w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n' });
  w.lock(a.dir, deadPid());
  const before = store.registry.read(w.main.controlRoot).branches;
  assert.ok(before[a.branch] && before[b.branch]);
  const r = await merge(w);
  assert.strictEqual(r.state, 'merged');
  assert.ok(!fs.existsSync(a.dir) && !fs.existsSync(b.dir));
  assert.deepStrictEqual(w.branches(), ['feature/feat']);
  const after = store.registry.read(w.main.controlRoot).branches;
  assert.ok(!after[a.branch] && !after[b.branch]);
  assert.strictEqual(tempWorktrees(w), 1);
  assert.strictEqual(wavestore.history(w.mainCtx(), 1).failedInMilestone, 0);
  const ctx = w.mainCtx();
  const lines = wave.mergeLines(ctx, r, 0);
  assert.match(lines[lines.length - 1], /^wave w1: MERGED\. gain [\d.]+x$/);
});

test('wavemerge: a task with 3 commits lands as one commit', async (t) => {
  const w = makeWaveWorld(t);
  open(w, 2);
  w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n' }, { commits: 3 });
  w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n' });
  const r = await merge(w);
  assert.strictEqual(r.state, 'merged');
  assert.deepStrictEqual(commitsOver(w, w.start), ['T-003: work 1 of 1', 'T-002: work 3 of 3']);
  assert.strictEqual(w.repo.read('src/a/one.txt'), 'one\nround 2\n');
});

test('wavemerge: a commit outside the scope of its task is not merged', async (t) => {
  const w = makeWaveWorld(t);
  open(w, 2);
  w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n', 'src/b/taken.txt': 'x\n' });
  w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n', 'docs/feat/plan.md': 'changed\n' });
  const r = await merge(w);
  assert.deepStrictEqual([r.state, r.merged, r.notMerged], ['failed', [], { 'T-002': 'conflict', 'T-003': 'conflict' }]);
  assert.strictEqual(r.why['T-002'], 'out of scope: src/b/taken.txt (file of T-003)');
  assert.strictEqual(r.why['T-003'], 'out of scope: docs/feat/plan.md (docs)');
  assert.strictEqual(w.head(), w.start);
});

test('wavemerge: waveTest gives green and red by the exit code of the task row', async (t) => {
  const w = makeWaveWorld(t);
  const ctx = w.mainCtx();
  const green = await wavemerge.waveTest(ctx, w.repo.top);
  assert.deepStrictEqual([green.status, green.total, green.failed], ['green', 0, []]);
  w.repo.write('RED', 'red\n');
  w.repo.write('check.js', `${w.repo.read('check.js').split('process.exit')[0]}const dir = process.env.FORGE_RESULTS_DIR || 'out';
if (fs.existsSync('RED')) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dir + '/x.xml', '<testsuites><testsuite name="t" tests="1"><testcase classname="t" name="adds"><failure message="2 is not 3"/></testcase></testsuite></testsuites>');
}
process.exit(fs.existsSync('RED') ? 1 : 0);
`);
  const red = await wavemerge.waveTest(ctx, w.repo.top);
  assert.strictEqual(red.status, 'red');
  assert.deepStrictEqual(red.facts, ['  t :: adds', '      2 is not 3'], 'Claude may not open the log');
  assert.match(fs.readFileSync(red.logFile, 'utf8'), /check\.js/);
  assert.deepStrictEqual(fs.readdirSync(ctx.tempRoot).filter((name) => name.startsWith('wave-results-')), []);
});

test('BK-003: waveTest gives the contract to runner.runLine, so result files from before the line never count', async (t) => {
  const runner = require('../scripts/lib/runner');
  const w = makeWaveWorld(t);
  const ctx = w.mainCtx();
  const real = runner.runLine;
  const seen = [];
  runner.runLine = (argv, options) => {
    seen.push(options);
    return real(argv, options);
  };
  try {
    const green = await wavemerge.waveTest(ctx, w.repo.top);
    assert.strictEqual(green.status, 'green');
  } finally {
    runner.runLine = real;
  }
  assert.strictEqual(seen.length, 1);
  assert.ok(seen[0].contract && seen[0].contract.verify, 'the contract with its verify block is passed');
});
