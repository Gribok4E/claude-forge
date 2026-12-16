'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loop = require('./fixtures/05b-task-loop/loop');
const walk = require('./fixtures/05c-verify-gate-done/walk');
const { ctxFor } = require('./helpers/store');
const command = require('../scripts/commands/verify');
const baselineLib = require('../scripts/lib/baseline');
const evidence = require('../scripts/lib/evidence');
const store = require('../scripts/lib/store');

const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const M1 = ['T-001', 'T-002', 'T-003'];

function make(options) {
  const toy = walk.makeWalk(options);
  toys.push(toy);
  return toy;
}

function ready(options) {
  const toy = make(options);
  walk.tasksDone(toy, M1, 1);
  return toy;
}

function verify(toy, argv, deps) {
  return walk.runCommand(toy, 'verify', (ctx) => command.runWith(ctx, argv, deps || { modules: walk.NO_MODULES, stage: 1 }));
}

function records(toy, filter) {
  return evidence.list(ctxFor(toy.repo), filter || {});
}

function events(toy, type) {
  return store.events(ctxFor(toy.repo), { type });
}

test('verify: parseArgs reads every mode and refuses a mix', () => {
  assert.deepStrictEqual(command.parseArgs(['--milestone', 'M2']), { mode: 'milestone', task: null, milestone: 'M2', text: null, ids: [] });
  assert.strictEqual(command.parseArgs(['--milestone']).milestone, null);
  assert.strictEqual(command.parseArgs(['--task', 'T-012']).task, 'T-012');
  assert.strictEqual(command.parseArgs(['--final']).mode, 'final');
  assert.deepStrictEqual(command.parseArgs(['--not-verified', 'not measured', '--ids', 'AC-014.5, R-001']).ids, ['AC-014.5', 'R-001']);
  for (const bad of [[], ['--final', '--status'], ['--task', 'x'], ['--milestone', 'two'], ['--nope'], ['M1'], ['--final', '--ids', 'a'], ['--task']]) {
    assert.throws(() => command.parseArgs(bad), (err) => err.exit === 2, JSON.stringify(bad));
  }
});

test('verify --milestone: green run, one record, one event, verify.md; a missing step module is skipped and listed as not verified', async () => {
  const toy = ready();
  const r = await verify(toy, ['--milestone', 'M1']);
  assert.strictEqual(r.code, 0, r.lines.join('\n') + (r.error || ''));
  assert.match(r.lines[0], /^M1 verify \(run r-0001\)   tree [0-9a-f]{7}   plan contract ok$/);
  assert.ok(r.lines.some((line) => /^ 1 state\s+ok/.test(line)));
  assert.ok(r.lines.some((line) => /check\s+ok\s+5 tests, 0 failed/.test(line)), r.lines.join('\n'));
  assert.ok(r.lines.includes('RESULT: green.'));
  assert.ok(r.lines.some((line) => /^not verified \(step skipped\): lessons, diffcheck, stacklint, /.test(line)));
  assert.match(r.lines[r.lines.length - 1], /^log: .*r-0001\.log$/);
  assert.ok(r.lines.length <= 40);

  const [record] = records(toy, { scope: 'milestone' });
  assert.strictEqual(record.status, 'green');
  assert.strictEqual(record.finished, true);
  assert.strictEqual(record.milestone, 1);
  assert.deepStrictEqual(record.steps.map((step) => step.id), ['state', 'frozen', 'lessons', 'diffcheck', 'stacklint', 'check', 'observe', 'rules-export', 'rules-routes', 'guide', 'drill', 'down', 'coverage', 'canary', 'trace']);
  assert.strictEqual(record.steps.find((step) => step.id === 'diffcheck').status, 'skipped');
  assert.ok(record.notVerified.includes('diffcheck: not verified (forge stage 2)'));
  assert.strictEqual(record.ids['AC-001.2'][0].step, 'check');

  const [event] = events(toy, 'verify.recorded');
  assert.deepStrictEqual(
    { scope: event.data.scope, milestone: event.data.milestone, verdict: event.data.verdict, ok: event.data.ok, tree: event.data.tree, run: event.data.run },
    { scope: 'milestone', milestone: 1, verdict: 'green', ok: true, tree: record.tree, run: 'r-0001' },
  );
  assert.strictEqual(event.data.counts.total, 5);
  const [trace] = events(toy, 'trace.run');
  assert.deepStrictEqual(trace.data, { ok: true, tree: record.tree, upTo: 1, missing: [] });
  assert.strictEqual(store.evidenceState(ctxFor(toy.repo), { milestone: 1 }), 'fresh');
  assert.match(fs.readFileSync(path.join(toy.top, 'docs', 'toy', 'verify.md'), 'utf8'), /- M1: green, run r-0001/);

  const again = await verify(toy, ['--milestone', 'M1']);
  assert.strictEqual(again.code, 0);
  assert.match(again.lines[0], /^M1 verify: reused r-0001 /);
  assert.strictEqual(records(toy, { scope: 'milestone' }).length, 1);
  assert.strictEqual(events(toy, 'verify.recorded').length, 1);
});

