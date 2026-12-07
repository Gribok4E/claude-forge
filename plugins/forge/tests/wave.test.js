'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWaveWorld, planText, task, deadPid } = require('./fixtures/06-parallel/wave-world');
const store = require('../scripts/lib/store');
const wavestore = require('../scripts/lib/wavestore');
const wave = require('../scripts/commands/wave');

async function run(w, argv, more) {
  const ctx = w.mainCtx(more);
  try {
    const code = await wave.run(ctx, argv);
    return { code, lines: w.lines(ctx), ctx };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, lines: [err.message], ctx };
  }
}

function coverage(count, level) {
  const map = {};
  for (let n = 0; n < count; n += 1) map[`AC-00${Math.floor(n / 3) + 1}.${(n % 3) + 1}`] = { milestone: 'M2', level: level || 'unit' };
  return map;
}

test('wave: plan prints the wave, the main thread tasks and the next command, and records wave.planned', async (t) => {
  const w = makeWaveWorld(t);
  const r = await run(w, ['plan']);
  assert.strictEqual(r.code, 0);
  assert.match(r.lines[0], /^wave plan M1: wave of \d \(width \d, \d+ cores\)$/);
  assert.match(r.lines[1], /^ {2}T-002 M {2}src\/a\/\*\*$/);
  assert.strictEqual(r.lines[r.lines.length - 1], 'next: forgectl wave start');
  const event = store.lastEvent(w.mainCtx(), 'wave.planned');
  assert.strictEqual(event.data.milestone, 1);
  assert.strictEqual(event.data.stop, null);
  assert.deepStrictEqual(event.data.wave.slice(0, 2), ['T-002', 'T-003']);
  assert.strictEqual((await run(w, ['plan', '--milestone'])).code, 2);
  assert.strictEqual((await run(w, ['nothing'])).code, 2);
});

test('wave: plan says none with the reason when the contracts task is not done, and for tier S', async (t) => {
  const w = makeWaveWorld(t, { contractsDone: false });
  const r = await run(w, ['plan']);
  assert.strictEqual(r.code, 0);
  assert.strictEqual(r.lines[0], 'wave plan M1: none (the contracts task T-001 of M1 is not done yet)');
  assert.deepStrictEqual((await run(w, ['start'])).lines, ['refused: the contracts task T-001 of M1 is not done yet']);
  assert.deepStrictEqual((await run(w, ['authors'])).lines, ['refused: the contracts task T-001 of M1 is not done yet']);
  const small = makeWaveWorld(t, { world: { tier: 'S' } });
  assert.match((await run(small, ['plan'])).lines[0], /none \(waves are off for tier S and quick\)$/);
  const refused = await run(small, ['start']);
  assert.deepStrictEqual([refused.code, refused.lines[0]], [1, 'refused: waves are off for tier S and quick']);
});

