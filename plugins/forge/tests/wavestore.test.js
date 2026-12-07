'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWaveWorld, deadPid } = require('./fixtures/06-parallel/wave-world');
const store = require('../scripts/lib/store');
const wavestore = require('../scripts/lib/wavestore');

const PLAN = {
  milestone: 1, width: 2, hot: ['**/Program.cs', '*.csproj'], protected: ['.husky/**'],
  cards: [
    { task: 'T-002', title: 'Part a', size: 'M', files: ['src/a/**'] },
    { task: 'T-003', title: 'Part b', size: 'M', files: ['src/b/**'] },
  ],
};

function open(w) {
  const ctx = w.mainCtx();
  const record = wavestore.createWave(ctx, PLAN, w.start, wavestore.codeTree(ctx));
  ctx.append('wave.started', { wave: record.id, milestone: 1, base: record.base, mainTree: record.mainTree, tasks: ['T-002', 'T-003'] });
  return record;
}

function stateOf(w, id) {
  const ctx = w.mainCtx();
  return wavestore.withStates(ctx, wavestore.openWave(ctx)).tasks.find((item) => item.task === id);
}

test('wavestore: createWave writes w1 with the held tests; a second wave is refused while one is open; ids count up', (t) => {
  const w = makeWaveWorld(t);
  store.append(w.main, 'acceptance.held', {
    milestone: 1, base: w.start, run: 'r1', neverRed: [],
    files: [{ path: 'tests/acc/A.txt', hash: 'sha256:1', task: 'T-002', acs: ['AC-001.1'] }, { path: 'tests/acc/B.txt', hash: 'sha256:2', task: 'T-009', acs: [] }],
  });
  assert.strictEqual(wavestore.openWave(w.mainCtx()), null);
  const record = open(w);
  assert.deepStrictEqual([record.v, record.id, record.feature, record.milestone, record.state, record.base, record.width], [1, 'w1', 'feat', 1, 'open', w.start, 2]);
  assert.strictEqual(record.main, w.repo.top);
  assert.match(record.mainTree, /^[0-9a-f]{40,64}$/);
  assert.deepStrictEqual(record.tasks[0], {
    task: 'T-002', title: 'Part a', files: ['src/a/**'], held: ['tests/acc/A.txt'], state: 'started', branch: null, worktreeRel: null, commit: null, extra: [],
  });
  assert.deepStrictEqual(wavestore.openWave(w.mainCtx()), record);
  assert.throws(() => wavestore.createWave(w.mainCtx(), PLAN, w.start, 'x'), { code: 'EWAVE_OPEN' });
  wavestore.saveWave(w.mainCtx(), Object.assign({}, record, { state: 'aborted' }));
  assert.strictEqual(wavestore.openWave(w.mainCtx()), null);
  assert.strictEqual(wavestore.createWave(w.mainCtx(), PLAN, w.start, 'x').id, 'w2');
  assert.throws(() => wavestore.createWave(w.mainCtx(), { cards: [PLAN.cards[0]] }, w.start, 'x'), { code: 'EWAVE_EMPTY' });
});

test('wavestore: a broken record file is skipped', (t) => {
  const w = makeWaveWorld(t);
  open(w);
  fs.writeFileSync(path.join(w.main.feature.dir, 'waves', 'w2.json'), '{ broken');
  assert.deepStrictEqual(wavestore.allWaves(w.mainCtx()).map((item) => item.id), ['w1']);
});

test('wavestore: withStates gives ready, started and dead from the ledger, the marks and the locks', (t) => {
  const w = makeWaveWorld(t);
  open(w);
  assert.strictEqual(stateOf(w, 'T-002').state, 'dead');
  const a = w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n' });
  const ready = stateOf(w, 'T-002');
  assert.deepStrictEqual([ready.state, ready.branch, ready.commit, ready.worktreeRel, ready.agentBranch],
    ['ready', a.branch, a.head, a.rel, 'worktree-agent-aaaa1111']);

  const b = w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n' }, { ready: false });
  assert.strictEqual(stateOf(w, 'T-003').state, 'dead');
  w.lock(b.dir, process.pid);
  const started = stateOf(w, 'T-003');
  assert.deepStrictEqual([started.state, started.pid, started.branch], ['started', process.pid, b.branch]);
  w.git(w.repo.top, ['worktree', 'unlock', b.dir]);
  w.lock(b.dir, deadPid());
  const dead = stateOf(w, 'T-003');
  assert.deepStrictEqual([dead.state, dead.commit], ['dead', b.head]);
});

