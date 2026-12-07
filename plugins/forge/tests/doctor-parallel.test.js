'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWaveWorld, deadPid } = require('./fixtures/06-parallel/wave-world');
const wavestore = require('../scripts/lib/wavestore');
const doctor = require('../scripts/lib/doctor');
const parallel = require('../scripts/doctor/parallel');

const PLAN = {
  milestone: 1, width: 2, hot: [], protected: [],
  cards: [{ task: 'T-002', title: 'a', size: 'M', files: ['src/a/**'] }, { task: 'T-003', title: 'b', size: 'M', files: ['src/b/**'] }],
};

test('doctor-parallel: the verdicts', () => {
  assert.deepStrictEqual(parallel.judge({ deadLocked: [], oldWaves: [], deep: false }), { status: 'ok', line: 'no wave leftovers', fix: '' });
  const deep = parallel.judge({ deadLocked: [], oldWaves: [], deep: true });
  assert.strictEqual(deep.status, 'ok');
  assert.match(deep.fix, /forgectl guide deep/);
  const both = parallel.judge({ deadLocked: ['/x/.claude/worktrees/agent-1', '/x/.claude/worktrees/agent-2'], oldWaves: [{ feature: 'feat', id: 'w2', hours: 30 }], deep: true });
  assert.strictEqual(both.status, 'warn');
  assert.match(both.line, /^wave leftovers: 2 agent worktrees are locked by a process that is gone \(agent-1, \.\.\.\); 1 wave is open for more than 24 hours \(w2 of feat, 30 h\)$/);
  assert.match(both.fix, /forgectl wave abort/);
  assert.strictEqual(parallel.name, 'parallel');
});

test('doctor-parallel: reports a locked dead worktree and an open wave older than 24 hours', (t) => {
  const w = makeWaveWorld(t);
  assert.strictEqual(parallel.run(w.mainCtx()).status, 'ok');
  const ctx = w.mainCtx();
  wavestore.createWave(ctx, PLAN, w.start, wavestore.codeTree(ctx));
  ctx.append('wave.started', { wave: 'w1', milestone: 1, base: w.start, mainTree: 'x', tasks: ['T-002', 'T-003'] });
  const live = w.sync('aaaa1111');
  w.lock(live.dir, process.pid);
  assert.deepStrictEqual(parallel.run(w.mainCtx()), { status: 'ok', line: 'no wave leftovers', fix: '' });

  const dead = w.sync('bbbb2222');
  w.lock(dead.dir, deadPid());
  const one = parallel.run(w.mainCtx());
  assert.strictEqual(one.status, 'warn');
  assert.match(one.line, /^wave leftovers: 1 agent worktree is locked by a process that is gone \(agent-bbbb2222\)$/);

  const later = parallel.run(w.mainCtx({ now: () => new Date(Date.now() + 25 * 60 * 60 * 1000) }));
  assert.strictEqual(later.status, 'warn');
  assert.match(later.line, /1 wave is open for more than 24 hours \(w1 of feat, 25 h\)$/);
  assert.match(later.fix, /forgectl wave merge or forgectl wave abort/);
});

test('doctor-parallel: the doctor runs the check, and it never fails outside a repository', async (t) => {
  assert.deepStrictEqual(parallel.run({ repo: null }), { status: 'ok', line: 'not in a git repository: no waves', fix: '' });
  const w = makeWaveWorld(t);
  const dir = fs.mkdtempSync(path.join(w.repo.root, 'checks-'));
  fs.writeFileSync(path.join(dir, 'parallel.js'), `module.exports = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'doctor', 'parallel.js'))});\n`);
  const results = await doctor.runAll(w.mainCtx(), { dir });
  assert.deepStrictEqual(results.map((item) => [item.name, item.status, item.line]), [['parallel', 'ok', 'no wave leftovers']]);
});
