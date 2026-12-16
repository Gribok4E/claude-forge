'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isolateGit, approveFixture } = require('./helpers/store');
const { lib } = require('./fixtures/09b/g2-helper');

const sabotage = lib('sabotage');
const command = require('../scripts/commands/sabotage');
const brief = require('../scripts/briefs/saboteur');
const created = require('../scripts/lib/created');
const evidence = require('../scripts/lib/evidence');
const reviewpack = require('../scripts/lib/reviewpack');
const store = require('../scripts/lib/store');
const { makeWorld, suiteSource } = require('./fixtures/09b-g3/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((w) => w.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

const BOUND = { id: 'F1', kind: 'logic', file: 'src/calc.js', find: 'total >= 100', replace: 'total > 100', why: 'bound of BR-007' };
const ZERO = { id: 'F2', kind: 'logic', file: 'src/audit.js', find: 'x > 0', replace: 'x >= 0', why: 'sign of zero' };
const SYNTAX = { id: 'F3', kind: 'logic', file: 'src/audit.js', find: "'plus' : 'minus'", replace: "'plus' :: 'minus'" };
const HANG = { id: 'F4', kind: 'logic', file: 'src/calc.js', find: 'return a + b;', replace: 'for (;;) {}' };
const TIER = { id: 'F5', kind: 'logic', file: 'src/calc.js', find: "tier === 'gold'", replace: "tier !== 'gold'" };
const SIGN = { id: 'F6', kind: 'logic', file: 'src/audit.js', find: "? 'plus'", replace: "? 'minus'" };

function mainState(w) {
  return [w.repo.git(['status', '--porcelain=v1', '-uall']), w.repo.git(['rev-parse', 'HEAD']), w.repo.read('src/calc.js'), w.repo.read('src/audit.js')];
}

function liveWorktrees(w) {
  return w.repo.git(['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length;
}

async function rejects(promise, code, pattern) {
  let caught = null;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected ${code}`);
  assert.strictEqual(caught.code, code, caught.message);
  if (pattern) assert.match(caught.message, pattern);
  return caught;
}

test('sabotage: validation gives every refusal reason', () => {
  const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-sab-')));
  try {
    fs.mkdirSync(path.join(top, 'src'));
    fs.writeFileSync(path.join(top, 'src', 'a.js'), 'if (a >= 1) { b(); }\nif (c) { b(); }\n');
    const rules = { changed: ['src/a.js', 'src/gone.js'], isTest: (f) => f.endsWith('.test.js'), isProtected: (f) => f === 'dev' };
    const check = (fault) => sabotage.validate(top, fault, rules);
    assert.strictEqual(check({ file: 'src/a.js', find: 'a >= 1', replace: 'a > 1', kind: 'logic' }), null);
    assert.strictEqual(check({ file: 'src/a.js', find: 'a >= 1' }), 'fields file, find and replace are required');
    assert.strictEqual(check({ find: 'a', replace: 'b' }), 'fields file, find and replace are required');
    assert.strictEqual(check({ file: 'src/a.js', find: 'a', replace: 'a' }), 'find and replace are equal');
    assert.strictEqual(check({ file: 'src/a.test.js', find: 'a', replace: 'b' }), 'the file is a test file');
    assert.strictEqual(check({ file: 'dev', find: 'a', replace: 'b' }), 'the file is a protected file');
    assert.strictEqual(check({ file: 'src/other.js', find: 'a', replace: 'b', kind: 'logic' }), 'the file is not changed in this range');
    assert.strictEqual(check({ file: 'src/other.js', find: 'a', replace: 'b', kind: 'authz' }), 'the file does not exist');
    assert.strictEqual(check({ file: 'src/gone.js', find: 'a', replace: 'b' }), 'the file does not exist');
    assert.strictEqual(check({ file: 'src/a.js', find: 'b();', replace: 'c();' }), 'find text occurs 2 times (must be 1)');
    assert.strictEqual(check({ file: 'src/a.js', find: 'zzz', replace: 'c' }), 'find text occurs 0 times (must be 1)');
    assert.strictEqual(check({ file: 'src/a.js', find: 'if (c)', replace: 'if (c' }), 'brackets are not balanced after the replace');
    for (const file of ['../x.js', path.join(top, 'src', 'a.js'), '.git/config', 'src/../../x.js']) {
      assert.strictEqual(check({ file, find: 'a', replace: 'b' }), 'the path leaves the repository', file);
    }
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test('sabotage: the plan counts faults by depth and by changed code file', () => {
  const w = world();
  const plan = sabotage.plan(w.ctx);
  assert.strictEqual(plan.milestone, 'M1');
  assert.deepStrictEqual(plan.files.map((f) => f.file), ['src/audit.js', 'src/calc.js'], 'no test file, no document, no unchanged file');
  assert.strictEqual(plan.logic, 4, '5 wanted, but at most 2 per changed code file');
  assert.deepStrictEqual(plan.guards, []);
  assert.deepStrictEqual(plan.suites, { fast: ['node', 'run-tests.js'], attack: null });
  const lines = sabotage.planLines(plan);
  assert.strictEqual(lines[0], 'sabotage plan M1: 4 logic faults, 0 guard faults');
  assert.ok(lines.includes('  src/calc.js 2-9'));
  assert.strictEqual(lines[lines.length - 1], 'write: docs/feat/.forge-in/faults.json   then: forgectl sabotage run --from docs/feat/.forge-in/faults.json');
  assert.ok(lines.length <= 40);

  for (const name of ['a', 'b', 'c', 'd']) w.repo.write(`src/more-${name}.js`, `'use strict';\nmodule.exports = (x) => x > 1;\n`);
  w.repo.commit('more code');
  assert.strictEqual(sabotage.plan(w.ctx).logic, 5);
  const deep = world({ depth: 'deep' });
  for (const name of ['a', 'b', 'c', 'd']) deep.repo.write(`src/more-${name}.js`, `'use strict';\nmodule.exports = (x) => x > 1;\n`);
  deep.repo.commit('more code');
  assert.strictEqual(sabotage.plan(deep.ctx).logic, 10);
});

test('sabotage: the milestone range is the one of diffcheck: it starts at the gate approval before, not at the first task start', () => {
  const w = world();
  const planHead = store.lastEvent(w.ctx, 'gate.approved', (e) => e.data.gate === 'plan').head;
  assert.notStrictEqual(planHead, w.repo.git(['rev-parse', 'HEAD']).trim(), 'the code commit is after the plan gate');
  assert.deepStrictEqual(sabotage.plan(w.ctx).files.map((f) => f.file), ['src/audit.js', 'src/calc.js']);
  w.ctx.append('task.started', { task: 'T-001', milestone: 1, enabling: false, checkout: 'main' });
  assert.deepStrictEqual(sabotage.plan(w.ctx).files.map((f) => f.file), ['src/audit.js', 'src/calc.js'], 'a task start does not move the range');
  w.repo.write('src/later.js', "'use strict';\nmodule.exports = (x) => x > 1;\n");
  w.repo.commit('later code');
  assert.deepStrictEqual(sabotage.plan(w.ctx).files.map((f) => f.file), ['src/audit.js', 'src/calc.js', 'src/later.js'], 'code before the first task stays in the range');
});

function startTask(w, task, milestone) {
  w.ctx.append('task.started', { task, milestone, enabling: false, checkout: 'main' });
}

test('sabotage: a plan that is approved again in the middle of M1 does not move the start of the milestone', async () => {
  const w = world({ audit: true });
  const start = store.lastEvent(w.ctx, 'gate.approved', (e) => e.data.gate === 'plan').head;
  startTask(w, 'T-001', 1);
  approveFixture(w.ctx, 'plan', ['docs/feat/plan.md#contract'], { milestones: 2 });
  w.ctx.reload();
  const plan = sabotage.plan(w.ctx);
  assert.deepStrictEqual([plan.milestone, plan.logic, plan.files.map((f) => f.file)], ['M1', 4, ['src/audit.js', 'src/calc.js']]);
  assert.strictEqual(evidence.milestoneStart(w.ctx, 1), start);
  await assert.rejects(async () => command.run(w.ctx, ['run']), (err) => err.exit === 2, 'no proof without faults');
  assert.strictEqual(store.lastEvent(w.ctx, 'sabotage.run'), null);
  assert.strictEqual(reviewpack.open(w.ctx, { scope: 'milestone', milestone: 1 }).range.from, w.repo.git(['rev-parse', '--short', start]).trim(), 'the review reads the same range');
});

test('sabotage: code committed between two approvals of the plan, before the first task, is in M1', () => {
  const w = world();
  approveFixture(w.ctx, 'plan', ['docs/feat/plan.md#contract'], { milestones: 2 });
  w.ctx.reload();
  assert.deepStrictEqual(sabotage.plan(w.ctx).files.map((f) => f.file), ['src/audit.js', 'src/calc.js']);
});

test('sabotage: M2 starts at the last approval of m1 before its first task; a later one does not move it', () => {
  const w = world();
  startTask(w, 'T-001', 1);
  approveFixture(w.ctx, 'm1', []);
  w.repo.write('src/rework.js', "'use strict';\nmodule.exports = (x) => x > 1;\n");
  w.repo.commit('rework of M1');
  approveFixture(w.ctx, 'm1', []);
  w.ctx.reload();
  assert.deepStrictEqual(sabotage.plan(w.ctx).files, [], 'the rework belongs to M1');
  startTask(w, 'T-003', 2);
  w.repo.write('src/two.js', "'use strict';\nmodule.exports = (x) => x > 2;\n");
  w.repo.commit('code of M2');
  approveFixture(w.ctx, 'plan', ['docs/feat/plan.md#contract'], { milestones: 2 });
  approveFixture(w.ctx, 'm1', []);
  w.ctx.reload();
  const plan = sabotage.plan(w.ctx);
  assert.deepStrictEqual([plan.milestone, plan.files.map((f) => f.file)], ['M2', ['src/two.js']]);
});

test('sabotage: a proof with 0 faults says why and never PASS; it does not count when the milestone changed code', async () => {
  const w = world();
  startTask(w, 'T-001', 1);
  assert.strictEqual(sabotage.gateLine(w.ctx), null);
  assert.strictEqual(sabotage.emptyProof(w.ctx), null, 'no proof yet: the done list says so');
  w.ctx.append('sabotage.run', { milestone: 'M1', tree: w.ctx.live.tree(), ok: true, control: 'green', planned: 0, killed: 0, guards: [] });
  assert.strictEqual(sabotage.emptyProof(w.ctx), 'sabotage: the proof of M1 has 0 planted faults, but M1 changed 2 code files. Run: forgectl sabotage plan');
  assert.strictEqual(sabotage.gateLine(w.ctx), null);
  w.ctx.append('sabotage.run', { milestone: 'M1', tree: w.ctx.live.tree(), ok: true, control: 'green', planned: 4, killed: 4, guards: [] });
  assert.strictEqual(sabotage.emptyProof(w.ctx), null);

  const tool = world();
  startTask(tool, 'T-001', 1);
  const copy = path.join(tool.ctx.feature.paths.approved, 'design', 'docs', 'feat', 'design.md');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  const profile = '# Design\n\n## DS-07 Quality profile\n\n| check | tool | command | report | source | mode | threshold |\n|---|---|---|---|---|---|---|\n| mutation | x | x | - | repo | gate | 60 |\n';
  fs.writeFileSync(copy, profile);
  tool.repo.write('docs/feat/design.md', profile);
  approveFixture(tool.ctx, 'design', ['docs/feat/design.md']);
  tool.repo.write('src/api.js', "'use strict';\nmodule.exports = (user) => user.permissions.includes('x');\n");
  tool.repo.commit('a guard');
  tool.ctx.reload();
  const due = sabotage.plan(tool.ctx);
  assert.deepStrictEqual([due.logic, due.guards.length > 0], [0, true], JSON.stringify(due));
  tool.ctx.append('sabotage.run', { milestone: 'M1', tree: tool.ctx.live.tree(), ok: true, control: 'green', planned: 0, killed: 0, guards: [] });
  assert.match(sabotage.emptyProof(tool.ctx), /^sabotage: the proof of M1 has 0 planted faults, but M1 changed 3 code files\./, 'a guard fault is due next to the mutation tool');
  assert.strictEqual(sabotage.gateLine(tool.ctx), null);

  const gone = world();
  startTask(gone, 'T-001', 1);
  approveFixture(gone.ctx, 'm1', []);
  fs.rmSync(path.join(gone.repo.top, 'src', 'old.js'));
  gone.repo.commit('remove old code');
  gone.ctx.reload();
  assert.match(sabotage.planLines(sabotage.plan(gone.ctx))[0], /^sabotage plan M2: 0 faults \(only removed code \(1 file\) since the start of the milestone, [0-9a-f]{7}\)\. Start no saboteur\.$/);
  gone.ctx.out.finish();
  assert.strictEqual(await command.run(gone.ctx, ['run']), 0);
  gone.ctx.out.finish();
  assert.ok(!/PASS/.test(gone.text()), gone.text());
  assert.match(sabotage.gateLine(gone.ctx), /^Planted faults: none, only removed code \(1 file\) since the start of the milestone, [0-9a-f]{7}$/);
});

test('sabotage: a guard fault is due when the milestone adds such a guard, and once only', () => {
  const w = world();
  w.repo.write('src/api.js', "'use strict';\nfunction cancel(user) {\n  if (!user.permissions.includes('cancel')) throw new Error('forbidden');\n  return true;\n}\nmodule.exports = { cancel };\n");
  w.repo.commit('guard');
  assert.deepStrictEqual(sabotage.plan(w.ctx).guards, ['authz']);
  w.ctx.append('sabotage.run', { milestone: 'M1', ok: true, guards: ['authz'] });
  assert.deepStrictEqual(sabotage.plan(w.ctx).guards, []);
});

test('sabotage: tier S has no sabotage run', () => {
  const w = world({ tier: 'S' });
  const plan = sabotage.plan(w.ctx);
  assert.deepStrictEqual([plan.logic, plan.guards.length], [0, 0]);
  assert.match(sabotage.planLines(plan)[0], /0 faults/);
});

test('sabotage: control, killed, survived, invalid, timeout, restore, main tree untouched; then the retry round', async () => {
  const w = world();
  const before = mainState(w);
  const result = await sabotage.run(w.ctx, { faults: [BOUND, ZERO, SYNTAX, HANG], minTimeoutMs: 1500 });
  assert.deepStrictEqual(result.faults.map((f) => [f.id, f.verdict]), [['F1', 'killed'], ['F2', 'survived'], ['F3', 'invalid'], ['F4', 'killed-timeout']]);
  assert.deepStrictEqual(result.faults[0].by, ['BR-007.3 gold at 100']);
  assert.strictEqual(result.faults[0].at, 'src/calc.js:3');
  assert.ok(result.faults.every((f) => f.restored === true));
  assert.deepStrictEqual([result.control.state, result.control.total], ['green', 4]);
  assert.strictEqual(result.ok, false, 'a survived fault is red');
  assert.strictEqual(result.mainUntouched, true);
  assert.deepStrictEqual(mainState(w), before);
  assert.strictEqual(liveWorktrees(w), 1, 'the throwaway worktree is gone');
  const entries = created.list(w.ctx, { live: false }).filter((item) => item.kind === 'worktree');
  assert.strictEqual(entries.length, 1, 'the worktree was written to created.jsonl');
  assert.strictEqual(entries[0].removed, true);
  assert.ok(!entries[0].ref.startsWith(w.repo.top), 'the worktree is outside the repository');
  assert.strictEqual(created.list(w.ctx).filter((item) => item.kind === 'worktree').length, 0);

  const file = sabotage.evidenceFile(w.ctx, 'M1');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.strictEqual(saved.faults[1].find, 'x > 0');
  assert.strictEqual(saved.mainUntouched, true);
  assert.strictEqual(saved.ok, undefined);
  const event = store.lastEvent(w.ctx, 'sabotage.run').data;
  assert.deepStrictEqual(
    [event.milestone, event.ok, event.control, event.planned, event.killed, event.killedTimeout, event.survived, event.invalid, event.mainUntouched, event.file],
    ['M1', false, 'green', 4, 1, 1, 1, 1, true, 'evidence/sabotage-M1.json'],
  );
  assert.ok(typeof event.tree === 'string' && event.tree.length > 0);

  const lines = sabotage.resultLines(result);
  assert.match(lines[0], /^sabotage M1: control green \(4 tests, \d+ s\)\. 4 faults: 1 killed, 1 killed by timeout, 1 survived, 1 invalid: RED$/);
  assert.ok(lines.some((line) => /F2 .*SURVIVED {2}\(sign of zero\)/.test(line)));
  assert.ok(lines.includes('main tree untouched: yes. worktree removed: yes.'));
  assert.match(lines[lines.length - 1], /^next: add a test for F2 /);
  assert.ok(sabotage.mdSection(w.ctx).some((row) => row.startsWith('| M1 | F2 | logic | src/audit.js:3 | survived |')));

  w.repo.write('run-tests.js', suiteSource(true));
  w.repo.commit('test for the sign of zero');
  const again = await sabotage.run(w.ctx, { faults: [BOUND, ZERO, SYNTAX, SIGN], retry: true, minTimeoutMs: 1500 });
  assert.deepStrictEqual(again.faults.map((f) => [f.id, f.verdict]), [['F1', 'killed'], ['F4', 'killed-timeout'], ['F2', 'killed'], ['F6', 'killed']]);
  assert.strictEqual(again.ok, true);
  assert.match(sabotage.resultLines(again)[0], /4 faults: 3 killed, 1 killed by timeout: PASS$/);
  assert.strictEqual(store.lastEvent(w.ctx, 'sabotage.run').data.ok, true);
});

test('sabotage: a red control run stops before any fault', async () => {
  const w = world();
  w.repo.write('src/broken.txt', 'x\n');
  w.repo.commit('a failing test');
  const before = mainState(w);
  const err = await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, SIGN] }), 'ECONTROL', /^sabotage: the control run is not green \(red\)\. Fix the suite first\. No fault was planted\.$/);
  assert.strictEqual(err.state, 'red');
  assert.deepStrictEqual(mainState(w), before);
  assert.strictEqual(fs.existsSync(sabotage.evidenceFile(w.ctx, 'M1')), false);
  const event = store.lastEvent(w.ctx, 'sabotage.run').data;
  assert.deepStrictEqual([event.ok, event.control, event.killed], [false, 'red', 0]);
  assert.strictEqual(liveWorktrees(w), 1);
});

test('sabotage: a suite with no result file is an invalid run', async () => {
  const w = world({ task: 'node check.js' });
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, SIGN] }), 'ECONTROL', /\(no-result\)/);
});

test('sabotage: refusals before the worktree is made', async () => {
  const w = world();
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO] }), 'ECOUNT', /^sabotage: 2 faults given, 4 needed \(see forgectl sabotage plan\)\.$/);
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, { id: 'F9', file: 'tests/calc.test.js', find: 'one = 1', replace: 'one = 2' }] }), 'EFAULT', /^sabotage: fault F9: the file is a test file\.$/);
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, { id: 'F9', file: 'dev', find: 'exit 0', replace: 'exit 1' }] }), 'EFAULT', /fault F9: the file is a protected file\.$/);
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, { id: 'F9', file: 'src/old.js', find: 'x + 1', replace: 'x - 1' }] }), 'EFAULT', /fault F9: the file is not changed in this range\.$/);
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, { ...SIGN, suite: 'attack' }] }), 'EFAULT', /suite attack needs the attack line/);
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, TIER, HANG, ZERO] }), 'EFAULT', /3 logic faults in src\/calc\.js: at most 2 per file/);
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, SIGN], retry: true }), 'ERETRY');
  w.repo.write('.claude/worktrees/agent-ta1/src/calc.js', 'left by the test author\n');
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO] }), 'ECOUNT', null);
  fs.rmSync(path.join(w.repo.top, '.claude', 'worktrees'), { recursive: true, force: true });
  w.repo.write('src/calc.js', w.repo.read('src/calc.js') + '\n');
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, SIGN] }), 'EDIRTY', /^sabotage: uncommitted changes outside docs\/feat\/\. Commit first: the worktree is made from HEAD\.$/);
  assert.strictEqual(created.list(w.ctx, { live: false }).filter((item) => item.kind === 'worktree').length, 0, 'no worktree was made');
  assert.strictEqual(store.lastEvent(w.ctx, 'sabotage.run'), null);
});

test('sabotage: no run when a data target is not local', async () => {
  const w = world();
  w.repo.write('appsettings.json', JSON.stringify({ ConnectionStrings: { Main: 'Server=db.prod.example.com;Database=shop;Integrated Security=true' } }));
  w.repo.commit('a remote database');
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, SIGN] }), 'ETARGETS', /^sabotage: data targets are not all local \(forgectl targets\)\. No run\.$/);
});

test('sabotage: the throwaway checkout is a shared clone, so it works when .git cannot get a worktrees folder', async () => {
  const w = world({ audit: true });
  const gitDir = path.join(w.repo.top, '.git');
  fs.mkdirSync(w.ctx.tempRoot, { recursive: true });
  created.list(w.ctx, {});
  const mode = fs.statSync(gitDir).mode & 0o777;
  fs.chmodSync(gitDir, 0o555);
  let done;
  try {
    done = await sabotage.withWorktree(w.ctx, 'canary', [], async (dir) => [fs.readFileSync(path.join(dir, 'src', 'calc.js'), 'utf8'), fs.statSync(path.join(dir, '.git')).isDirectory()]);
  } finally {
    fs.chmodSync(gitDir, mode);
  }
  assert.deepStrictEqual(done.value, [w.repo.read('src/calc.js'), true]);
  assert.deepStrictEqual([done.removed, done.mainUntouched], [true, true]);
  assert.ok(!fs.existsSync(path.join(gitDir, 'worktrees')));
  assert.strictEqual(liveWorktrees(w), 1);
});

test('sabotage: a leftover worktree of a dead session is removed by the next run', async () => {
  const w = world({ audit: true });
  const old = path.join(w.ctx.tempRoot, 'sabotage-old');
  created.add(w.ctx, { kind: 'worktree', path: old, scope: 'run', meta: { purpose: 'sabotage', links: [] } });
  fs.mkdirSync(w.ctx.tempRoot, { recursive: true });
  w.repo.git(['worktree', 'add', '--detach', '-q', old, 'HEAD']);
  fs.writeFileSync(path.join(old, 'src', 'calc.js'), 'broken');
  assert.strictEqual(liveWorktrees(w), 2);
  const result = await sabotage.run(w.ctx, { faults: [BOUND, TIER, SIGN, ZERO] });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(fs.existsSync(old), false);
  assert.strictEqual(liveWorktrees(w), 1);
});

test('sabotage: git-ignored folders of the recipe are linked into the worktree and the link target survives', async () => {
  const w = world({ audit: true, recipe: { steps: [], canaries: [], worktreeLinks: ['deps'], worktreePrepare: null } });
  w.repo.write('.gitignore', 'results/\ndeps/\n');
  w.repo.write('src/calc.js', w.repo.read('src/calc.js').replace("'use strict';", "'use strict';\nrequire('../deps/lib.js');"));
  w.repo.commit('needs deps');
  w.repo.write('deps/lib.js', 'module.exports = 1;\n');
  const result = await sabotage.run(w.ctx, { faults: [BOUND, TIER, SIGN, ZERO] });
  assert.strictEqual(result.control.state, 'green', 'the suite needs the linked folder');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(w.repo.read('deps/lib.js'), 'module.exports = 1;\n');
});

function toFinish(w) {
  approveFixture(w.ctx, 'm1', {});
  approveFixture(w.ctx, 'm2', {});
  w.ctx.reload();
  assert.deepStrictEqual([w.ctx.state().phase, w.ctx.state().milestone], ['finish', null]);
}

test('sabotage: phase finish with no code change renews the proof for the new code tree with no fault file', async () => {
  const w = world();
  toFinish(w);
  w.repo.write('README.md', '# app\n\n    node run-tests.js\n');
  w.repo.commit('docs: readme');
  w.ctx.reload();
  const plan = sabotage.plan(w.ctx);
  assert.deepStrictEqual([plan.milestone, plan.logic, plan.guards, plan.files, plan.reason], ['finish', 0, [], [], undefined]);
  assert.deepStrictEqual(sabotage.planLines(plan), [
    `sabotage plan finish: 0 faults (no code file changed since the last milestone gate, ${sabotage.plan(w.ctx).from.slice(0, 7)}). Start no saboteur.`,
    'record the proof for this code tree: forgectl sabotage run',
  ]);
  assert.strictEqual(await command.run(w.ctx, ['run']), 0);
  const event = store.lastEvent(w.ctx, 'sabotage.run').data;
  assert.deepStrictEqual([event.milestone, event.ok, event.planned, event.control, event.tree], ['finish', true, 0, 'green', w.ctx.live.tree()]);
  w.ctx.out.finish();
  assert.match(w.text(), /^sabotage finish: control green \(4 tests, .*\)\. 0 faults planted: no code file changed since the last milestone gate, [0-9a-f]{7}\. The tests ran once and the proof is recorded\.$/m);
});

test('sabotage: phase finish asks for faults only in the code changed after the last milestone gate', async () => {
  const w = world({ audit: true });
  toFinish(w);
  w.repo.write('src/audit.js', "'use strict';\nfunction sign(x) {\n  return x > 0 ? 'plus' : 'minus';\n}\nmodule.exports = { sign, name: 'audit' };\n");
  w.repo.commit('fix: a finish task');
  w.ctx.reload();
  const plan = sabotage.plan(w.ctx);
  assert.deepStrictEqual([plan.milestone, plan.logic, plan.files.map((f) => f.file)], ['finish', 2, ['src/audit.js']]);
  await assert.rejects(async () => command.run(w.ctx, ['run']), (err) => err.exit === 2 && /usage/.test(err.message), 'faults are due: a fault file is needed');
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO] }), 'EFAULT', /F1/);
  const result = await sabotage.run(w.ctx, { faults: [ZERO, SIGN] });
  assert.deepStrictEqual([result.milestone, result.ok, result.faults.map((f) => f.verdict)], ['finish', true, ['killed', 'killed']]);
  assert.ok(sabotage.mdSection(w.ctx).some((line) => line.startsWith('| finish | F2 | logic |')));
});

test('sabotage: a milestone with no changed code file records the proof with no fault file; tier S still refuses', async () => {
  const w = world();
  approveFixture(w.ctx, 'm1', []);
  startTask(w, 'T-003', 2);
  w.repo.write('notes.txt', 'no code\n');
  w.repo.commit('chore: notes');
  w.ctx.reload();
  assert.match(sabotage.planLines(sabotage.plan(w.ctx))[0], /^sabotage plan M2: 0 faults \(no code file changed since the start of the milestone, [0-9a-f]{7}\)\. Start no saboteur\.$/);
  assert.strictEqual(await command.run(w.ctx, ['run']), 0);
  assert.deepStrictEqual([store.lastEvent(w.ctx, 'sabotage.run').data.ok, store.lastEvent(w.ctx, 'sabotage.run').data.planned], [true, 0]);
  const small = world({ tier: 'S' });
  await assert.rejects(async () => command.run(small.ctx, ['run']), (err) => err.exit === 1 && /^sabotage: no open milestone\.$/.test(err.message));
  assert.strictEqual(sabotage.planLines(sabotage.plan(small.ctx))[0], 'sabotage plan -: 0 faults (no open milestone). Nothing is due.');
});

test('sabotage command: plan, run, usage, and the fault file', async () => {
  const w = world({ audit: true });
  assert.strictEqual(command.name, 'sabotage');
  assert.strictEqual(await command.run(w.ctx, ['plan']), 0);
  w.ctx.out.finish();
  assert.match(w.text(), /^sabotage plan M1: 4 logic faults, 0 guard faults$/m);

  for (const argv of [[], ['run'], ['run', '--from'], ['plan', 'x'], ['run', '--from', 'a', '--nope'], ['other']]) {
    await assert.rejects(async () => command.run(w.ctx, argv), (err) => err.exit === 2 && /usage/.test(err.message), JSON.stringify(argv));
  }
  const rel = 'docs/feat/.forge-in/faults.json';
  await assert.rejects(command.run(w.ctx, ['run', '--from', rel]), (err) => err.exit === 1 && /does not exist/.test(err.message));
  w.repo.write(rel, '{not json');
  await assert.rejects(command.run(w.ctx, ['run', '--from', rel]), (err) => err.exit === 1 && /is not JSON/.test(err.message));
  w.repo.write(rel, JSON.stringify({ faults: [BOUND] }));
  await assert.rejects(command.run(w.ctx, ['run', '--from', rel]), (err) => err.exit === 1 && /^sabotage: 1 faults given, 4 needed/.test(err.message));
  await assert.rejects(command.run(w.ctx, ['run', '--from', path.join(os.tmpdir(), 'faults.json')]), (err) => err.exit === 1 && /inside the repository/.test(err.message));

  w.repo.write(rel, JSON.stringify({ faults: [BOUND, ZERO, SIGN, { id: 'F8', file: 'src/calc.js', find: 'return 0;', replace: 'return 0 * 1;', why: 'same result' }] }));
  w.out.length = 0;
  assert.strictEqual(await command.run(w.ctx, ['run', '--from', rel]), 1);
  assert.ok(fs.existsSync(path.join(w.repo.top, rel)), 'the fault file stays for --retry after a red run');

  w.repo.write(rel, JSON.stringify({ faults: [BOUND, TIER, SIGN, ZERO] }));
  await assert.rejects(command.run(w.ctx, ['run', '--from', rel]), (err) => err.exit === 1 && /^sabotage: F8 survived the last run\. .*forgectl diffcheck reason F8 <why>/.test(err.message));
  require('../scripts/lib/diffcheck').explain(w.ctx, 'F8', 'equivalent: 0 * 1 is 0');
  assert.strictEqual(await command.run(w.ctx, ['run', '--from', rel]), 0);
  assert.strictEqual(fs.existsSync(path.join(w.repo.top, rel)), false, 'the fault file is deleted after a pass');
  w.ctx.out.finish();
  assert.match(w.text(), /1 survived: RED/);
  assert.match(w.text(), /4 faults: 4 killed: PASS/);
});

test('saboteur brief: the plan output, the limits and the fault file form', () => {
  const w = world();
  assert.strictEqual(brief.role, 'saboteur');
  const result = brief.build(w.ctx, {});
  assert.strictEqual(result.mode, 'faults');
  for (const name of ['task', 'inputs', 'limits', 'output']) {
    assert.ok(result.sections[name].length > 0 && result.sections[name].every((line) => typeof line === 'string' && !/[\r\n]/.test(line)), name);
  }
  assert.ok(result.sections.inputs.includes('  sabotage plan M1: 4 logic faults, 0 guard faults'));
  assert.ok(result.sections.limits.some((line) => line.includes('Write only docs/feat/.forge-in/faults.json')));
  assert.ok(result.sections.output.some((line) => line.startsWith('{"faults":[')));
  const replace = brief.build(w.ctx, { mode: 'replace', part: 'F3' });
  assert.ok(replace.sections.task.some((line) => line.includes('Replace only these faults, each with a new id: F3')));
  assert.throws(() => brief.build(w.ctx, { mode: 'nope' }), (err) => err.exit === 2);
  const small = world({ tier: 'S' });
  assert.throws(() => brief.build(small.ctx, {}), (err) => err.exit === 1 && /0 faults are due/.test(err.message));
});

test('sabotage guide: head lines, size, the commands', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'guides', 'sabotage.md'), 'utf8');
  const lines = text.split(/\r?\n/);
  assert.match(lines[0], /^Used by: /);
  assert.match(lines[1], /^Reads: /);
  assert.match(lines[2], /^Exit: /);
  assert.ok(lines.length <= 150);
  for (const word of ['forgectl sabotage plan', 'forgectl sabotage run --from', '--retry', 'forge:saboteur', 'Never plant a fault by hand']) assert.ok(text.includes(word), word);
  assert.ok(!/[^\x00-\x7F]/.test(text), 'plain ASCII');
});

test('sabotage: the recipe is found from the stack tags that intake stores', () => {
  const root = path.join(__dirname, '..');
  const of = (extra) => sabotage.recipe({ pluginRoot: root, feature: { control: { extra } } });
  assert.deepStrictEqual(of({ stack: ['dotnet', 'docker'] }).worktreePrepare, ['dotnet', 'restore', '--locked-mode']);
  assert.deepStrictEqual(of({ stack: ['typescript', 'node'] }).worktreePrepare[0], { ifFile: 'package-lock.json', command: ['npm', 'ci', '--ignore-scripts'] });
  assert.deepStrictEqual(of({ stack: 'ts-node-react' }).canaries.map((c) => c.step), ['format', 'lint', 'unit-tests']);
  assert.deepStrictEqual(of({ recipe: 'generic', stack: ['dotnet'] }).canaries, []);
  assert.deepStrictEqual(of({ stack: ['go'] }).canaries, []);
  assert.deepStrictEqual(of(undefined).steps.map((step) => step.check), ['secrets']);
});

test('sabotage: the prepare command of the ts recipe follows the lock file; no lock and no dependencies skips it', () => {
  const rec = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'recipes', 'ts-node-react', 'quality.json'), 'utf8'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-prepare-'));
  try {
    const pick = (files) => {
      for (const name of fs.readdirSync(dir)) fs.rmSync(path.join(dir, name));
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
      const argv = sabotage.prepareCommand(rec, dir);
      return argv ? argv.join(' ') : null;
    };
    assert.strictEqual(pick({ 'package.json': '{"name":"toy"}' }), null);
    assert.strictEqual(pick({ 'package.json': '{"name":"toy","devDependencies":{}}' }), null);
    assert.strictEqual(pick({}), null);
    assert.strictEqual(pick({ 'package.json': '{}', 'package-lock.json': '{}' }), 'npm ci --ignore-scripts');
    assert.strictEqual(pick({ 'package.json': '{}', 'pnpm-lock.yaml': '' }), 'pnpm install --frozen-lockfile --ignore-scripts');
    assert.strictEqual(pick({ 'package.json': '{}', 'yarn.lock': '' }), 'yarn install --frozen-lockfile');
    assert.strictEqual(pick({ 'package.json': '{"dependencies":{"left-pad":"1.3.0"}}' }), 'npm install --ignore-scripts --no-audit --no-fund');
    assert.deepStrictEqual(sabotage.prepareCommand({ worktreePrepare: ['dotnet', 'restore', '--locked-mode'] }, dir), ['dotnet', 'restore', '--locked-mode']);
    assert.strictEqual(sabotage.prepareCommand({ worktreePrepare: [] }, dir), null);
    assert.strictEqual(sabotage.prepareCommand({ worktreePrepare: null }, dir), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sabotage: an equivalent survived fault is accepted with diffcheck reason: shown as weakened, the retry round passes without a new test', async () => {
  const w = world();
  const diffcheck = require('../scripts/lib/diffcheck');
  const first = await sabotage.run(w.ctx, { faults: [BOUND, ZERO, SYNTAX, HANG], minTimeoutMs: 1500 });
  assert.deepStrictEqual(first.faults.map((f) => [f.id, f.verdict]), [['F1', 'killed'], ['F2', 'survived'], ['F3', 'invalid'], ['F4', 'killed-timeout']]);
  const open = diffcheck.weakenedOpen(w.ctx).filter((item) => item.kind === 'fault-survived');
  assert.deepStrictEqual(open.map((item) => [item.key, item.file, item.reason]), [['F2', 'src/audit.js:3', '']]);
  await rejects(sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, SIGN] }), 'ESURVIVOR', /^sabotage: F2 survived the last run\./);
  assert.throws(() => diffcheck.explain(w.ctx, 'F1', 'killed, not survived'), { code: 'EKEY' });
  diffcheck.explain(w.ctx, 'F2', 'equivalent: no amount is exactly 0 here');
  assert.strictEqual(store.lastEvent(w.ctx, 'weakened.explained').data.key, 'fault:M1:F2');
  assert.deepStrictEqual(diffcheck.weakenedOpen(w.ctx).filter((item) => item.kind === 'fault-survived').map((item) => item.reason), ['equivalent: no amount is exactly 0 here']);
  const again = await sabotage.run(w.ctx, { faults: [BOUND, ZERO, SYNTAX, TIER], retry: true, minTimeoutMs: 1500 });
  assert.deepStrictEqual(again.faults.map((f) => [f.id, f.verdict]), [['F1', 'killed'], ['F2', 'survived'], ['F4', 'killed-timeout'], ['F5', 'killed']]);
  assert.strictEqual(again.ok, true);
  assert.strictEqual(store.lastEvent(w.ctx, 'sabotage.run').data.ok, true);
});

test('sabotage: the control run makes the start folder of the "results" glob, so a reporter that does not make it still writes its file', async () => {
  const w = world();
  w.repo.write('run-tests.js', w.repo.read('run-tests.js').replace("fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });", ''));
  w.repo.commit('the suite does not make its results folder');
  const suite = { id: 'F7', kind: 'logic', file: 'run-tests.js', find: 'failed += 1', replace: 'failed += 2' };
  const result = await sabotage.run(w.ctx, { faults: [BOUND, ZERO, TIER, SIGN, suite] });
  assert.deepStrictEqual([result.control.state, result.control.total], ['green', 4]);
});