test('verify --milestone: stops at the first red, still runs down; then mixed, then green with the mark flaky', async () => {
  const toy = ready();
  const red = await loop.withMode('failfirst', () => verify(toy, ['--milestone', 'M1']));
  assert.strictEqual(red.code, 1);
  assert.ok(red.lines.some((line) => /check\s+RED\s+5 tests, 1 failed/.test(line)), red.lines.join('\n'));
  assert.ok(red.lines.some((line) => /^RESULT: red at step check\. Steps not run: observe, .*coverage, canary, trace$/.test(line)), red.lines.join('\n'));
  const [first] = records(toy);
  const status = (id) => first.steps.find((step) => step.id === id).status;
  assert.strictEqual(status('down'), 'green');
  assert.strictEqual(status('trace'), 'not-run');
  assert.strictEqual(status('check'), 'red');
  assert.strictEqual(first.status, 'red');
  const [event] = events(toy, 'verify.recorded');
  assert.deepStrictEqual({ ok: event.data.ok, verdict: event.data.verdict, step: event.data.step }, { ok: false, verdict: 'red', step: 'check' });
  assert.deepStrictEqual([event.data.reason, event.data.text], ['1 failed', '1 failed'], 'free text when no code fits');
  assert.strictEqual(store.evidenceState(ctxFor(toy.repo), { milestone: 1 }), 'red');

  const mixed = await verify(toy, ['--milestone', 'M1']);
  assert.strictEqual(mixed.code, 1);
  assert.ok(mixed.lines.some((line) => /^RESULT: mixed\. 1 tests failed in r-0001 and pass now with no code change/.test(line)), mixed.lines.join('\n'));
  assert.strictEqual(events(toy, 'verify.recorded')[1].data.ok, false);
  const mixedEvent = events(toy, 'verify.recorded')[1].data;
  assert.strictEqual(mixedEvent.reason, 'mixed-rerun');
  assert.strictEqual(mixedEvent.text, 'mixed: 1 tests failed in r-0001 and pass now with no code change');
  const causes = require('../scripts/lib/causes');
  assert.strictEqual(causes.findRule({ type: 'verify.recorded', data: mixedEvent }, causes.load(path.join(__dirname, '..'))).rule, 'verify-mixed');

  const flaky = await verify(toy, ['--milestone', 'M1']);
  assert.strictEqual(flaky.code, 0, flaky.lines.join('\n'));
  assert.ok(flaky.lines.some((line) => /^RESULT: green\.   flaky: /.test(line)));
  assert.strictEqual(records(toy)[0].flaky.length, 1);
});

