'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ctxFor, envFor, isolateGit } = require('./helpers/store');
const baselineLib = require('../scripts/lib/baseline');
const plandoc = require('../scripts/lib/plandoc');
const worker = require('../scripts/lib/baseline-worker');
const command = require('../scripts/commands/baseline');
const docs = require('./fixtures/04-design-plan-tiers/docs');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();
const OLD_BLOCK = 'task: ./dev test\nmilestone: ./dev verify\nfinal: ./dev verify\nresults: TestResults/**/*.trx trx';
const NEW_BLOCK = 'task: node run-tests.js\nmilestone: node run-tests.js\nfinal: node run-tests.js\nresults: TestResults/**/*.xml junit';

/** A test command that writes one JUnit file under its cwd; the list of cases comes from the body. */
function script(body) {
  return `'use strict';
const fs = require('fs');
const n = fs.existsSync('.count') ? Number(fs.readFileSync('.count', 'utf8')) + 1 : 1;
fs.writeFileSync('.count', String(n));
const cases = [];
${body}
const xml = cases.map(([cls, name, outcome]) => '<testcase classname="' + cls + '" name="' + name + '" time="0.01">'
  + (outcome === 'failed' ? '<failure message="no"/>' : outcome === 'skipped' ? '<skipped/>' : '') + '</testcase>').join('');
fs.mkdirSync('TestResults/unit', { recursive: true });
fs.writeFileSync('TestResults/unit/out.xml', '<testsuites><testsuite name="all" tests="' + cases.length + '">' + xml + '</testsuite></testsuites>');
process.exit(cases.some((item) => item[2] === 'failed') ? 1 : 0);
`;
}

const GREEN = script("cases.push(['OrderTests', 'Adds', 'passed']);");

const worlds = [];
const children = [];
test.after(() => {
  for (const child of children) child.kill();
  for (const item of worlds) {
    fs.rmSync(item.ctx.tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    item.repo.cleanup();
  }
});

function setup(options) {
  const opts = Object.assign({ script: GREEN, block: NEW_BLOCK }, options);
  const plan = docs.swap(docs.PLAN, OLD_BLOCK, opts.block);
  const w = makeWorld(Object.assign({}, opts.world, {
    texts: Object.assign({ plan }, opts.texts),
    files: Object.assign({ [opts.scriptPath || 'run-tests.js']: opts.script }, opts.files),
  }));
  worlds.push(w);
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const home = path.join(w.repo.root, 'home');
  const env = envFor(w.repo, { HOME: home, USERPROFILE: home });
  const ctx = ctxFor(w.repo, { env, stream, origin: 'cli', command: 'baseline' });
  return { w, repo: w.repo, ctx, env, lines };
}

async function exitOf(ctx, argv) {
  try {
    return { code: await command.run(ctx, argv), message: null };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, message: err.message };
  }
}

function result(tests) {
  const list = tests.map(([className, name, outcome]) => ({ name, className, outcome, durationMs: 1, message: null }));
  const count = (outcome) => list.filter((item) => item.outcome === outcome).length;
  return { format: 'junit', total: list.length, passed: count('passed'), failed: count('failed'), skipped: count('skipped'), durationMs: 5, tests: list, warnings: [] };
}

function parts(runs, exits, extra) {
  return Object.assign({ runs, files: runs.map(() => 1), exits, mutates: [], durationMs: [1, 1], warnings: 0, timedOut: false }, extra);
}

const PLAN = { baseSha: 'a'.repeat(40), commands: ['node run-tests.js'], verifyHash: 'h', cannotRun: [] };

test('BK-029: after plan approval a re-run cannot excuse a test that passed at the approved baseline', async () => {
  const body = "const eur = fs.existsSync('local.settings.json') && fs.readFileSync('local.settings.json', 'utf8').includes('EUR');\n"
    + "cases.push(['OrderTests', 'Adds', 'passed'], ['OrderTests', 'Rounds_half_up', eur ? 'passed' : 'failed']);";
  const { w, ctx, repo, lines } = setup({ script: script(body), block: NEW_BLOCK + '\nlocal-setup: local.settings.json' });
  repo.write('local.settings.json', '{"currency":"EUR"}\n');
  assert.strictEqual((await exitOf(ctx, ['run', '--wait', '120'])).code, 0);
  assert.deepStrictEqual(baselineLib.read(ctx).failed, []);
  w.approve('plan', 'plan');
  ctx.reload();
  repo.write('local.settings.json', '{"currency":"USD"}\n');
  lines.length = 0;
  assert.strictEqual((await exitOf(ctx, ['run', '--wait', '120'])).code, 0);
  const record = baselineLib.read(ctx);
  assert.deepStrictEqual(record.failed, [], 'the new failure is not a known failure');
  assert.deepStrictEqual(record.notExcused, ['OrderTests.Rounds_half_up']);
  assert.ok(lines.some((line) => line.startsWith('not excused (they passed at the baseline of the approved gate): OrderTests.Rounds_half_up')), lines.join('\n'));
  const broken = result([['OrderTests', 'Adds', 'passed'], ['OrderTests', 'Rounds_half_up', 'failed']]);
  assert.deepStrictEqual(baselineLib.outside(broken, record).failed, ['OrderTests.Rounds_half_up'], 'verify stays red');
  lines.length = 0;
  assert.strictEqual((await exitOf(ctx, ['run', '--wait', '120'])).code, 0);
  assert.deepStrictEqual(baselineLib.read(ctx).failed, [], 'a second re-run cannot widen the list either');
});

