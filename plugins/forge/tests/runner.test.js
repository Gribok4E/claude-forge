'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const runner = require('../scripts/lib/runner');
const verdict = require('../scripts/lib/verdict');
const { makeToy } = require('./fixtures/05-build-verify/toy');

let toy;
const stray = [];

test.before(() => {
  toy = makeToy({ plan: false });
});

test.after(() => {
  for (const pid of stray) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (err) {
      continue;
    }
  }
  toy.cleanup();
});

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

async function waitDead(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !alive(pid);
}

function work(name) {
  const dir = path.join(toy.repo.root, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('runner: env, closed stdin, results folder', async () => {
  const dir = work('env run');
  const resultsDir = path.join(dir, 'results dir');
  const logFile = path.join(dir, 'logs', 'r-0001.log');
  const r = await runner.runLine(['./dev', 'env'], { cwd: toy.top, env: { TOY_EXTRA: 'yes' }, resultsDir, logFile, scope: 'milestone', task: 'T-001' });
  assert.strictEqual(r.exit, 0);
  assert.strictEqual(r.timedOut, false);
  assert.strictEqual(r.error, null);
  assert.ok(r.startedMs <= Date.now() && r.seconds >= 0);
  const log = fs.readFileSync(logFile, 'utf8');
  assert.match(log, /^\$ \.\/dev env$/m);
  assert.match(log, /^FORGE=1$/m);
  assert.match(log, /^FORGE_SCOPE=milestone$/m);
  assert.match(log, /^FORGE_TASK=T-001$/m);
  assert.match(log, /^TOY_EXTRA=yes$/m);
  assert.match(log, /^STDIN_BYTES=0$/m);
  assert.ok(log.includes(`FORGE_RESULTS_DIR=${resultsDir}`));
  assert.ok(log.includes(`CWD=${toy.top}`));
  assert.match(log, /\[exit 0\]/);
  assert.ok(fs.statSync(resultsDir).isDirectory());
});

test('runner: a failing line gives its exit code and its result file', async () => {
  const dir = work('red run');
  toy.repo.write('src/value.txt', 'broken\n');
  try {
    const r = await runner.runLine(['./dev', 'check'], { cwd: toy.top, resultsDir: path.join(dir, 'res'), logFile: path.join(dir, 'log.txt'), scope: 'task' });
    assert.strictEqual(r.exit, 1);
    assert.strictEqual(r.error, null);
    const files = runner.collectResults({ verify: { results: [] } }, { cwd: toy.top, resultsDir: path.join(dir, 'res'), sinceMs: r.startedMs });
    assert.deepStrictEqual(files.map((f) => [path.basename(f.path), f.format]), [['toy.xml', 'junit']]);
    const set = verdict.readRun(files);
    assert.strictEqual(set.failed, 1);
    assert.strictEqual(verdict.judge(set, r.exit, null).status, 'red');
  } finally {
    toy.repo.write('src/value.txt', 'ok\n');
  }
});

test('runner: timeout kills the process tree', { skip: process.platform === 'win32' }, async () => {
  const dir = work('hang run');
  const logFile = path.join(dir, 'log.txt');
  const r = await runner.runLine(['./dev', 'hang'], { cwd: toy.top, resultsDir: path.join(dir, 'res'), logFile, timeoutMs: 1500 });
  const pid = Number((/GRANDCHILD=(\d+)/.exec(fs.readFileSync(logFile, 'utf8')) || [])[1]);
  if (pid > 1) stray.push(pid);
  assert.strictEqual(r.exit, 124);
  assert.strictEqual(r.timedOut, true);
  assert.match(r.error, /^timeout after \d+ s$/);
  assert.ok(pid > 1, 'the launcher printed the pid of its child');
  assert.ok(await waitDead(pid, 5000), 'the grandchild is dead');
  assert.strictEqual(verdict.judgeExit(r.exit), 'error');
});

test('runner: missing launcher is exit 127, not red tests', async () => {
  const dir = work('missing run');
  const r = await runner.runLine(['./no-such-launcher', 'check'], { cwd: toy.top, resultsDir: path.join(dir, 'res'), logFile: path.join(dir, 'log.txt') });
  assert.strictEqual(r.exit, 127);
  assert.strictEqual(r.timedOut, false);
  assert.ok(r.error && r.error.length > 0);
  assert.strictEqual(verdict.judgeExit(r.exit), 'error');
  assert.match(fs.readFileSync(path.join(dir, 'log.txt'), 'utf8'), /\[exit 127: /);
});

test('runner: never throws for a bad call', async () => {
  for (const argv of [[], null, [''], [42]]) {
    const r = await runner.runLine(argv, { cwd: toy.top });
    assert.strictEqual(r.exit, 127);
    assert.strictEqual(r.error, 'empty command');
  }
  const gone = await runner.runLine([process.execPath, '-e', '0'], { cwd: path.join(toy.repo.root, 'no such folder') });
  assert.strictEqual(gone.exit, 127);
  const blocked = await runner.runLine([process.execPath, '-e', '0'], { cwd: toy.top, logFile: path.join(toy.top, 'dev', 'log.txt') });
  assert.strictEqual(blocked.exit, 127);
  assert.ok(blocked.error);
});

test('runner: a program on PATH and an argument with a space run without a shell', async () => {
  const dir = work('plain run');
  const logFile = path.join(dir, 'log.txt');
  const r = await runner.runLine([process.execPath, '-e', 'console.log(process.argv[1])', 'a b; echo $HOME'], { cwd: dir, logFile });
  assert.strictEqual(r.exit, 0);
  assert.match(fs.readFileSync(logFile, 'utf8'), /^a b; echo \$HOME$/m);
});

test('runner: verbOf gives the launcher verb', () => {
  assert.strictEqual(runner.verbOf(['./dev', 'e2e']), 'e2e');
  assert.strictEqual(runner.verbOf(['./dev', 'e2e', '--repeat', '3', '--only', 'tests/a.spec.ts']), 'e2e');
  assert.strictEqual(runner.verbOf(['./dev', '--quiet', 'down']), 'down');
  assert.strictEqual(runner.verbOf(['.\\dev.cmd', 'check']), 'check');
  assert.strictEqual(runner.verbOf(['dev', 'up']), 'up');
  assert.strictEqual(runner.verbOf(['./dev']), null);
  assert.strictEqual(runner.verbOf(['./dev', '--help']), null);
  assert.strictEqual(runner.verbOf(['dotnet', 'test']), null);
  assert.strictEqual(runner.verbOf(['./devtool', 'down']), null);
  assert.strictEqual(runner.verbOf(null), null);
});

test('runner: collectResults takes the results folder and the globs of the contract', () => {
  const cwd = work('collect one');
  const resultsDir = path.join(cwd, 'results dir');
  const put = (rel, text) => {
    const file = path.join(cwd, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text || '<testsuites/>');
    return file;
  };
  put('results dir/a.trx');
  put('results dir/sub/b.xml');
  put('results dir/notes.txt');
  put('out/unit/c.xml');
  put('out/deep/er/d.xml');
  put('TestResults/forge_1.trx');
  put('TestResults/other.trx');
  put('elsewhere/e.xml');
  put('node_modules/pkg/out/f.xml');
  const contract = { verify: { results: ['out/**/*.xml junit', 'TestResults/forge_?.trx trx', '../outside/*.xml junit', 'broken line'] } };
  const found = runner.collectResults(contract, { cwd, resultsDir, sinceMs: Date.now() - 5000 });
  const names = found.map((f) => `${path.relative(cwd, f.path).split(path.sep).join('/')} ${f.format}`).sort();
  assert.deepStrictEqual(names, [
    'TestResults/forge_1.trx trx', 'out/deep/er/d.xml junit', 'out/unit/c.xml junit', 'results dir/a.trx trx', 'results dir/sub/b.xml junit',
  ]);
  assert.deepStrictEqual(runner.collectResults(contract.verify, { cwd, resultsDir, sinceMs: Date.now() - 5000 }).length, 5);
});

test('runner: an old result file is never collected', () => {
  const cwd = work('collect old');
  const resultsDir = path.join(cwd, 'res');
  fs.mkdirSync(path.join(cwd, 'out'), { recursive: true });
  fs.mkdirSync(resultsDir, { recursive: true });
  const old = new Date(Date.now() - 60000);
  for (const file of [path.join(cwd, 'out', 'old.xml'), path.join(resultsDir, 'old.trx')]) {
    fs.writeFileSync(file, '<x/>');
    fs.utimesSync(file, old, old);
  }
  fs.writeFileSync(path.join(cwd, 'out', 'new.xml'), '<x/>');
  const found = runner.collectResults({ results: ['out/*.xml junit'] }, { cwd, resultsDir, sinceMs: Date.now() - 2000 });
  assert.deepStrictEqual(found.map((f) => path.basename(f.path)), ['new.xml']);
  const all = runner.collectResults({ results: ['out/*.xml junit'] }, { cwd, resultsDir, sinceMs: 0 });
  assert.strictEqual(all.length, 3);
});

test('runner: a file that is in the results folder and matches a glob counts once', () => {
  const cwd = work('collect twice');
  const resultsDir = path.join(cwd, 'out');
  fs.mkdirSync(resultsDir, { recursive: true });
  fs.writeFileSync(path.join(resultsDir, 'one.xml'), '<x/>');
  const found = runner.collectResults({ results: ['out/*.xml junit'] }, { cwd, resultsDir, sinceMs: 0 });
  assert.strictEqual(found.length, 1);
  assert.deepStrictEqual(runner.collectResults({}, { cwd, sinceMs: 0 }), []);
  assert.deepStrictEqual(runner.collectResults(null, {}), []);
});

test('runner: globToRegExp', () => {
  const hit = (glob, file) => runner.globToRegExp(glob).test(file);
  assert.ok(hit('out/**/*.xml', 'out/a.xml'));
  assert.ok(hit('out/**/*.xml', 'out/a/b/c.xml'));
  assert.ok(!hit('out/*.xml', 'out/a/b.xml'));
  assert.ok(hit('./out/*.xml', 'out/a.xml'));
  assert.ok(hit('**/TestResults/*.trx', 'tests/Api/TestResults/x.trx'));
  assert.ok(hit('**/TestResults/*.trx', 'TestResults/x.trx'));
  assert.ok(!hit('out/a?.xml', 'out/a.xml'));
  assert.ok(!hit('out/a.xml', 'out/aXxml'));
});

test('runner: ignoreResults adds one anchored line per results glob, once', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge-ignore-'));
  try {
    fs.mkdirSync(path.join(dir, 'info'));
    fs.writeFileSync(path.join(dir, 'info', 'exclude'), '# own line');
    const repo = { commonDir: dir };
    const verify = { cwd: './app', results: ['junit.xml junit', 'TestResults/**/*.trx trx', '../x.xml junit'] };
    assert.deepStrictEqual(runner.ignoreResults(repo, verify), { added: ['/app/junit.xml', '/app/TestResults/**/*.trx'], ok: true });
    assert.deepStrictEqual(runner.ignoreResults(repo, { verify }), { added: [], ok: true });
    assert.strictEqual(fs.readFileSync(path.join(dir, 'info', 'exclude'), 'utf8'), '# own line\n/app/junit.xml\n/app/TestResults/**/*.trx\n');
    assert.deepStrictEqual(runner.ignoreResults(repo, { results: ['junit.xml junit'] }).added, ['/junit.xml']);
    assert.deepStrictEqual(runner.ignoreResults(null, verify), { added: [], ok: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runner: with a contract, the start folder of each "results" glob exists before the line runs', async () => {
  const cwd = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge-runner-'));
  try {
    const contract = { verify: { results: ['test-results/junit/*.xml junit', '*.trx trx', '../out/*.xml junit'] } };
    const script = "require('node:fs').writeFileSync('test-results/junit/a.xml', '<testsuites/>')";
    const r = await runner.runLine([process.execPath, '-e', script], { cwd, contract });
    assert.strictEqual(r.exit, 0);
    assert.ok(fs.existsSync(path.join(cwd, 'test-results', 'junit', 'a.xml')));
    assert.strictEqual(runner.collectResults(contract, { cwd, sinceMs: r.startedMs }).length, 1);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});