test('verify: the state rules refuse before a run and write no record', async () => {
  const toy = make();
  const refusal = async (argv) => (await verify(toy, argv)).error;
  assert.strictEqual(await refusal(['--milestone', 'M1']), 'tasks of M1 not done: T-001, T-002, T-003');
  assert.strictEqual(await refusal(['--milestone', 'M2']), 'M1 is not approved. Run: forgectl propose m1, then the user types the line that it prints');
  assert.strictEqual(await refusal(['--final']), '--final needs every milestone approved. Open: M1, M2');
  assert.strictEqual(await refusal(['--milestone', 'M7']), 'the plan has no milestone M7');

  ctxFor(toy.repo).append('task.started', { task: 'T-001', milestone: 1, enabling: true, checkout: '.' });
  assert.strictEqual(await refusal(['--milestone', 'M1']), 'open task: T-001 (started). A milestone verify needs every task of M1 done.');

  const taken = make();
  ctxFor(taken.repo).append('feature.updated', { extra: { adopted: true } });
  assert.strictEqual((await verify(taken, ['--milestone', 'M1'])).error, 'tasks of M1 not done: T-001, T-002, T-003. This feature was adopted: forgectl task start T-001 (a task with a commit counts as done, then the next one)');

  const dirty = ready();
  dirty.write('src/new.txt', 'x\n');
  assert.strictEqual((await verify(dirty, ['--milestone', 'M1'])).error, 'uncommitted code: src/new.txt. Evidence is for committed code.');
  fs.rmSync(path.join(dirty.top, 'src', 'new.txt'));
  fs.rmSync(baselineLib.file(ctxFor(dirty.repo)));
  assert.strictEqual((await verify(dirty, ['--milestone', 'M1'])).error, 'the baseline is not fresh: no baseline is recorded. Run: forgectl baseline run');
  baselineLib.write(ctxFor(dirty.repo), baselineLib.emptyRecord(ctxFor(dirty.repo).feature.control.base.sha));

  const release = command.takeLock(ctxFor(dirty.repo));
  const locked = await verify(dirty, ['--milestone', 'M1']);
  assert.match(locked.error, new RegExp(`^verify is already running \\(pid ${process.pid}, since \\d\\d:\\d\\d\\)\\. Wait for it\\.$`));
  release();

  const plan = path.join(dirty.top, 'docs', 'toy', 'plan.md');
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('timeout: 60', 'timeout: 61'));
  assert.strictEqual((await verify(dirty, ['--milestone', 'M1'])).error, 'the verify commands changed after the plan approval: the user types /forge:change');
  assert.strictEqual(records(dirty).length, 0);
  assert.strictEqual(records(toy).length, 0);
});

test('verify: a lock of a dead process is taken over', () => {
  const toy = make();
  const ctx = ctxFor(toy.repo);
  const dir = path.join(ctx.feature.dir, 'verify.lock');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pid'), '2147483646 2026-12-06T14:02:11.000Z\n');
  const release = command.takeLock(ctx);
  assert.match(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), new RegExp(`^${process.pid} `));
  release();
  assert.strictEqual(fs.existsSync(dir), false);
});

test('verify: a lock of a live pid is held while young; an old lock or pid 1 is taken over (the pid may be reused)', () => {
  const toy = make();
  const ctx = ctxFor(toy.repo);
  const dir = path.join(ctx.feature.dir, 'verify.lock');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pid'), `${process.ppid} 2026-12-04T10:00:00.000Z\n`);
  assert.throws(() => command.takeLock(ctx), (err) => err.code === 'EREFUSED' && /pid \d+, since 10:00/.test(err.message));
  const old = new Date(Date.now() - command.LOCK_MAX_MS - 60000);
  fs.utimesSync(dir, old, old);
  const release = command.takeLock(ctx);
  assert.match(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), new RegExp(`^${process.pid} `));
  release();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'pid'), '1 2026-12-04T10:00:00.000Z\n');
  command.takeLock(ctx)();
  assert.strictEqual(fs.existsSync(dir), false);
});

test('verify: a lock folder without a pid file is held while it is young; only its holder releases a lock', () => {
  const toy = make();
  const ctx = ctxFor(toy.repo);
  const dir = path.join(ctx.feature.dir, 'verify.lock');
  fs.mkdirSync(dir, { recursive: true });
  assert.throws(() => command.takeLock(ctx), (err) => err.code === 'EREFUSED' && err.message === 'verify is already running (it starts now). Wait for it.');
  assert.strictEqual(fs.existsSync(dir), true, 'the lock of the other taker stays');
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(dir, past, past);
  const release = command.takeLock(ctx);
  assert.match(fs.readFileSync(path.join(dir, 'pid'), 'utf8'), new RegExp(`^${process.pid} `));
  assert.strictEqual(fs.existsSync(dir + '.break'), false);

  fs.writeFileSync(path.join(dir, 'pid'), '1 2026-12-06T14:02:11.000Z\n');
  release();
  assert.strictEqual(fs.existsSync(dir), true, 'a lock that another process took over is not removed');
  fs.rmSync(dir, { recursive: true });
});