test('BK-029: clamp lets in names that did not run at the reference, and keeps known ones', () => {
  const ref = { kind: 'run', status: 'ok', failed: ['A.Old'], skipped: ['A.Skip'], flaky: [], seen: ['A.Old', 'A.Skip', 'A.Pass'] };
  const next = { kind: 'run', status: 'ok', failed: ['A.Old', 'A.Pass', 'B.New'], skipped: ['A.Skip'], flaky: [] };
  const out = baselineLib.clamp(next, ref);
  assert.deepStrictEqual([out.record.failed, out.record.skipped, out.dropped], [['A.Old', 'B.New'], ['A.Skip'], ['A.Pass']]);
  assert.deepStrictEqual(baselineLib.clamp(next, out.record).record.failed, ['A.Old', 'B.New'], 'the stored approvedRef stays the reference');
});

test('BK-030: the baseline stores every failed and skipped name, also past 200', () => {
  const tests = [['Core', 'Adds', 'passed']];
  for (let i = 0; i < 250; i += 1) tests.push(['Legacy', `Broken${String(i).padStart(3, '0')}`, 'failed'], ['Integration', `NeedsDb${String(i).padStart(3, '0')}`, 'skipped']);
  const run = result(tests);
  const record = worker.recordOf(PLAN, parts([run, run], [1, 1]));
  assert.deepStrictEqual([record.status, record.failed.length, record.skipped.length], ['ok', 250, 250]);
  assert.deepStrictEqual(baselineLib.outside(run, record), { failed: [], skipped: [] }, 'unchanged code is green');
});

test('BK-087: one flaky test with a non-zero exit keeps the baseline ok', () => {
  const first = result([['Core', 'Adds', 'passed'], ['Clock', 'Ticks', 'failed']]);
  const second = result([['Core', 'Adds', 'passed'], ['Clock', 'Ticks', 'passed']]);
  const verdict = baselineLib.judge({ runs: [first, second], exits: [1, 0], files: [1, 1] });
  assert.deepStrictEqual([verdict.status, verdict.reason, verdict.flaky], ['ok', null, ['Clock.Ticks']]);
  const cold = baselineLib.judge({ runs: [result([['Core', 'Adds', 'failed']]), result([['Core', 'Adds', 'passed']])], exits: [1, 0], files: [1, 1] });
  assert.strictEqual(cold.status, 'ok', 'a cold start that fails every test once is flaky, not red');
});

test('BK-088: after a sync the baseline measures the merge base with the base branch', async () => {
  const { ctx, repo } = setup();
  const intake = repo.git(['rev-parse', 'HEAD']);
  const branch = repo.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  repo.git(['checkout', '-q', '-b', 'upstream']);
  repo.write('run-tests.js', script("cases.push(['OrderTests', 'Adds', 'passed'], ['NewOnMain', 'BrokenOnMain', 'failed'], ['NewOnMain', 'Pending', 'skipped']);"));
  const moved = repo.commit('upstream');
  repo.git(['checkout', '-q', branch]);
  repo.git(['merge', '-q', '--ff-only', 'upstream']);
  ctx.feature.control.base.ref = 'upstream';
  assert.strictEqual((await exitOf(ctx, ['run', '--wait', '120'])).code, 0);
  const record = baselineLib.read(ctx);
  assert.deepStrictEqual([record.baseSha, record.intakeSha], [moved, intake]);
  assert.deepStrictEqual([record.failed, record.skipped], [['NewOnMain.BrokenOnMain'], ['NewOnMain.Pending']]);
  const text = fs.readFileSync(path.join(ctx.feature.docsAbs, 'plan.md'), 'utf8');
  assert.deepStrictEqual(baselineLib.isFresh(ctx, plandoc.verifyBlock(text)), { ok: true, reason: null });
});

test('BK-089: with the cwd key the baseline reads the result glob from cwd, like verify', async () => {
  const block = 'cwd: app\ntask: node run-tests.js\nmilestone: node run-tests.js\nfinal: node run-tests.js\nresults: TestResults/**/*.xml junit';
  const { ctx } = setup({ block, scriptPath: 'app/run-tests.js' });
  const r = await exitOf(ctx, ['run', '--wait', '120']);
  const record = baselineLib.read(ctx);
  assert.deepStrictEqual([r.code, record.status, record.total, record.reason], [0, 'ok', 1, null]);
});

