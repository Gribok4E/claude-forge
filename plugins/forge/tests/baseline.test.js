'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { ctxFor, envFor, isolateGit } = require('./helpers/store');
const baselineLib = require('../scripts/lib/baseline');
const created = require('../scripts/lib/created');
const plandoc = require('../scripts/lib/plandoc');
const store = require('../scripts/lib/store');
const worker = require('../scripts/lib/baseline-worker');
const command = require('../scripts/commands/baseline');
const docs = require('./fixtures/04-design-plan-tiers/docs');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();
const CLI = path.join(__dirname, '..', 'scripts', 'cli.js');
const OLD_BLOCK = 'task: ./dev test\nmilestone: ./dev verify\nfinal: ./dev verify\nresults: TestResults/**/*.trx trx';
const NEW_BLOCK = 'task: node run-tests.js\nmilestone: node run-tests.js\nfinal: node run-tests.js\nresults: TestResults/**/*.xml junit';

/** A test command for the fixture repo. It writes one JUnit file; the list of cases comes from the body. */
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

const MIXED = script(`cases.push(['OrderTests', 'Adds', 'passed'], ['OrderTests', 'Rounds_half_up', 'failed'], ['MailTests', 'Sends', 'skipped']);
cases.push(['ClockTests', 'Ticks', n % 2 === 1 ? 'passed' : 'failed']);
cases.push(['SetupTests', 'Finds_local_file', fs.existsSync('local.settings.json') ? 'passed' : 'failed']);`);
const GREEN = script("cases.push(['OrderTests', 'Adds', 'passed']);");
const ZERO = script('');
const MUTATES = script("cases.push(['OrderTests', 'Adds', 'passed']);\nfs.appendFileSync('src/Orders/OrderHandler.cs', '// formatted\\n');");