test('wave: start writes the record and the exclude line; second start refused; abort removes all', async (t) => {
  const w = makeWaveWorld(t);
  const started = await run(w, ['start']);
  assert.strictEqual(started.code, 0, started.lines.join('\n'));
  assert.match(started.lines[0], /^wave w1 started: base [0-9a-f]{7}, \d tasks \(T-002 T-003/);
  assert.strictEqual(started.lines[1], '1. Run: forgectl brief builder --task T-002');
  assert.match(started.lines[started.lines.length - 1], /^3\. When (both|all) returned: forgectl wave merge$/);
  const record = wavestore.openWave(w.mainCtx());
  assert.strictEqual(record.id, 'w1');
  assert.strictEqual(record.base, w.start);
  assert.strictEqual(record.milestone, 1);
  assert.strictEqual(record.state, 'open');
  assert.deepStrictEqual(record.tasks[0].files, ['src/a/**']);
  assert.ok(fs.existsSync(path.join(w.main.feature.dir, 'waves', 'w1.json')));
  const exclude = fs.readFileSync(path.join(w.repo.top, '.git', 'info', 'exclude'), 'utf8');
  assert.strictEqual(exclude.split(/\r?\n/).filter((line) => line === '.claude/worktrees/').length, 1);
  const event = store.lastEvent(w.mainCtx(), 'wave.started');
  assert.deepStrictEqual([event.data.wave, event.data.milestone, event.data.base], ['w1', 1, w.start]);

  const again = await run(w, ['start']);
  assert.deepStrictEqual([again.code, again.lines[0]], [1, 'refused: wave w1 is still open: run forgectl wave status']);

  const kept = w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n' });
  const empty = w.sync('bbbb2222');
  w.lock(empty.dir, deadPid());
  const aborted = await run(w, ['abort']);
  assert.strictEqual(aborted.code, 0, aborted.lines.join('\n'));
  assert.strictEqual(aborted.lines[0], 'wave w1 aborted: 2 worktrees removed');
  assert.strictEqual(aborted.lines[1], 'kept (they hold commits): ' + kept.branch);
  assert.ok(!fs.existsSync(kept.dir) && !fs.existsSync(empty.dir));
  assert.ok(w.branches().includes(kept.branch));
  assert.ok(!w.branches().includes(empty.branch));
  assert.ok(!w.branches().includes(empty.agentBranch));
  assert.strictEqual(wavestore.openWave(w.mainCtx()), null);
  assert.strictEqual(wavestore.allWaves(w.mainCtx())[0].state, 'aborted');
  assert.deepStrictEqual(store.lastEvent(w.mainCtx(), 'wave.aborted').data, { wave: 'w1', kept: [kept.branch] });
  assert.strictEqual(wavestore.history(w.mainCtx(), 1).failedInMilestone, 0);
  assert.deepStrictEqual((await run(w, ['abort'])).lines, ['refused: no open wave in this feature']);
  assert.deepStrictEqual((await run(w, ['status'])).lines, ['refused: no open wave in this feature']);
  assert.deepStrictEqual((await run(w, ['merge'])).lines, ['refused: no open wave in this feature']);
});

test('wave: start refuses code changes in the main checkout, a linked checkout and the branch forge/<feature>', async (t) => {
  const w = makeWaveWorld(t);
  w.repo.write('src/a/dirty.txt', 'dirty\n');
  w.repo.write('docs/feat/notes.md', 'notes\n');
  assert.deepStrictEqual((await run(w, ['start'])).lines, ['refused: the main checkout has code changes: commit them first: src/a/dirty.txt']);
  fs.rmSync(path.join(w.repo.top, 'src', 'a', 'dirty.txt'));
  w.git(w.repo.top, ['branch', 'forge/feat']);
  assert.deepStrictEqual((await run(w, ['start'])).lines, ['refused: branch forge/feat exists and blocks the branches forge/feat/*: rename it']);
  w.git(w.repo.top, ['branch', '-D', 'forge/feat']);
  const other = w.addWorktree('agent-cccc3333');
  const linked = await run(w, ['start'], { cwd: other });
  assert.strictEqual(linked.code, 1);
  assert.strictEqual(linked.lines[0], 'refused: run this in the main checkout on branch feature/feat');
  w.git(w.repo.top, ['worktree', 'remove', '--force', other]);
  assert.strictEqual((await run(w, ['start'])).code, 0);
});

test('wave: status shows started, ready, dead from locks, marks and events', async (t) => {
  const w = makeWaveWorld(t, { world: {} });
  assert.strictEqual((await run(w, ['start'], { })).code, 0);
  const ready = w.builder('T-002', 'aaaa1111', { 'src/a/one.txt': 'one\n' });
  const running = w.builder('T-003', 'bbbb2222', { 'src/b/two.txt': 'two\n' }, { ready: false });
  w.lock(running.dir, process.pid);
  let r = await run(w, ['status']);
  assert.strictEqual(r.code, 0);
  assert.match(r.lines[0], /^wave w1 \(M1\) open, base [0-9a-f]{7}, started \d\d:\d\d$/);
  assert.strictEqual(r.lines[1], `  T-002 ready  ${ready.branch} ${ready.head.slice(0, 7)}`);
  assert.match(r.lines[2], new RegExp(`^  T-003 started  pid ${process.pid}`));
  assert.strictEqual(r.lines[r.lines.length - 1], 'next: wait for the agents, then run forgectl wave status again');
  const refused = await run(w, ['merge']);
  assert.deepStrictEqual([refused.code, refused.lines[0]],
    [1, `refused: task T-003 is still running (worktree locked by pid ${process.pid}): wait, or run forgectl wave abort`]);
  assert.deepStrictEqual((await run(w, ['abort'])).lines, [`refused: task T-003 is still running (pid ${process.pid})`]);

  w.git(w.repo.top, ['worktree', 'unlock', running.dir]);
  w.lock(running.dir, deadPid());
  r = await run(w, ['status']);
  assert.match(r.lines[2], /^ {2}T-003 dead {3}no live agent worktree, commit [0-9a-f]{7} on forge\/feat\/wt-bbbb2222$/);
  assert.strictEqual(r.lines[r.lines.length - 1], 'next: forgectl wave merge   (T-003 goes back to the main thread)');
});

test('wave: a task with no worktree at all is dead; with none ready the next step is abort', async (t) => {
  const w = makeWaveWorld(t);
  await run(w, ['start']);
  const r = await run(w, ['status']);
  assert.match(r.lines[1], /^ {2}T-002 dead {3}no live agent worktree, no commit$/);
  assert.match(r.lines[r.lines.length - 1], /^next: forgectl wave abort/);
  const merged = await run(w, ['merge']);
  assert.deepStrictEqual([merged.code, merged.lines[0]], [1, 'refused: no task of wave w1 is ready: run forgectl wave abort']);
});

test('wave: authors: 11 AC -> 2 groups with disjoint R sets; 5 AC -> 1; deep -> one per level', () => {
  const two = wave.authorGroups({ milestone: 2, coverage: coverage(11), depth: 'standard' });
  assert.strictEqual(two.length, 2);
  assert.deepStrictEqual(two.map((group) => group.part), ['M2 R-001 R-002', 'M2 R-003 R-004']);
  assert.deepStrictEqual(two.map((group) => group.acs.length), [6, 5]);
  assert.strictEqual(two[0].acs.filter((ac) => two[1].acs.includes(ac)).length, 0);
  const one = wave.authorGroups({ milestone: 2, coverage: coverage(5), depth: 'standard' });
  assert.deepStrictEqual(one.map((group) => [group.part, group.acs.length]), [['M2', 5]]);
  const mixed = Object.assign(coverage(9), { 'AC-001.1': { milestone: 'M2', level: 'e2e' }, 'AC-009.1': { milestone: 'M2', level: 'manual' }, 'AC-008.1': { milestone: 'M1', level: 'unit' } });
  const deep = wave.authorGroups({ milestone: 2, coverage: mixed, depth: 'deep' });
  assert.deepStrictEqual(deep.map((group) => [group.part, group.acs.length]), [['M2 level:e2e', 1], ['M2 level:unit', 8]]);
  assert.deepStrictEqual(wave.authorGroups({ milestone: 3, coverage: coverage(9), depth: 'standard' }), []);
  const lopsided = Object.assign({}, coverage(3));
  for (let n = 1; n <= 7; n += 1) lopsided[`AC-001.${n}`] = { milestone: 'M2', level: 'unit' };
  assert.strictEqual(wave.authorGroups({ milestone: 2, coverage: lopsided, depth: 'standard' }).length, 1);
});

test('wave: authors prints the brief commands and records wave.authors-planned', async (t) => {
  const rows = ['| AC-001.1, AC-001.2, AC-001.3, AC-001.4 | unit | |', '| AC-002.1, AC-002.2, AC-002.3, AC-002.4 | integration | |'];
  const w = makeWaveWorld(t, { plan: planText({ rows }) });
  const r = await run(w, ['authors']);
  assert.strictEqual(r.code, 0, r.lines.join('\n'));
  assert.deepStrictEqual(r.lines, [
    `authors M1: 2 groups (8 AC), base ${w.start.slice(0, 7)}`,
    '1. Run: forgectl brief test-author --part "M1 R-001"',
    '   Run: forgectl brief test-author --part "M1 R-002"',
    '2. Start the 2 agents in ONE message with the printed prompts, run_in_background false.',
    '3. For each returned agent: forgectl task hold M1 --from <its worktreePath>',
  ]);
  const event = store.lastEvent(w.mainCtx(), 'wave.authors-planned');
  assert.deepStrictEqual([event.data.milestone, event.data.base, event.data.groups.length], [1, w.start, 2]);
  assert.deepStrictEqual(event.data.groups[1], { part: 'M1 R-002', acs: ['AC-002.1', 'AC-002.2', 'AC-002.3', 'AC-002.4'] });
});

test('wave: a plan with one independent task gives no wave, and start refuses with the reason', async (t) => {
  const tasks = [
    task('T-001', 'Contracts', { files: 'src/contracts/**', size: 'S' }),
    task('T-002', 'Part a', { files: 'src/a/**' }),
    task('T-003', 'Program', { files: 'src/App/Program.cs' }),
  ];
  const w = makeWaveWorld(t, { plan: planText({ tasks }) });
  const r = await run(w, ['plan']);
  assert.deepStrictEqual(r.lines, [
    'wave plan M1: none (fewer than 2 independent tasks of size M or L)',
    'main thread: T-003 (hot:src/App/Program.cs)  T-002 (alone)',
    'next: build the tasks in sequence (forgectl guide build)',
  ]);
  assert.deepStrictEqual((await run(w, ['start'])).lines, ['refused: no wave: fewer than 2 independent tasks of size M or L']);
});

test('wave: the CLI loads the command: forgectl wave plan and a refused forgectl wave status', (t) => {
  const { spawnSync } = require('node:child_process');
  const w = makeWaveWorld(t);
  w.touch();
  const cli = path.join(__dirname, '..', 'scripts', 'cli.js');
  const call = (args) => spawnSync(process.execPath, [cli].concat(args), { cwd: w.repo.top, env: Object.assign({}, process.env, w.env), encoding: 'utf8' });
  const plan = call(['wave', 'plan']);
  assert.strictEqual(plan.status, 0, plan.stdout + plan.stderr);
  assert.match(plan.stdout, /^wave plan M1: wave of \d/);
  const status = call(['wave', 'status']);
  assert.strictEqual(status.status, 1);
  assert.match(status.stdout + status.stderr, /refused: no open wave in this feature/);
  assert.strictEqual(call(['wave']).status, 2);
});

test('wave: the hot files of the stack recipe come from hotFiles of its quality.json; no recipe and no list give none', (t) => {
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wave-recipe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (name, data) => {
    fs.mkdirSync(path.join(root, 'recipes', name), { recursive: true });
    fs.writeFileSync(path.join(root, 'recipes', name, 'quality.json'), JSON.stringify(data));
  };
  put('generic', { v: 1, hotFiles: ['Makefile', '', 7, '**/schema.sql'] });
  put('ts-node-react', { v: 1 });
  const ctxOf = (stack) => ({ pluginRoot: root, feature: { control: { extra: stack === undefined ? {} : { stack } } } });
  assert.deepStrictEqual(wave.recipeHot(ctxOf()), ['Makefile', '**/schema.sql']);
  assert.deepStrictEqual(wave.recipeHot(ctxOf(['dotnet', 'docker'])), ['Makefile', '**/schema.sql']);
  assert.deepStrictEqual(wave.recipeHot(ctxOf('ts-node-react')), []);
  assert.deepStrictEqual(wave.recipeHot(ctxOf('no-such-recipe')), []);
  assert.deepStrictEqual(wave.recipeHot({ pluginRoot: root, feature: { control: {} } }), ['Makefile', '**/schema.sql']);
  assert.deepStrictEqual(wave.recipeHot(ctxOf('../guides')), ['Makefile', '**/schema.sql']);
});

test('wave: the hot files also hold the launcher files of the recipe table "Files to create"; extra.recipe wins over extra.stack', (t) => {
  const os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-wave-launcher-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (name, hotFiles, rows) => {
    fs.mkdirSync(path.join(root, 'recipes', name), { recursive: true });
    fs.writeFileSync(path.join(root, 'recipes', name, 'quality.json'), JSON.stringify({ v: 1, hotFiles }));
    fs.writeFileSync(path.join(root, 'recipes', name, 'recipe.md'), ['# ' + name, '', '## Files to create', '', '| File | Why |', '|---|---|'].concat(rows, ['']).join('\n'));
  };
  put('generic', ['dev'], ['| `dev` | launcher |', '| `ops/` | collector |']);
  put('own', [], ['| `compose.yaml` | stack |']);
  const ctxOf = (extra) => ({ pluginRoot: root, feature: { control: { extra } } });
  assert.deepStrictEqual(wave.recipeHot(ctxOf({})), ['dev', 'ops/**']);
  assert.deepStrictEqual(wave.recipeHot(ctxOf({ stack: ['dotnet', 'docker'] })), ['dev', 'ops/**']);
  assert.deepStrictEqual(wave.recipeHot(ctxOf({ stack: 'own' })), ['compose.yaml']);
  assert.deepStrictEqual(wave.recipeHot(ctxOf({ recipe: 'own', stack: ['dotnet'] })), ['compose.yaml']);
  put('tagged', [], ['| `global.json` | sdk |']);
  fs.writeFileSync(path.join(root, 'recipes', 'tagged', 'quality.json'), JSON.stringify({ v: 1, stackTags: ['dotnet'], hotFiles: ['Directory.Packages.props'] }));
  assert.deepStrictEqual(wave.recipeHot(ctxOf({ stack: ['docker', 'dotnet'] })), ['Directory.Packages.props', 'global.json']);
  assert.deepStrictEqual(wave.recipeHot(ctxOf({ stack: ['docker'] })), ['dev', 'ops/**']);
  assert.deepStrictEqual(wave.recipeHot(ctxOf({ recipe: 'own', stack: ['dotnet'] })), ['compose.yaml']);
  const quality = require('../scripts/lib/quality');
  const realName = quality.recipeName({ extra: { stack: ['dotnet'] } });
  const realTagged = wave.recipeHot({ feature: { control: { extra: { stack: ['dotnet'] } } } });
  for (const glob of quality.recipe(undefined, realName).hotFiles || []) assert.ok(realTagged.includes(glob), glob);
  const real = wave.recipeHot({ feature: { control: { extra: { stack: 'ts-node-react' } } } });
  assert.ok(real.includes('compose.yaml') && real.includes('dev'), real.join(', '));
});

test('wave: the guides of this area start with the three head lines and the Exit line names a forgectl command', () => {
  for (const name of ['wave', 'deep', 'parallel', 'program-parallel']) {
    const lines = fs.readFileSync(path.join(__dirname, '..', 'guides', name + '.md'), 'utf8').split(/\r?\n/);
    assert.ok(lines[0].startsWith('Used by: ') && lines[1].startsWith('Reads: '), name);
    assert.match(lines[2], /^Exit: (forgectl [a-z][a-z0-9-]*|none\b)/, name);
    assert.ok(lines.length <= 150, name);
  }
});