test('verify: a run that stops before its first command line still writes the log it prints; agent worktrees are no uncommitted code', async () => {
  const toy = ready({ milestoneLines: ['./dev check'] });
  toy.repo.git(['worktree', 'add', '--detach', '-q', path.join(toy.top, '.claude', 'worktrees', 'agent-ta1'), 'HEAD']);
  const modules = Object.assign({}, walk.NO_MODULES, { diffcheck: { run: () => ({ red: [{ kind: 'ci-line-mismatch', file: 'README.md' }], weakened: [], warn: [] }) } });
  const red = await verify(toy, ['--milestone', 'M1'], { modules, stage: 2 });
  assert.strictEqual(red.code, 1, red.error || red.lines.join('\n'));
  assert.ok(red.lines.some((line) => /^RESULT: red at step diffcheck\./.test(line)), red.lines.join('\n'));
  const last = red.lines[red.lines.length - 1];
  assert.match(last, /^log: \.git\/forge\/toy\/evidence\/r-\d{4}\.log$/);
  const text = fs.readFileSync(path.join(toy.top, ...last.slice(5).split('/')), 'utf8');
  assert.match(text, /diffcheck\s+RED\s+ci-line-mismatch README\.md/);
  assert.match(text, /RESULT: red at step diffcheck\./);
});

test('verify: old result files are ignored, and a run with no result file is red', async () => {
  const toy = ready({ milestoneLines: ['./dev quiet', './dev down'] });
  const old = path.join(toy.top, 'out', 'toy.xml');
  fs.mkdirSync(path.dirname(old), { recursive: true });
  fs.writeFileSync(old, '<testsuites><testsuite name="toy" tests="1"><testcase classname="toy" name="AC-001.1 old"/></testsuite></testsuites>');
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(old, past, past);
  const r = await verify(toy, ['--milestone', 'M1']);
  assert.strictEqual(r.code, 1);
  assert.ok(r.lines.some((line) => /quiet\s+RED\s+no result file/.test(line)), r.lines.join('\n'));
  assert.strictEqual(records(toy)[0].steps.find((step) => step.id === 'down').status, 'green');
});

test('verify: a code change during the run makes the record invalid', async () => {
  const toy = ready();
  const r = await loop.withMode('mutate', () => verify(toy, ['--milestone', 'M1']));
  assert.strictEqual(r.code, 1);
  assert.ok(r.lines.includes('RESULT: invalid. the code changed during the run. Run it again.'), r.lines.join('\n'));
  const [record] = records(toy);
  assert.strictEqual(record.status, 'invalid');
  assert.notStrictEqual(record.treeEnd, record.tree);
  assert.strictEqual(events(toy, 'verify.recorded')[0].data.ok, false);
});

test('verify --milestone: checks of other areas are steps: red stops, a throw is an error, a missing module is skipped', async () => {
  const toy = ready();
  const calls = [];
  const modules = Object.assign({}, walk.NO_MODULES, {
    diffcheck: { run: (ctx, options) => { calls.push(options); return { red: [{ key: 'k1', rule: 'test-deleted' }], weakened: [], warn: [] }; } },
  });
  const red = await verify(toy, ['--milestone', 'M1'], { modules, stage: 2 });
  assert.strictEqual(red.code, 1);
  assert.deepStrictEqual(calls, [{ scope: 'milestone', task: 'M1' }]);
  assert.ok(red.lines.some((line) => /diffcheck\s+RED\s+test-deleted/.test(line)), red.lines.join('\n'));
  assert.ok(red.lines.some((line) => /^RESULT: red at step diffcheck\. Steps not run: stacklint, check, /.test(line)));
  const [first] = records(toy);
  assert.strictEqual(first.steps.find((step) => step.id === 'lessons').status, 'skipped');
  assert.deepStrictEqual(first.steps.find((step) => step.id === 'lessons').notVerified, ['lessons is not installed']);
  assert.strictEqual(first.steps.find((step) => step.id === 'down').status, 'green');

  modules.diffcheck = { run: () => { throw new Error('the diff is too large'); } };
  const error = await verify(toy, ['--milestone', 'M1'], { modules, stage: 2 });
  assert.strictEqual(error.code, 1);
  assert.ok(error.lines.some((line) => /^RESULT: error at step diffcheck\./.test(line)), error.lines.join('\n'));

  modules.diffcheck = { run: () => ({ red: [], weakened: [], warn: [] }) };
  modules.coverage = { runFor: () => ({ measured: false, line: 'no coverage report' }) };
  modules['lesson-checks'] = { run: () => ({ ran: 1, hits: [{ id: 'L-004', level: 'warn', file: 'src/b.js', line: 1, text: 'name it' }], broken: [], blocked: false }) };
  const green = await verify(toy, ['--milestone', 'M1'], { modules, stage: 2 });
  assert.strictEqual(green.code, 0, green.lines.join('\n'));
  const at = green.lines.findIndex((line) => /^ \d lessons\s+ok/.test(line));
  assert.strictEqual(green.lines[at + 1], '      lesson check: warn L-004 src/b.js:1 name it', green.lines.join('\n'));
  const [last] = records(toy);
  assert.strictEqual(last.steps.find((step) => step.id === 'diffcheck').status, 'green');
  assert.strictEqual(last.steps.find((step) => step.id === 'lessons').status, 'green');
  assert.strictEqual(last.steps.find((step) => step.id === 'coverage').status, 'skipped');
  assert.ok(last.notVerified.some((line) => /^the step "coverage" did not measure: no coverage report$/.test(line)));
});

