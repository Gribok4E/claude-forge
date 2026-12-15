'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const runner = require('../scripts/lib/runner');
const cleanroom = require('../scripts/lib/cleanroom');
const donelist = require('../scripts/lib/donelist');
const store = require('../scripts/lib/store');
const coverage = require('../scripts/lib/coverage');
const { makeToy } = require('./fixtures/05-build-verify/toy');
const { feature } = require('./fixtures/09b/g2-helper');

const PLUGIN = path.join(__dirname, '..');
const LIST = donelist.load(PLUGIN);
const TREE = 'tree-aaaa';
const byKey = (key) => LIST.find((item) => item.key === key);
const ev = (type, data) => ({ type, data });

function work(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `forge-ve-${name.replace(/\W+/g, '-')}-`));
  return dir;
}

const PASSED = (name) => `<testsuite><testcase classname="toy" name="${name}"/></testsuite>`;

function writeLine(file) {
  return [process.execPath, '-e', `require('fs').mkdirSync(require('path').dirname(${JSON.stringify(file)}),{recursive:true});require('fs').writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(PASSED('real test'))})`];
}

test('BK-003: a results file written by hand just before the line, or with a future time, never counts', async () => {
  const cwd = work('hand');
  try {
    const contract = { results: ['out/**/*.xml junit'] };
    fs.mkdirSync(path.join(cwd, 'out'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'out', 'fake.xml'), PASSED('AC-001.3 reads the value'));
    const future = path.join(cwd, 'out', 'future.xml');
    fs.writeFileSync(future, PASSED('AC-001.3 reads the value'));
    const later = new Date(Date.now() + 3600 * 1000);
    fs.utimesSync(future, later, later);
    const r = await runner.runLine(writeLine(path.join(cwd, 'out', 'real.xml')), { cwd, contract });
    assert.strictEqual(r.exit, 0, r.error || '');
    const found = runner.collectResults(contract, { cwd, sinceMs: r.startedMs });
    assert.deepStrictEqual(found.map((f) => path.basename(f.path)), ['real.xml']);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('BK-003: a results file the line rewrites counts again', async () => {
  const cwd = work('rewrite');
  try {
    const contract = { results: ['out/*.xml junit'] };
    const file = path.join(cwd, 'out', 'results.xml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, PASSED('old'));
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(file, old, old);
    const r = await runner.runLine(writeLine(file), { cwd, contract });
    assert.deepStrictEqual(runner.collectResults(contract, { cwd, sinceMs: r.startedMs }).map((f) => path.basename(f.path)), ['results.xml']);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('BK-004: a results file that the checkout wrote before the line (same second) does not count', async () => {
  const cwd = work('checkout');
  try {
    const contract = { results: ['out/*.xml junit'] };
    fs.mkdirSync(path.join(cwd, 'out'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'out', 'fake.xml'), PASSED('AC-003.1 exports the value'));
    const r = await runner.runLine([process.execPath, '-e', ''], { cwd, contract });
    assert.strictEqual(r.exit, 0);
    assert.deepStrictEqual(runner.collectResults(contract, { cwd, sinceMs: r.startedMs }), []);
    const snapshot = runner.snapshotResults(contract, { cwd });
    assert.deepStrictEqual(runner.collectResults(contract, { cwd, sinceMs: 0, before: snapshot }), [], 'an explicit snapshot works too');
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('BK-005: results under .claude/worktrees or a nested checkout never count', () => {
  const cwd = work('worktrees');
  try {
    const contract = { results: ['**/TestResults/*.xml junit'] };
    const files = [
      path.join(cwd, '.claude', 'worktrees', 'builder-T-009', 'TestResults', 'other.xml'),
      path.join(cwd, 'nested', 'TestResults', 'nested.xml'),
      path.join(cwd, 'src', 'TestResults', 'mine.xml'),
    ];
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, PASSED('AC-001.3 reads the value'));
    }
    fs.writeFileSync(path.join(cwd, 'nested', '.git'), 'gitdir: /elsewhere\n');
    const found = runner.collectResults(contract, { cwd, sinceMs: 0 });
    assert.deepStrictEqual(found.map((f) => path.basename(f.path)), ['mine.xml']);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

function sh(cwd, args) {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' }) }).trim();
}

test('BK-053: the clean checkout holds the submodules of the commit', () => {
  const toy = makeToy({ plan: false });
  const lib = work('libsrc');
  try {
    sh(lib, ['init', '--quiet']);
    fs.writeFileSync(path.join(lib, 'value.txt'), 'ok\n');
    sh(lib, ['add', '.']);
    sh(lib, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'lib']);
    sh(toy.top, ['submodule', 'add', '--quiet', lib, 'vendor/lib']);
    sh(toy.top, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', 'add lib']);
    const room = cleanroom.open(toy.ctx, 'HEAD');
    try {
      assert.strictEqual(fs.readFileSync(path.join(room.dir, 'vendor', 'lib', 'value.txt'), 'utf8'), 'ok\n');
    } finally {
      room.close();
    }
    fs.rmSync(path.join(toy.top, 'vendor', 'lib'), { recursive: true, force: true });
    fs.rmSync(lib, { recursive: true, force: true });
    assert.throws(() => cleanroom.open(toy.ctx, 'HEAD'), { code: 'EGIT', message: /the clean clone has no submodules: vendor\/lib/ });
  } finally {
    fs.rmSync(toy.ctx.tempRoot, { recursive: true, force: true });
    fs.rmSync(lib, { recursive: true, force: true });
    toy.cleanup();
  }
});

test('BK-120: a trace.run with source manual is no proof for ac-tests', () => {
  const item = byKey('ac-tests');
  const opts = { tree: TREE, approvedHashes: {} };
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: true, tree: TREE, source: 'manual' })], opts), 'open');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: false, tree: TREE }), ev('trace.run', { ok: true, tree: TREE, source: 'manual' })], opts), 'open');
  assert.strictEqual(donelist.proofState(item, [ev('trace.run', { ok: true, tree: TREE })], opts), 'proven');
});

test('BK-078: a later skipped cold start does not hide a red full run of the same tree', () => {
  const item = byKey('cold-start');
  const opts = { tree: TREE, tier: 'M', approvedHashes: {} };
  const red = ev('coldstart.run', { ok: false, result: 'red', mode: 'full', tree: TREE });
  const skipped = ev('coldstart.run', { ok: false, result: 'skipped', mode: 'full', tree: TREE });
  assert.strictEqual(donelist.proofState(item, [red, skipped], opts), 'open');
  const green = ev('coldstart.run', { ok: true, result: 'green', mode: 'full', tree: TREE });
  assert.strictEqual(donelist.proofState(item, [green, skipped], opts), 'proven');
  const otherTree = ev('coldstart.run', { ok: false, result: 'red', mode: 'full', tree: 'tree-old' });
  assert.strictEqual(donelist.proofState(item, [otherTree, skipped], opts), 'not-verified', 'a red run of another tree stays hidden');
});

const LCOV_SRC = 'src/Orders/Calc.cs';

function lcov(top, hit) {
  const da = [3, 4, 5].map((n) => `DA:${n},${hit(n)}`);
  return ['TN:', `SF:${path.join(top, ...LCOV_SRC.split('/'))}`, ...da, 'end_of_record', ''].join('\n');
}

test('BK-015: a coverage report older than the check line is not merged; a run outside verify is manual', () => {
  const made = feature({});
  try {
    made.repo.write(LCOV_SRC, 'class Calc\n{\n    int a;\n    int b;\n    int c;\n}\n');
    made.repo.commit('feat: calc');
    const fake = path.join(made.repo.top, 'scratch', 'lcov.info');
    made.repo.write('scratch/lcov.info', lcov(made.repo.top, () => 1));
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(fake, old, old);
    const sinceMs = Date.now() - 1000;
    made.repo.write('coverage/lcov.info', lcov(made.repo.top, (n) => (n === 5 ? 0 : 1)));
    const run = coverage.runFor(made.fresh(), { scope: 'milestone', sinceMs, verifyRun: true });
    assert.deepStrictEqual(run.reports, ['coverage/lcov.info']);
    assert.deepStrictEqual(run.ignored, ['scratch/lcov.info']);
    assert.strictEqual(run.ok, false, 'the hand-written report does not turn red into ok');
    const event = store.lastEvent(made.fresh(), 'coverage.run');
    assert.strictEqual(event.data.source, undefined);
    assert.strictEqual(event.data.ignored, 1);

    const manual = coverage.runFor(made.fresh(), { scope: 'milestone' });
    assert.strictEqual(manual.ok, true, 'without a run start every report is merged');
    assert.strictEqual(store.lastEvent(made.fresh(), 'coverage.run').data.source, 'manual');
    const item = byKey('coverage-and-faults');
    const events = store.events(made.fresh(), { type: 'coverage.run' });
    const tree = made.fresh().live.tree();
    assert.strictEqual(donelist.proofState(item, events, { tree, tier: 'S', approvedHashes: {} }), 'open', 'the manual record does not hide the red run');
  } finally {
    made.repo.cleanup();
  }
});

test('BK-121: a test named "class.method" matches a TRX row whose display name differs', () => {
  const evidence = require('../scripts/lib/evidence');
  const row = { name: 'Adds two (1,2)', className: 'Tests.A.CalcTests', methodName: 'Adds_two_numbers', outcome: 'passed' };
  assert.strictEqual(evidence.sameTest(row, 'Tests.A.CalcTests.Adds_two_numbers'), true);
  assert.strictEqual(evidence.sameTest(row, 'Tests.A.CalcTests.Adds two'), true, 'the name without arguments still matches');
  assert.strictEqual(evidence.sameTest(row, 'Tests.A.CalcTests.Other'), false);
  assert.strictEqual(evidence.sameTest(Object.assign({}, row, { className: '' }), '.Adds_two_numbers'), false, 'no class: no method match');
});