test('BK-090: baseline run --none records level none for a repo with no tests', async () => {
  const block = 'task: node -e 0\nmilestone: node -e 0\nfinal: node -e 0\nresults: TestResults/**/*.trx trx';
  const { ctx, lines } = setup({ block });
  assert.strictEqual((await exitOf(ctx, ['run', '--wait', '120'])).code, 1, 'without --none zero tests is red');
  lines.length = 0;
  assert.strictEqual((await exitOf(ctx, ['run', '--none', '--wait', '120'])).code, 0);
  const record = baselineLib.read(ctx);
  assert.deepStrictEqual([record.status, record.level, record.reason], ['ok', 'none', null]);
  assert.ok(lines.includes('level: none (the user confirmed: no tests at the base commit)'), lines.join('\n'));
  const some = worker.recordOf(Object.assign({}, PLAN, { none: true }), parts([result([['A', 'B', 'passed']]), result([['A', 'B', 'passed']])], [0, 0]));
  assert.deepStrictEqual([some.status, some.level], ['red', 'none'], '--none with tests is red');
  assert.match(some.reason, /level none is only for a repo with no tests/);
  assert.strictEqual(baselineLib.judge({ runs: [result([]), result([])], exits: [127, 127] }).reason, 'the command was not found (exit 127) and no tests ran');
  assert.strictEqual((await exitOf(ctx, ['run', '--none', '--none'])).code, 2);
});

test('baseline run: "no tests" that the user confirmed for a base commit holds for a changed verify block, not for a wrong command or a repo with tests', async () => {
  const block = 'task: node -e 0\nmilestone: node -e 0\nfinal: node -e 0\nresults: TestResults/**/*.trx trx';
  const { ctx } = setup({ block });
  assert.strictEqual((await exitOf(ctx, ['run', '--none', '--wait', '120'])).code, 0);
  const plan = path.join(ctx.feature.docsAbs, 'plan.md');
  fs.writeFileSync(plan, fs.readFileSync(plan, 'utf8').replace('milestone: node -e 0', 'milestone: node -e 1'));
  assert.strictEqual((await exitOf(ctx, ['run', '--wait', '120'])).code, 0, 'the question is not asked again');
  assert.deepStrictEqual([baselineLib.read(ctx).status, baselineLib.read(ctx).level], ['ok', 'none']);
  const known = Object.assign({}, PLAN, { noneKnown: true });
  const wrong = worker.recordOf(known, parts([result([]), result([])], [127, 127]));
  assert.deepStrictEqual([wrong.status, wrong.reason], ['red', 'the command was not found (exit 127) and no tests ran']);
  const some = worker.recordOf(known, parts([result([['A', 'B', 'passed']]), result([['A', 'B', 'passed']])], [0, 0]));
  assert.deepStrictEqual([some.status, some.level === 'none'], ['ok', false], 'tests that exist are counted');
  fs.writeFileSync(baselineLib.file(ctx), JSON.stringify(Object.assign(baselineLib.read(ctx), { baseSha: 'f'.repeat(40) })));
  assert.strictEqual((await exitOf(ctx, ['run', '--wait', '120'])).code, 1, 'another base commit: ask again');
});

test('BK-105: a job whose pid was reused, or that is far too old, counts as dead', { skip: process.platform === 'win32' && 'the start time of a process is not read on Windows' }, async () => {
  const child = spawn('sleep', ['30']);
  children.push(child);
  const hourAgo = new Date(Date.now() - 3600 * 1000).toISOString();
  assert.strictEqual(worker.jobAlive({ pid: child.pid, pidAt: hourAgo, startedAt: hourAgo, plan: {} }), false, 'the process started after the job');
  const daysAgo = '2026-01-02T03:04:05.000Z';
  assert.strictEqual(worker.jobAlive({ pid: process.pid, startedAt: daysAgo, plan: {} }), false, 'older than the longest run');
  assert.strictEqual(worker.jobAlive({ pid: process.pid, pidAt: new Date().toISOString(), startedAt: daysAgo, plan: {} }), true);
  const { ctx, lines } = setup();
  worker.writeJob(ctx, { pid: child.pid, pidAt: hourAgo, startedAt: hourAgo, worktree: null, phase: 'tests', plan: {} });
  const r = await exitOf(ctx, ['show']);
  assert.strictEqual(r.code, 1);
  assert.match(lines[0], /was killed in phase tests/);
  assert.strictEqual(worker.readJob(ctx), null);
});

test('BK-080: a task line that writes no result file makes the baseline red', async () => {
  const block = 'task: node -e 0\nmilestone: node run-tests.js\nfinal: node run-tests.js\nresults: TestResults/**/*.xml junit';
  const { ctx } = setup({ block });
  const r = await exitOf(ctx, ['run', '--wait', '120']);
  const record = baselineLib.read(ctx);
  assert.deepStrictEqual([r.code, record.status], [1, 'red']);
  assert.match(record.reason, /^the task line wrote no result file for the results key/);
  const good = setup({ block: 'task: node run-tests.js --filter x\nmilestone: node run-tests.js\nfinal: node run-tests.js\nresults: TestResults/**/*.xml junit' });
  assert.strictEqual((await exitOf(good.ctx, ['run', '--wait', '120'])).code, 0, 'a task line that writes its file is fine');
});