test('verify --milestone: a killed run is resumed after its green steps, the down line runs first', async () => {
  const toy = ready();
  const ctx = ctxFor(toy.repo);
  const contract = require('../scripts/lib/plandoc').loadContract(ctx, { approved: true });
  const hash = require('../scripts/lib/hash');
  const run = evidence.newRun(ctx, { kind: 'milestone', scope: 'milestone', milestone: 1, contract: contract.hash, baseline: hash.fileDocHash(baselineLib.file(ctx)) });
  run.record.steps = [{ id: 'state', owner: '05', status: 'green' }, { id: 'frozen', owner: '05', status: 'green' }, { id: 'lessons', owner: '08', status: 'skipped' }];
  run.save();
  const r = await verify(toy, ['--milestone', 'M1']);
  assert.strictEqual(r.code, 0, r.lines.join('\n'));
  assert.match(r.lines[0], /resumed after r-0001$/);
  assert.ok(/down-first\s+ok/.test(r.lines[1]), r.lines.join('\n'));
  const [record] = records(toy);
  assert.strictEqual(record.steps.find((step) => step.id === 'frozen').reused, 'r-0001');
  assert.strictEqual(record.steps.find((step) => step.id === 'lessons').reused, undefined);
  assert.strictEqual(record.steps.find((step) => step.id === 'check').reused, undefined);
});

test('verify --final: needs every milestone approved, runs in a clean checkout, and an ignored file cannot make it green', async () => {
  const toy = make({ files: { '.gitignore': 'out/\nlocal/\n', 'tests/m2.cases': 'AC-003.1 exports the value | local/export.txt | yes\n' } });
  toy.write('local/export.txt', 'yes\n');
  walk.tasksDone(toy, M1, 1);
  walk.tasksDone(toy, ['T-004'], 2);
  walk.approveGate(toy, 'm1');
  const m2 = await verify(toy, ['--milestone', 'M2']);
  assert.strictEqual(m2.code, 0, m2.lines.join('\n') + (m2.error || ''));
  assert.strictEqual((await verify(toy, ['--final'])).error, '--final needs every milestone approved. Open: M2');
  walk.approveGate(toy, 'm2');

  const red = await verify(toy, ['--final']);
  assert.strictEqual(red.code, 1, red.lines.join('\n') + (red.error || ''));
  assert.ok(red.lines.some((line) => /check\s+RED\s+5 tests, 1 failed/.test(line)), red.lines.join('\n'));
  assert.ok(red.lines.some((line) => /AC-003\.1 exports the value/.test(line)));
  const [record] = records(toy, { scope: 'final' });
  assert.strictEqual(record.clean, true);
  assert.strictEqual(events(toy, 'verify.recorded').pop().data.scope, 'final');
  const temp = ctxFor(toy.repo).tempRoot;
  assert.deepStrictEqual(fs.existsSync(temp) ? fs.readdirSync(temp).filter((name) => name.startsWith('final-')) : [], []);
  const listed = toy.repo.git(['worktree', 'list']);
  assert.strictEqual(String(typeof listed === 'string' ? listed : listed.stdout).trim().split('\n').length, 1);
});