const worlds = [];
test.after(() => {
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
    files: Object.assign({ 'run-tests.js': opts.script }, opts.files),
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

function types(ctx) {
  return store.events(ctx, {}).map((event) => event.type);
}

function worktrees(repo) {
  return repo.git(['worktree', 'list', '--porcelain']).split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length;
}

/** A pid that no process has: above the pid limit of Linux and macOS, and not a multiple of 4 as every Windows pid is. */
function deadPid() {
  return 2147483645;
}

test('baseline: the module has the command shape and needs a feature', () => {
  assert.strictEqual(command.name, 'baseline');
  assert.strictEqual(command.needs, undefined);
  assert.ok(command.summary.length > 10 && command.usage.includes('baseline run [--wait <seconds>]'));
});

test('baseline: an unknown sub-command and bad arguments are usage errors', async () => {
  const { ctx } = setup();
  for (const argv of [[], ['start'], ['run', '--wait'], ['run', '--wait', 'x'], ['run', '--wait', '9999'], ['run', '--fast'], ['show', 'x'], ['env', 'x']]) {
    const r = await exitOf(ctx, argv);
    assert.strictEqual(r.code, 2, argv.join(' '));
    assert.match(r.message, /usage: forgectl baseline/);
  }
  assert.deepStrictEqual(types(ctx).filter((type) => type.startsWith('baseline.')), []);
});

test('baseline: refuses before targets are confirmed', async () => {
  const { ctx, repo } = setup({ files: { 'appsettings.json': '{ "ConnectionStrings": { "Default": "Server=sql9.corp.example;Database=Shop" } }\n' } });
  const r = await exitOf(ctx, ['run', '--wait', '60']);
  assert.strictEqual(r.code, 1);
  assert.ok(r.message.startsWith('Baseline refused: data targets are not confirmed. Run forgectl targets, show the map to the user, and wait for the answer.'), r.message);
  assert.match(r.message, /sql9\.corp\.example/);
  assert.strictEqual(worker.readJob(ctx), null);
  assert.strictEqual(baselineLib.read(ctx), null);
  assert.strictEqual(worktrees(repo), 1);
  assert.ok(!types(ctx).includes('baseline.started'));
  assert.ok(!fs.existsSync(path.join(repo.top, '.count')), 'no command ran');
});

test('baseline: runs twice in a detached worktree; main tree and index unchanged; worktree removed', async () => {
  const block = NEW_BLOCK + '\nlocal-setup: local.settings.json\nenv: FORGE_FIXTURE=1';
  const { ctx, repo, lines } = setup({ script: MIXED, block });
  repo.write('local.settings.json', '{}\n');
  const before = { status: repo.git(['status', '--porcelain']), head: repo.git(['rev-parse', 'HEAD']), tree: repo.git(['write-tree']) };
  const r = await exitOf(ctx, ['run', '--wait', '120']);
  assert.deepStrictEqual(r, { code: 0, message: null });
  const after = { status: repo.git(['status', '--porcelain']), head: repo.git(['rev-parse', 'HEAD']), tree: repo.git(['write-tree']) };
  assert.deepStrictEqual(after, before);
  assert.ok(!fs.existsSync(path.join(repo.top, '.count')) && !fs.existsSync(path.join(repo.top, 'TestResults')), 'nothing ran in the main tree');
  assert.strictEqual(worktrees(repo), 1);
  assert.ok(!fs.existsSync(worker.worktreePath(ctx, before.head)));
  assert.strictEqual(worker.readJob(ctx), null);

  const record = baselineLib.read(ctx);
  assert.deepStrictEqual(
    [record.kind, record.status, record.runs, record.total, record.level, record.reason, record.baseSha],
    ['run', 'ok', 2, 5, 'full', null, before.head],
  );
  assert.deepStrictEqual(record.failed, ['OrderTests.Rounds_half_up']);
  assert.deepStrictEqual(record.skipped, ['MailTests.Sends']);
  assert.deepStrictEqual(record.flaky, ['ClockTests.Ticks']);
  assert.deepStrictEqual(record.mutates, []);
  assert.deepStrictEqual(record.commands, ['node run-tests.js']);
  assert.strictEqual(record.durationMs.length, 2);
  assert.strictEqual(record.verifyHash, baselineLib.verifyHash(plandoc.verifyBlock(repo.read(`docs/${docs.FEATURE}/plan.md`))));
  assert.deepStrictEqual(baselineLib.isFresh(ctx, plandoc.verifyBlock(repo.read(`docs/${docs.FEATURE}/plan.md`))), { ok: true, reason: null });

  const started = store.lastEvent(ctx, 'baseline.started');
  const recorded = store.lastEvent(ctx, 'baseline.recorded');
  assert.deepStrictEqual(started.data, { baseSha: before.head, commands: ['node run-tests.js'] });
  assert.deepStrictEqual(recorded.data, { ok: true, status: 'ok', total: 5, failed: 1, skipped: 1, flaky: 1, level: 'full', warnings: 0 });
  const entries = created.list(ctx, { live: false }).filter((entry) => entry.meta.purpose === 'baseline');
  assert.deepStrictEqual(entries.map((entry) => [entry.kind, entry.removed]), [['worktree', true]]);

  assert.match(lines[0], new RegExp(`^baseline at ${before.head.slice(0, 8)} \\(base of main\\)$`));
  assert.ok(lines.includes('2 runs, 1 command: node run-tests.js'));
  assert.ok(lines.includes('tests 5, passed 2, failed 1, skipped 1, flaky 1'), lines.join('\n'));
  assert.ok(lines.includes('failed at baseline: OrderTests.Rounds_half_up'));
  assert.ok(lines.includes('flaky at baseline: ClockTests.Ticks'));
  assert.ok(lines.includes('level: full'));
  const log = fs.readFileSync(worker.logFile(ctx), 'utf8');
  assert.match(log, /local-setup: copied local\.settings\.json/);
  assert.match(log, /\[run2\] exit 1/);

  lines.length = 0;
  assert.deepStrictEqual(await exitOf(ctx, ['show']), { code: 0, message: null });
  assert.ok(lines.includes('tests 5, passed 2, failed 1, skipped 1, flaky 1'));
  assert.ok(!lines.some((line) => line.startsWith('not fresh')));
  repo.write(`docs/${docs.FEATURE}/plan.md`, repo.read(`docs/${docs.FEATURE}/plan.md`).replace('env: FORGE_FIXTURE=1', 'env: FORGE_FIXTURE=2'));
  lines.length = 0;
  await exitOf(ctx, ['show']);
  assert.ok(lines.includes('not fresh: the verify block changed after the baseline run. Run forgectl baseline run.'));
});

test('baseline: zero tests with exit 0 and a result file is a known empty state, not red (run 2: a repo with no tests yet)', async () => {
  const { ctx } = setup({ script: ZERO });
  const r = await exitOf(ctx, ['run', '--wait', '120']);
  assert.strictEqual(r.code, 0);
  const record = baselineLib.read(ctx);
  assert.deepStrictEqual([record.status, record.reason, record.total], ['ok', null, 0]);
  assert.strictEqual(store.lastEvent(ctx, 'baseline.recorded').data.ok, true);
});

test('baseline: zero tests without a result file is red', async () => {
  const { ctx, lines } = setup({ script: "'use strict';\nprocess.exit(0);\n" });
  const r = await exitOf(ctx, ['run', '--wait', '120']);
  assert.strictEqual(r.code, 1);
  const record = baselineLib.read(ctx);
  assert.deepStrictEqual([record.status, record.reason, record.total], ['red', 'no tests ran', 0]);
  assert.ok(lines.includes('The baseline is red: no tests ran.') && lines.some((line) => line.endsWith('Then fix the verify block and run it again.')));
  assert.strictEqual(store.lastEvent(ctx, 'baseline.recorded').data.ok, false);
});

test('baseline: mutating command is red; a smaller baseline command gives level partial', async () => {
  const { ctx, repo } = setup({ script: MUTATES, block: NEW_BLOCK + '\nbaseline: node run-tests.js --fast' });
  const r = await exitOf(ctx, ['run', '--wait', '120']);
  assert.strictEqual(r.code, 1);
  const record = baselineLib.read(ctx);
  assert.deepStrictEqual([record.status, record.reason], ['red', 'command changes tracked files: use its check form']);
  assert.deepStrictEqual(record.mutates, ['src/Orders/OrderHandler.cs']);
  assert.deepStrictEqual([record.level, record.commands], ['partial', ['node run-tests.js --fast']]);
  assert.strictEqual(repo.read('src/Orders/OrderHandler.cs'), 'public class OrderHandler\n{\n}\n', 'the main tree keeps its file');
  assert.strictEqual(worktrees(repo), 1);
});

test('baseline: empty repo gives kind empty', async () => {
  const { ctx, lines, repo } = setup({ world: { repoType: 'new' }, files: { dev: null, 'dev.cmd': null } });
  assert.deepStrictEqual(await exitOf(ctx, ['run']), { code: 0, message: null });
  assert.deepStrictEqual(lines, ['baseline: empty (new product, nothing to run)']);
  const record = baselineLib.read(ctx);
  assert.deepStrictEqual([record.kind, record.status, record.level, record.baseSha], ['empty', 'ok', 'empty', repo.git(['rev-parse', 'HEAD'])]);
  assert.strictEqual(store.lastEvent(ctx, 'baseline.recorded').data.level, 'empty');
  assert.ok(!types(ctx).includes('baseline.started'));
  lines.length = 0;
  assert.deepStrictEqual(await exitOf(ctx, ['show']), { code: 0, message: null });
  assert.deepStrictEqual(lines, ['baseline: empty (new product, nothing to run)']);
});

test('baseline: a new repo with a manifest file at the base commit runs the tests', async () => {
  const { ctx } = setup({ world: { repoType: 'new' } });
  assert.deepStrictEqual(await exitOf(ctx, ['run', '--wait', '120']), { code: 0, message: null });
  assert.deepStrictEqual([baselineLib.read(ctx).kind, baselineLib.read(ctx).total], ['run', 1]);
});

test('baseline: verify block errors refuse the run', async () => {
  const { ctx, repo } = setup({ block: 'task: node run-tests.js\nmilestone: node run-tests.js | tee out.txt\nfinal: node run-tests.js' });
  const r = await exitOf(ctx, ['run', '--wait', '60']);
  assert.strictEqual(r.code, 1);
  assert.match(r.message, /^Baseline refused: the verify block has 2 errors\. line \d+: shell operator outside quotes; missing key results$/);
  assert.strictEqual(worker.readJob(ctx), null);
  fs.rmSync(path.join(repo.top, 'docs', docs.FEATURE, 'plan.md'));
  const missing = await exitOf(ctx, ['run']);
  assert.deepStrictEqual([missing.code, missing.message], [1, `Baseline refused: docs/${docs.FEATURE}/plan.md is missing. It holds the verify block.`]);
});

test('baseline: a running job refuses a second run and show says still running', async () => {
  const { ctx, lines } = setup();
  worker.writeJob(ctx, { pid: process.pid, pidAt: new Date().toISOString(), startedAt: '2026-01-02T03:04:05.000Z', worktree: worker.worktreePath(ctx, 'abcdef12'), phase: 'run1', plan: {} });
  const r = await exitOf(ctx, ['run']);
  assert.deepStrictEqual([r.code, r.message], [1, 'Baseline is already running (started 2026-01-02T03:04:05.000Z). Run forgectl baseline show.']);
  assert.deepStrictEqual(await exitOf(ctx, ['show']), { code: 0, message: null });
  assert.match(lines[0], /^baseline: still running \(started 2026-01-02T03:04:05\.000Z, phase run1\)/);
  assert.ok(worker.readJob(ctx), 'the job file stays');
});

test('baseline: dead job is cleaned up', async () => {
  const { ctx, repo, lines } = setup();
  const head = repo.git(['rev-parse', 'HEAD']);
  const dir = worker.worktreePath(ctx, head);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  repo.git(['worktree', 'add', '--detach', dir, head]);
  repo.git(['worktree', 'lock', dir]);
  created.add(ctx, { kind: 'worktree', path: dir, scope: 'run', meta: { purpose: 'baseline' } });
  worker.writeJob(ctx, { pid: deadPid(), startedAt: '2026-01-02T03:04:05.000Z', worktree: dir, phase: 'run2', plan: {} });
  assert.strictEqual(worktrees(repo), 2);
  const r = await exitOf(ctx, ['show']);
  assert.strictEqual(r.code, 1);
  assert.match(lines[0], /^baseline: the run that started 2026-01-02T03:04:05\.000Z was killed in phase run2\./);
  assert.ok(!fs.existsSync(dir));
  assert.strictEqual(worktrees(repo), 1);
  assert.strictEqual(worker.readJob(ctx), null);
  assert.deepStrictEqual(created.list(ctx).filter((entry) => entry.meta.purpose === 'baseline'), []);
  lines.length = 0;
  assert.strictEqual((await exitOf(ctx, ['show'])).code, 1);
  assert.deepStrictEqual(lines, ['baseline: none recorded. Run forgectl baseline run.']);
});

test('baseline: a dead job never removes a folder that is not a baseline worktree', async () => {
  const { ctx, repo } = setup();
  const keep = path.join(repo.root, 'keep-me');
  fs.mkdirSync(keep);
  fs.writeFileSync(path.join(keep, 'a.txt'), 'a\n');
  for (const dir of [keep, repo.top, path.join(ctx.tempRoot, 'spikes'), path.join(ctx.tempRoot, 'baseline-12345678', 'deeper')]) {
    assert.strictEqual(worker.isBaselineFolder(ctx, dir), false, dir);
    assert.strictEqual(worker.dropWorktree(ctx, dir), false);
  }
  worker.writeJob(ctx, { pid: deadPid(), startedAt: 'x', worktree: keep, phase: 'run1', plan: {} });
  assert.strictEqual((await exitOf(ctx, ['show'])).code, 1);
  assert.ok(fs.existsSync(path.join(keep, 'a.txt')) && fs.existsSync(path.join(repo.top, 'run-tests.js')));
  assert.strictEqual(worker.isBaselineFolder(ctx, worker.worktreePath(ctx, 'abcdef1234')), true);
});

test('baseline: the worker finds result files by glob and reads only the start folder of the glob', () => {
  const { repo } = setup();
  repo.write('TestResults/a/one.trx', '<x/>');
  repo.write('TestResults/two.trx', '<x/>');
  repo.write('other/three.trx', '<x/>');
  repo.write('TestResults/readme.txt', 'x');
  assert.deepStrictEqual(worker.findFiles(repo.top, ['TestResults/**/*.trx']), ['TestResults/a/one.trx', 'TestResults/two.trx']);
  assert.deepStrictEqual(worker.findFiles(repo.top, ['**/*.trx', 'TestResults/*.txt']), ['TestResults/a/one.trx', 'TestResults/readme.txt', 'TestResults/two.trx', 'other/three.trx']);
  assert.deepStrictEqual(worker.findFiles(repo.top, ['../*.trx', 'missing/*.trx']), []);
});

test('baseline: the record of a timed out or broken run is red', () => {
  const plan = { baseSha: 'a'.repeat(40), commands: ['x'], verifyHash: 'sha256:1', timeoutSec: 5, cannotRun: [] };
  const timed = worker.recordOf(plan, { runs: [], exits: [124, 124], mutates: [], durationMs: [5000, 5000], warnings: 0, timedOut: true });
  assert.deepStrictEqual([timed.status, timed.reason], ['red', 'no tests ran']);
  const one = { format: 'junit', total: 1, passed: 1, failed: 0, skipped: 0, durationMs: 1, tests: [{ name: 'A', className: 'T', outcome: 'passed' }], warnings: [] };
  const late = worker.recordOf(plan, { runs: [one, one], exits: [0, 124], mutates: [], durationMs: [1, 5000], warnings: 0, timedOut: true });
  assert.deepStrictEqual([late.status, late.reason], ['red', 'command timed out after 5 seconds']);
  const broken = worker.failedRecord(plan, 'git worktree add failed:\n  no space');
  assert.deepStrictEqual([broken.status, broken.reason, broken.kind], ['red', 'the baseline run could not finish: git worktree add failed: no space', 'run']);
});

test('baseline env: checks the DS-11 rows, writes env.json and the event', async () => {
  const { ctx, lines } = setup();
  const r = await exitOf(ctx, ['env']);
  assert.deepStrictEqual(r, { code: 0, message: null });
  assert.strictEqual(lines[0], 'env check: 2 rows, 1 present, 1 missing');
  assert.strictEqual(lines[1], 'missing  playwright chromium (optional)  -> npx playwright install chromium');
  assert.ok(lines.includes('forge installs nothing. Ask the user to run the commands, or accept "not verified".'));
  const stored = JSON.parse(fs.readFileSync(path.join(ctx.feature.dir, 'env.json'), 'utf8'));
  assert.strictEqual(stored.v, 1);
  assert.deepStrictEqual(stored.rows.map((row) => [row.name, row.kind, row.here, row.needed]), [['node', 'command', true, 'must'], ['playwright chromium', 'browser', false, 'optional']]);
  assert.deepStrictEqual(store.lastEvent(ctx, 'env.checked').data, { rows: 2, missing: ['playwright chromium'] });
});

test('baseline env: a missing must row gives exit 1; no DS-11 section is refused', async () => {
  const row = '| node | command | 22.11.0 | 80 MB | nothing | MIT | yes | installed by the user | must | the tests |';
  const design = docs.DESIGN.replace(row, row.replace('| node |', '| forge-no-such-tool-xyz |').replace('installed by the user', 'ask the user'));
  assert.notStrictEqual(design, docs.DESIGN);
  const a = setup({ texts: { design } });
  assert.strictEqual((await exitOf(a.ctx, ['env'])).code, 1);
  assert.strictEqual(a.lines[0], 'env check: 2 rows, 0 present, 2 missing');
  assert.strictEqual(a.lines[1], 'missing  forge-no-such-tool-xyz (80 MB)  -> ask the user');

  const b = setup({ texts: { design: docs.DESIGN.replace('## DS-11 Tools and downloads', '## Tools') } });
  const r = await exitOf(b.ctx, ['env']);
  assert.deepStrictEqual([r.code, r.message], [1, 'design.md has no section DS-11 "Tools and downloads".']);
  assert.ok(!fs.existsSync(path.join(b.ctx.feature.dir, 'env.json')));
  assert.ok(!types(b.ctx).includes('env.checked'));
});

test('baseline: forgectl baseline show works through the CLI', () => {
  const { repo, env } = setup();
  const r = spawnSync(process.execPath, [CLI, 'baseline', 'show'], { cwd: repo.top, env: Object.assign({}, process.env, env), encoding: 'utf8', windowsHide: true });
  assert.strictEqual(r.status, 1, r.stderr);
  assert.match(r.stdout, /baseline: none recorded\. Run forgectl baseline run\./);
  const help = spawnSync(process.execPath, [CLI, 'help', 'baseline'], { cwd: repo.top, env: Object.assign({}, process.env, env), encoding: 'utf8', windowsHide: true });
  assert.match(help.stdout, /usage: forgectl baseline env \| forgectl baseline run \[--wait <seconds>\] \[--none\] \| forgectl baseline show/);
});

test('baseline: with a detached start the command returns "still running" and show gives the result later', async (t) => {
  const { spawn } = require('node:child_process');
  const proc = require('../scripts/lib/proc');
  const calls = [];
  proc.startDetached = (cmd, args, options) => {
    calls.push(args);
    const child = spawn(cmd, args, { cwd: options.cwd, env: Object.assign({}, process.env, options.env), detached: true, stdio: 'ignore', windowsHide: true });
    child.unref();
    return { pid: child.pid };
  };
  t.after(() => delete proc.startDetached);
  const { ctx, lines } = setup();
  assert.deepStrictEqual(await exitOf(ctx, ['run', '--wait', '0']), { code: 0, message: null });
  assert.deepStrictEqual(lines, ['baseline: still running. Go on with the next step and run forgectl baseline show later.']);
  assert.deepStrictEqual(calls.map((args) => args.slice(1)), [['--top', ctx.repo.top, '--feature', docs.FEATURE]]);
  const second = await exitOf(ctx, ['run', '--wait', '0']);
  assert.strictEqual(second.code, 1);
  assert.match(second.message, /^Baseline is already running \(started /);
  const end = Date.now() + 60000;
  while (worker.readJob(ctx) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.strictEqual(worker.readJob(ctx), null, 'the worker ended');
  lines.length = 0;
  assert.deepStrictEqual(await exitOf(ctx, ['show']), { code: 0, message: null });
  assert.ok(lines.includes('tests 1, passed 1, failed 0, skipped 0, flaky 0'));
  assert.strictEqual(types(ctx).filter((type) => type === 'baseline.started').length, 1);
});

test('baseline: forgectl baseline run works through the CLI and the process ends', () => {
  const { repo, env, ctx } = setup();
  const r = spawnSync(process.execPath, [CLI, 'baseline', 'run', '--wait', '120'], {
    cwd: repo.top, env: Object.assign({}, process.env, env), encoding: 'utf8', windowsHide: true, timeout: 120000,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /tests 1, passed 1, failed 0, skipped 0, flaky 0/);
  assert.deepStrictEqual(types(ctx).filter((type) => /^(baseline|cmd)\./.test(type)), ['baseline.started', 'baseline.recorded']);
  assert.strictEqual(worktrees(repo), 1);
});