test('wavestore: a lock without a readable pid counts as running for 60 minutes after the start', (t) => {
  const w = makeWaveWorld(t);
  open(w);
  const b = w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n' }, { ready: false });
  w.git(w.repo.top, ['worktree', 'lock', '--reason', 'agent at work', b.dir]);
  assert.strictEqual(stateOf(w, 'T-003').state, 'started');
  const later = w.mainCtx({ now: () => new Date(Date.now() + 61 * 60 * 1000) });
  assert.strictEqual(wavestore.withStates(later, wavestore.openWave(later)).tasks[1].state, 'dead');
});

test('wavestore: a ready event without a commit over the base is not ready; final states are kept', (t) => {
  const w = makeWaveWorld(t);
  const record = open(w);
  const agent = w.sync('aaaa1111');
  store.append(w.ctxAt(agent.dir), 'wt.ready', { task: 'T-002', branch: agent.branch, head: w.start, files: 0, extra: [], outOfScope: [] });
  assert.strictEqual(stateOf(w, 'T-002').state, 'dead');
  record.tasks[1].state = 'guilty';
  wavestore.saveWave(w.mainCtx(), record);
  assert.strictEqual(stateOf(w, 'T-003').state, 'guilty');
});

test('wavestore: history counts the failed waves of the milestone and keeps the last 2 gains', (t) => {
  const w = makeWaveWorld(t);
  const ctx = w.mainCtx();
  assert.deepStrictEqual(wavestore.history(ctx, 1), { failedInMilestone: 0, lastGains: [] });
  const merged = (wave, milestone, result, notMerged, gain) => {
    ctx.append('wave.started', { wave, milestone, base: w.start, mainTree: 'x', tasks: [] });
    ctx.append('wave.merged', { wave, result, merged: [], notMerged, head: w.start, wallMs: 1, builderMs: 1, gain, bisectRounds: 0 });
  };
  merged('w1', 1, 'ok', {}, 1.6);
  merged('w2', 1, 'red', { 'T-004': 'guilty' }, 1.1);
  merged('w3', 2, 'conflict', { 'T-007': 'conflict' }, 0.9);
  merged('w4', 1, 'ok', { 'T-005': 'dead' }, 1.0);
  ctx.append('wave.started', { wave: 'w5', milestone: 1, base: w.start, mainTree: 'x', tasks: [] });
  ctx.append('wave.aborted', { wave: 'w5', kept: [] });
  assert.deepStrictEqual(wavestore.history(w.mainCtx(), 'M1'), { failedInMilestone: 2, lastGains: [0.9, 1] });
  assert.strictEqual(wavestore.history(w.mainCtx(), 2).failedInMilestone, 1);
});

test('wavestore: cardLines gives the wave lines of a builder brief, and nothing for a task outside the wave', (t) => {
  const w = makeWaveWorld(t);
  assert.deepStrictEqual(wavestore.cardLines(w.mainCtx(), 'T-002'), []);
  open(w);
  const lines = wavestore.cardLines(w.mainCtx(), 'T-002');
  assert.ok(lines.length <= 8);
  assert.strictEqual(lines[0], `Wave w1, base ${w.start.slice(0, 7)}. Never change: any docs file; **/Program.cs, *.csproj (hot); files of other tasks: src/b/**`);
  assert.strictEqual(lines[lines.length - 1], 'Last command: forgectl wt check --final');
  assert.ok(!lines.join('\n').includes('git add -A'));
  assert.deepStrictEqual(wavestore.cardLines(w.mainCtx(), 'T-009'), []);
});

test('wavestore: loadRules falls back to the defaults', (t) => {
  const w = makeWaveWorld(t);
  const empty = fs.mkdtempSync(path.join(w.repo.root, 'plugin-'));
  const rules = wavestore.loadRules({ pluginRoot: empty });
  assert.ok(rules.hot.includes('**/Program.cs'));
  assert.deepStrictEqual(rules.width, { perCores: 4, min: 2, max: 4 });
  fs.mkdirSync(path.join(empty, 'rules'));
  fs.writeFileSync(path.join(empty, 'rules', 'parallel.json'), JSON.stringify({ v: 1, hot: ['x/**'], protected: [], width: { max: 3 }, minGain: 1.5 }));
  const own = wavestore.loadRules({ pluginRoot: empty });
  assert.deepStrictEqual([own.hot, own.width.max, own.width.min, own.minGain, own.maxFailedWaves], [['x/**'], 3, 2, 1.5, 2]);
});