test('verify --final: green for committed code; tier S has no milestone verify', async () => {
  const toy = make();
  walk.tasksDone(toy, M1, 1);
  walk.tasksDone(toy, ['T-004'], 2);
  walk.approveGate(toy, 'm1');
  walk.approveGate(toy, 'm2');
  const r = await verify(toy, ['--final']);
  assert.strictEqual(r.code, 0, r.lines.join('\n') + (r.error || ''));
  assert.match(r.lines[0], /^final verify \(run r-0001\)/);
  assert.ok(r.lines.includes('next: forgectl done'));
  assert.deepStrictEqual(events(toy, 'trace.run')[0].data.upTo, 'all');
  assert.strictEqual(store.evidenceState(ctxFor(toy.repo), { final: true }), 'fresh');
  assert.strictEqual(records(toy)[0].steps.some((step) => step.id === 'coldstart' && step.status === 'skipped'), true);

  const again = await verify(toy, ['--final']);
  assert.match(again.lines[0], /^final verify \(run r-0002\)/);

  const small = make({ tier: 'S' });
  assert.strictEqual((await verify(small, ['--milestone', 'M1'])).error, 'tier S has no milestone verify. Run: forgectl verify --final');
});

test('verify --task, --status and --not-verified', async () => {
  const toy = ready();
  const task = await verify(toy, ['--task', 'T-002']);
  assert.strictEqual(task.code, 0, task.lines.join('\n') + (task.error || ''));
  assert.match(task.lines[0], /^T-002 check: green \(run r-0001, \d+ s\)   5 tests, 0 failed$/);
  assert.match(task.lines[task.lines.length - 1], /^log: /);
  assert.strictEqual(records(toy)[0].kind, 'task-check');
  assert.strictEqual(events(toy, 'verify.recorded').length, 0);
  assert.strictEqual((await verify(toy, ['--task', 'T-099'])).error, 'unknown task T-099');

  const added = await verify(toy, ['--not-verified', 'export of 50,000 rows was not measured', '--ids', 'AC-003.1']);
  assert.strictEqual(added.code, 0);
  assert.deepStrictEqual(events(toy, 'notverified.added')[0].data, { text: 'export of 50,000 rows was not measured', ids: ['AC-003.1'] });

  await verify(toy, ['--milestone', 'M1']);
  const ctx = ctxFor(toy.repo);
  const held = evidence.newRun(ctx, { kind: 'held-red', scope: 'task', task: null, milestone: 1, tree: 'x', contract: null, baseline: null });
  held.record.status = 'red';
  held.finish(held.record);
  const status = await verify(toy, ['--status']);
  assert.ok(status.lines.some((line) => /^held M1\s+red\s+r-0003   other code$/.test(line)), status.lines.join('\n'));
  assert.ok(!status.lines.some((line) => line.includes('task null')));
  assert.strictEqual(status.code, 0);
  assert.ok(status.lines.some((line) => /^M1\s+green\s+r-0002   current code$/.test(line)), status.lines.join('\n'));
  assert.ok(status.lines.some((line) => /^task T-002\s+green\s+r-0001/.test(line)));
  assert.ok(status.lines.some((line) => /^not verified: \d+$/.test(line)));
  assert.ok(Number(/\d+/.exec(status.lines.find((line) => line.startsWith('not verified:')))[0]) >= 5);
  assert.ok(status.lines.length <= 40);
  assert.strictEqual(records(toy).length, 3);
});

test('verify --canary: says "not verified" while the check is not part of this version', async () => {
  const toy = ready();
  const r = await verify(toy, ['--canary']);
  assert.strictEqual(r.code, 1);
  assert.match(r.lines[0], /not verified \(forge stage 2\)/);
  const ok = await verify(toy, ['--canary'], { stage: 2, modules: { canary: { run: async () => ({ ok: true, steps: [] }), lines: () => ['canary: every step can fail'] } } });
  assert.deepStrictEqual([ok.code, ok.lines], [0, ['canary: every step can fail']]);
});

test('verify: a long reason of a step is readable to its end, and a short one is printed once', async () => {
  const run = (reason) => verify(ready(), ['--milestone', 'M1'], {
    stage: 2, modules: Object.assign({}, walk.NO_MODULES, { diffcheck: { run: () => ({ ok: false, red: [reason] }) } }),
  });
  const long = await run(`${'the rule of the house is broken in this file '.repeat(3)}THE-END`);
  assert.strictEqual(long.code, 1);
  assert.ok(long.lines.some((line) => line.endsWith('THE-END')), long.lines.join('\n'));
  const short = await run('one short reason');
  assert.strictEqual(short.lines.filter((line) => line.includes('one short reason')).length, 1, short.lines.join('\n'));
});

