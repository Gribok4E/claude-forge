'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const verdict = require('../scripts/lib/verdict');
const { resultFiles } = require('./fixtures/05-build-verify/toy');

const FAILING = 'Tests.A.InvoiceTests.AC-001.2 rejects a negative amount <b> & "q"';
const SKIPPED = 'Tests.A.InvoiceTests.AC-002.1 skipped by attribute';
const BASELINE = { kind: 'run', failed: [FAILING], skipped: [SKIPPED], flaky: [] };

function read(name) {
  return verdict.readRun(resultFiles(name));
}

function junit(cases) {
  const rows = cases.map((c) => `<testcase classname="${c.cls || 'toy'}" name="${c.name}">${c.fail ? '<failure message="x"/>' : c.skip ? '<skipped/>' : ''}</testcase>`).join('');
  return `<testsuites><testsuite name="s" tests="${cases.length}">${rows}</testsuite></testsuites>`;
}

function tempSet(cases) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge verdict '));
  try {
    const file = path.join(dir, 'r.xml');
    fs.writeFileSync(file, junit(cases));
    return verdict.readRun([file]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('verdict: zero tests, no file, cut file, crashed host are red', () => {
  const zero = verdict.judge(read('trx-v4'), 0, null);
  assert.strictEqual(zero.status, 'red');
  assert.deepStrictEqual(zero.reasons, ['zero tests ran']);

  const empty = verdict.judge(read('junit-empty'), 0, null);
  assert.deepStrictEqual([empty.status, empty.reasons], ['red', ['zero tests ran']]);
  assert.strictEqual(verdict.judge(read('junit-nomatch'), 0, null).status, 'red');

  const none = verdict.judge(verdict.readRun([]), 0, null);
  assert.deepStrictEqual([none.status, none.reasons], ['red', ['no result file']]);
  assert.deepStrictEqual(verdict.judge(null, 0, null).reasons, ['no result file']);

  const cutSet = read('junit-trunc');
  assert.strictEqual(cutSet.problems.length, 1);
  assert.match(cutSet.problems[0], /^junit\.xml: broken XML/);
  const cut = verdict.judge(cutSet, 0, null);
  assert.strictEqual(cut.status, 'red');
  assert.match(cut.reasons[0], /^broken result file: junit\.xml/);

  const crashedSet = read('trx-v7');
  assert.strictEqual(crashedSet.total, 0);
  const crashed = verdict.judge(crashedSet, 1, null);
  assert.strictEqual(crashed.status, 'red');
  assert.ok(crashed.reasons.includes('zero tests ran'));
  assert.ok(crashed.reasons.includes('exit code 1 with no failed test in the result files'));
});

test('verdict: a good file next to a broken file is red', () => {
  const files = resultFiles('trx-v2').concat(resultFiles('junit-trunc'));
  const set = verdict.readRun(files);
  assert.strictEqual(set.total, 1);
  assert.strictEqual(verdict.judge(set, 0, null).status, 'red');
});

test('verdict: overwritten result file is red through the exit code', () => {
  const set = read('trx-v2');
  assert.deepStrictEqual(verdict.countsOf(set), { total: 1, passed: 1, failed: 0, skipped: 0 });
  assert.strictEqual(verdict.judge(set, 0, null).status, 'green');
  const judged = verdict.judge(set, 1, null);
  assert.strictEqual(judged.status, 'red');
  assert.deepStrictEqual(judged.reasons, ['exit code 1 with no failed test in the result files']);
});

test('verdict: counts come from the test elements of every file', () => {
  const set = read('trx-v3');
  assert.deepStrictEqual(verdict.countsOf(set), { total: 7, passed: 5, failed: 1, skipped: 1 });
  assert.strictEqual(set.files.length, 2);
  assert.deepStrictEqual(verdict.failedNames(set), ['Tests.A.InvoiceTests :: AC-001.2 rejects a negative amount <b> & "q"']);
});

test('verdict: baseline failing and skipped keep green, new ones do not', () => {
  const set = read('trx-v3');
  const plain = verdict.judge(set, 1, null);
  assert.strictEqual(plain.status, 'red');
  assert.deepStrictEqual(plain.reasons, ['1 failed', '1 skipped outside the baseline']);
  assert.deepStrictEqual(plain.newFailed, [FAILING]);
  assert.deepStrictEqual(plain.newSkipped, [SKIPPED]);

  const known = verdict.judge(set, 1, BASELINE);
  assert.deepStrictEqual([known.status, known.reasons, known.newFailed, known.newSkipped], ['green', [], [], []]);

  const onlyFailed = verdict.judge(set, 1, { kind: 'run', failed: [FAILING], skipped: [] });
  assert.deepStrictEqual(onlyFailed.reasons, ['1 skipped outside the baseline']);

  const skippedOnly = read('trx-v5b');
  assert.strictEqual(verdict.judge(skippedOnly, 0, null).status, 'red');
  assert.strictEqual(verdict.judge(skippedOnly, 0, BASELINE).status, 'green');
  assert.strictEqual(verdict.judge(skippedOnly, 0, { kind: 'empty', skipped: [SKIPPED] }).status, 'red');
});

test('verdict: a skipped result is not counted as passed', () => {
  const set = read('trx-v5b');
  assert.deepStrictEqual(verdict.countsOf(set), { total: 2, passed: 1, failed: 0, skipped: 1 });
  assert.strictEqual(set.ids['AC-002.1'][0].status, 'skipped');
});

test('verdict: a baseline test that passed once must pass from then on', () => {
  const passing = tempSet([{ cls: 'Tests.A.InvoiceTests', name: 'AC-001.2 rejects a negative amount' }]);
  const base = { kind: 'run', failed: ['Tests.A.InvoiceTests.AC-001.2 rejects a negative amount'], skipped: [] };
  assert.deepStrictEqual(verdict.tightened(passing, base), ['Tests.A.InvoiceTests.AC-001.2 rejects a negative amount']);
  assert.deepStrictEqual(verdict.tightened(passing, null), []);
  assert.deepStrictEqual(verdict.tightened(passing, Object.assign({}, base, { kind: 'empty' })), []);

  const failing = tempSet([{ cls: 'Tests.A.InvoiceTests', name: 'AC-001.2 rejects a negative amount', fail: true }]);
  assert.strictEqual(verdict.judge(failing, 1, base).status, 'green');
  const strict = verdict.judge(failing, 1, base, { tightened: base.failed });
  assert.strictEqual(strict.status, 'red');
  assert.deepStrictEqual(strict.reasons, ['1 failed']);
});

test('verdict: a repeated test counts once, with the worst result', () => {
  const set = read('junit-retry');
  assert.deepStrictEqual(verdict.countsOf(set), { total: 1, passed: 0, failed: 1, skipped: 0 });
  assert.deepStrictEqual(set.ids['AC-020.1'], [{ test: 'flow.spec.ts :: AC-020.1 login works', status: 'failed' }]);
  assert.strictEqual(verdict.judge(set, 0, null).status, 'red');

  const order = tempSet([{ name: 'a' }, { name: 'a', fail: true }, { name: 'b', skip: true }, { name: 'b' }, { cls: 'other', name: 'a' }]);
  assert.deepStrictEqual(verdict.countsOf(order), { total: 3, passed: 1, failed: 1, skipped: 1 });
});

test('verdict: exit code and failed tests', () => {
  const red = tempSet([{ name: 'AC-001.1 a', fail: true }, { name: 'AC-001.2 b' }]);
  assert.deepStrictEqual(verdict.judge(red, 1, null).reasons, ['1 failed']);
  assert.deepStrictEqual(verdict.judge(red, 0, null).reasons, ['1 failed']);
  const green = tempSet([{ name: 'AC-001.1 a' }]);
  assert.strictEqual(verdict.judge(green, 0, null).status, 'green');
  assert.strictEqual(verdict.judge(green, 3, null).status, 'red');
});

test('verdict: judgeExit', () => {
  assert.strictEqual(verdict.judgeExit(0), 'green');
  assert.strictEqual(verdict.judgeExit(1), 'red');
  assert.strictEqual(verdict.judgeExit(3), 'red');
  assert.strictEqual(verdict.judgeExit(124), 'error');
  assert.strictEqual(verdict.judgeExit(127), 'error');
  assert.strictEqual(verdict.judgeExit(128), 'red');
});

test('verdict: IDs are read from test names in both spellings', () => {
  const set = read('trx-v1');
  assert.deepStrictEqual(Object.keys(set.ids).sort(), ['AC-001.1', 'AC-001.2', 'AC-002.1', 'AC-003.1', 'AC-004.1']);
  assert.deepStrictEqual(set.ids['AC-004.1'], [{ test: 'Tests.A.InvoiceTests :: Tests.A.InvoiceTests.NoDisplayName_AC_004_1', status: 'passed' }]);
  assert.strictEqual(set.ids['AC-003.1'].length, 2);
  assert.strictEqual(set.ids['AC-001.2'][0].status, 'failed');
  assert.deepStrictEqual(Object.keys(read('junit-pytest').ids), ['AC-001.1']);

  const mixed = tempSet([{ name: 'BR_014 and AB-002 and S-001, FL_003; R-007' }, { name: 'XAC-001.1 BR-0145 TESTS-001 M2 T-001 D-004' }]);
  assert.deepStrictEqual(Object.keys(mixed.ids).sort(), ['AB-002', 'BR-014', 'FL-003', 'R-007', 'S-001']);
  assert.strictEqual(verdict.normalizeId('AC_012_3'), 'AC-012.3');
  assert.strictEqual(verdict.normalizeId('BR_014'), 'BR-014');
  assert.strictEqual(verdict.normalizeId('AC-012.3'), 'AC-012.3');

  const rows = tempSet([{ name: 'BR-001.1 a row of the rule table' }, { name: 'Rule_BR_001_90_property' }, { name: 'BR-002. the sentence ends' }, { name: 'AB-003.2 has no rows' }]);
  assert.deepStrictEqual(Object.keys(rows.ids).sort(), ['AB-003', 'BR-001', 'BR-001.1', 'BR-001.90', 'BR-002']);
  assert.strictEqual(rows.ids['BR-001.1'].length, 1, 'a rule row is its own ID');
  assert.strictEqual(rows.ids['BR-001'].length, 2, 'the rule of the row is proven too');
  assert.strictEqual(verdict.normalizeId('BR_001_1'), 'BR-001.1');

  const own = verdict.readRun(resultFiles('trx-v2'), { pattern: /second/ });
  assert.deepStrictEqual(Object.keys(own.ids), ['second']);
});

test('verdict: mixed, then flaky', () => {
  const name = 'e2e :: AC-014.2 export shows the new total';
  const base = { scope: 'milestone', milestone: 2, task: null, tree: 't1', finished: true };
  const red = Object.assign({}, base, { run: 'r-0001', status: 'red', steps: [{ id: 'state', status: 'green' }, { id: 'e2e', status: 'red', failed: [name] }] });
  const pass1 = Object.assign({}, base, { run: 'r-0002', status: 'green', steps: [], flaky: [] });
  verdict.applyMixed(pass1, [red]);
  assert.strictEqual(pass1.status, 'mixed');
  assert.strictEqual(pass1.mixedFrom, 'r-0001');
  assert.deepStrictEqual(pass1.wasFailed, [name]);

  const pass2 = Object.assign({}, base, { run: 'r-0003', status: 'green', steps: [], flaky: [] });
  verdict.applyMixed(pass2, [red, pass1]);
  assert.strictEqual(pass2.status, 'green');
  assert.deepStrictEqual(pass2.flaky, [name]);

  const pass3 = Object.assign({}, base, { run: 'r-0004', status: 'green', steps: [], flaky: [] });
  verdict.applyMixed(pass3, [pass2, pass1, red]);
  assert.deepStrictEqual([pass3.status, pass3.flaky], ['green', [name]]);
});

test('verdict: the mixed rule looks only at the same code tree, scope and target', () => {
  const failed = ['toy :: a'];
  const red = { run: 'r-0001', status: 'red', scope: 'milestone', milestone: 2, task: null, tree: 't1', finished: true, failed };
  const fresh = (extra) => Object.assign({ run: 'r-0009', status: 'green', scope: 'milestone', milestone: 2, task: null, tree: 't1', finished: true, flaky: [] }, extra);
  assert.strictEqual(verdict.applyMixed(fresh(), [red]).status, 'mixed');
  assert.strictEqual(verdict.applyMixed(fresh({ tree: 't2' }), [red]).status, 'green');
  assert.strictEqual(verdict.applyMixed(fresh({ milestone: 3 }), [red]).status, 'green');
  assert.strictEqual(verdict.applyMixed(fresh({ scope: 'final', milestone: null }), [red]).status, 'green');
  assert.strictEqual(verdict.applyMixed(fresh(), [Object.assign({}, red, { finished: false })]).status, 'green');
  assert.strictEqual(verdict.applyMixed(fresh(), []).status, 'green');
  assert.strictEqual(verdict.applyMixed(fresh(), [Object.assign({}, red, { failed: [] })]).status, 'green', 'a red run without a failed test (a lint) is not flaky');
  const stillRed = fresh({ status: 'red' });
  assert.strictEqual(verdict.applyMixed(stillRed, [red]).status, 'red');
  const older = Object.assign({}, red, { run: 'r-0002', status: 'green', flaky: [] });
  assert.strictEqual(verdict.applyMixed(fresh(), [red, older]).status, 'green', 'only the last run counts');
  const task = { run: 'r-0003', status: 'red', scope: 'task', milestone: null, task: 'T-001', tree: 't1', finished: true, failed, kind: 'task-check' };
  assert.strictEqual(verdict.applyMixed(fresh({ scope: 'task', milestone: null, task: 'T-001', kind: 'task-green' }), [task]).status, 'mixed');
  assert.strictEqual(verdict.applyMixed(fresh({ scope: 'task', milestone: null, task: 'T-002' }), [task]).status, 'green');
});

test('verdict: output limit of failed names', () => {
  const cases = [];
  for (let i = 0; i < 500; i++) cases.push({ name: `case ${String(i).padStart(3, '0')}`, fail: true });
  const set = tempSet(cases);
  assert.strictEqual(set.failed, 500);
  assert.strictEqual(verdict.failedNames(set).length, 50);
  assert.strictEqual(verdict.failedNames(set, 5).length, 5);
  assert.deepStrictEqual(verdict.judge(set, 1, null).reasons, ['500 failed']);
});

test('verdict: zero tests is not red when the baseline level is none (no test suite yet)', () => {
  const none = { kind: 'run', level: 'none', failed: [], skipped: [], flaky: [] };
  assert.deepStrictEqual([verdict.judge(read('junit-empty'), 0, none).status, verdict.judge(read('junit-empty'), 0, none).reasons], ['green', []]);
  assert.deepStrictEqual(verdict.judge(read('junit-empty'), 0, Object.assign({}, none, { level: 'full' })).reasons, ['zero tests ran']);
  assert.deepStrictEqual(verdict.judge(read('junit-empty'), 0, Object.assign({}, none, { level: 'empty' })).reasons, ['zero tests ran']);
});