test('verify: output limit: 500 failing tests print at most 40 lines and the log path is the last line', async () => {
  const many = Array.from({ length: 500 }, (unused, i) => `Case ${String(i).padStart(3, '0')} fails | src/value.txt | no`).join('\n') + '\n';
  const toy = ready({ files: { 'tests/many.cases': many } });
  const r = await verify(toy, ['--milestone', 'M1']);
  assert.strictEqual(r.code, 1);
  assert.ok(r.lines.length <= 40, String(r.lines.length));
  assert.match(r.lines[r.lines.length - 1], /^log: /);
  assert.ok(r.lines.includes('      ... and 495 more'), r.lines.join('\n'));
  const at = r.lines.findIndex((line) => line.includes('Case 000 fails'));
  assert.strictEqual(r.lines[at + 1], '          wrong value', 'the message is on the screen: Claude may not open the log');
});

function childEnv(toy) {
  const os = require('node:os');
  const { envFor, SESSION } = require('./helpers/store');
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^(GIT_|CLAUDE_|FORGE_|TOY_|NODE_TEST)/i.test(key)) env[key] = process.env[key];
  }
  const tmp = path.join(toy.repo.root, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return Object.assign(env, {
    HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp, FORGE_HOME: envFor(toy.repo).FORGE_HOME,
    CLAUDE_CONFIG_DIR: path.join(home, 'claude'), CLAUDE_CODE_SESSION_ID: SESSION,
    GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0',
  });
}

function forgectl(toy, args) {
  const { spawnSync } = require('node:child_process');
  const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'cli.js'), ...args], {
    cwd: toy.top, env: childEnv(toy), encoding: 'utf8', windowsHide: true, timeout: 120000,
  });
  return { code: result.status, out: result.stdout, err: result.stderr, lines: result.stdout.split('\n').slice(0, -1) };
}

test('verify, rework and done through the real CLI, with the modules of this plugin copy', () => {
  const toy = ready();
  require('./helpers/store').touchAlive(toy.repo);
  ctxFor(toy.repo).append('feature.updated', { extra: { productKind: 'cli' } });
  const usage = forgectl(toy, ['verify']);
  assert.strictEqual(usage.code, 2, usage.out + usage.err);
  const run = forgectl(toy, ['verify', '--milestone', 'M1']);
  assert.strictEqual(run.code, 0, run.out + run.err);
  assert.match(run.lines[0], /^M1 verify \(run r-0001\)/);
  assert.ok(run.lines.includes('RESULT: green.'), run.out);
  assert.match(run.lines[run.lines.length - 1], /^log: /);
  assert.strictEqual(events(toy, 'verify.recorded').length, 1);
  assert.ok(!/forge stage|is not installed/.test(run.out), run.out);
  for (const id of ['lessons', 'diffcheck', 'stacklint', 'observe', 'rules-export', 'canary', 'trace']) {
    assert.ok(run.lines.some((line) => new RegExp(`^ *\\d+ ${id} +ok`).test(line)), `${id} ran with the real module\n${run.out}`);
  }
  assert.ok(run.lines.includes('not verified (step skipped): rules-routes, guide, drill, coverage'), run.out);
  for (const type of ['diffcheck.run', 'stacklint.run', 'signals.observed', 'canary.run', 'trace.run']) assert.strictEqual(events(toy, type).length, 1, type);
  assert.match(forgectl(toy, ['verify', '--milestone']).lines[0], /^M1 verify: reused r-0001 /);
  const status = forgectl(toy, ['verify', '--status']);
  assert.strictEqual(status.code, 0, status.out + status.err);
  assert.ok(status.lines.some((line) => /^M1\s+green\s+r-0001   current code$/.test(line)), status.out);

  const done = forgectl(toy, ['done']);
  assert.strictEqual(done.code, 1, done.out + done.err);
  assert.match(done.lines[0], /^NOT DONE: \d+ of \d+ items open, \d+ not verified$/);
  const noReason = forgectl(toy, ['rework']);
  assert.strictEqual(noReason.code, 1, noReason.out + noReason.err);
  assert.match(noReason.out + noReason.err, /--reason is required/);
  const rework = forgectl(toy, ['rework', '--reason', 'the value is wrong']);
  assert.strictEqual(rework.code, 0, rework.out + rework.err);
  assert.match(rework.lines[0], /^M1 rework 1 recorded\./);
  assert.match(forgectl(toy, ['verify', '--milestone', 'M1']).lines[0], /^M1 verify \(run r-0002\)/);
});
