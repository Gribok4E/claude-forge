'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const results = require('../scripts/lib/results.js');

const { parseTrx, parseJUnit, parseResultFile, mergeResults, findIds } = results;
const FIXTURES = path.join(__dirname, 'fixtures', 'results');
const AC = /\bAC-\d+(\.\d+)?\b/g;

function fixture(name) {
  return fs.readFileSync(path.join(FIXTURES, name), 'utf8');
}

function byName(result, part) {
  const hits = result.tests.filter((t) => t.name.includes(part));
  assert.strictEqual(hits.length, 1, `one test with "${part}" expected, found ${hits.length}`);
  return hits[0];
}

function counts(result) {
  return [result.total, result.passed, result.failed, result.skipped];
}

function checkShape(result, format) {
  assert.deepStrictEqual(
    Object.keys(result).sort(),
    ['durationMs', 'failed', 'format', 'passed', 'skipped', 'tests', 'total', 'warnings'].sort()
  );
  assert.strictEqual(result.format, format);
  assert.strictEqual(result.total, result.tests.length);
  assert.strictEqual(result.passed + result.failed + result.skipped, result.total);
  assert.ok(Array.isArray(result.warnings));
  assert.ok(Number.isFinite(result.durationMs) && result.durationMs >= 0);
  for (const t of result.tests) {
    assert.strictEqual(typeof t.name, 'string');
    assert.strictEqual(typeof t.className, 'string');
    assert.ok(['passed', 'failed', 'skipped'].includes(t.outcome));
    assert.ok(Number.isFinite(t.durationMs) && t.durationMs >= 0);
    assert.strictEqual(typeof t.message, 'string');
  }
}

function trx(resultsXml, summaryXml) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010">',
    resultsXml === null ? '' : `<Results>${resultsXml}</Results>`,
    summaryXml || '',
    '</TestRun>',
  ].join('\n');
}

function withTemp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge results '));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------- TRX ----------

test('TRX from a real xUnit run: counts, names, class names, outcomes', () => {
  const r = parseTrx(fixture('trx-xunit.trx'));
  checkShape(r, 'trx');
  assert.deepStrictEqual(counts(r), [6, 4, 1, 1]);
  assert.deepStrictEqual(r.warnings, []);
  assert.ok(r.tests.every((t) => t.className === 'Tests.A.InvoiceTests'));
  assert.strictEqual(byName(r, 'AC-001.1').outcome, 'passed');
  assert.strictEqual(byName(r, 'AC-002.1').outcome, 'skipped');
  assert.strictEqual(byName(r, 'AC-002.1').message, 'not ready');
  assert.strictEqual(r.durationMs, 277);
});

test('TRX: a name with XML entities is decoded', () => {
  const r = parseTrx(fixture('trx-xunit.trx'));
  const t = byName(r, 'AC-001.2');
  assert.strictEqual(t.name, 'AC-001.2 rejects a negative amount <b> & "q"');
});

test('TRX: a failed test carries the message and the start of the stack trace', () => {
  const t = byName(parseTrx(fixture('trx-xunit.trx')), 'AC-001.2');
  assert.strictEqual(t.outcome, 'failed');
  assert.ok(t.message.startsWith('Assert.Equal() Failure: Values differ\nExpected: 1\nActual:   2'));
  assert.ok(t.message.includes('at Tests.A.InvoiceTests.Rejects() in /work/dotnet/sln/Tests.A/ATests.cs:line 11'));
});

test('TRX: a long stack trace is cut', () => {
  const r = parseTrx(fixture('trx-mstest-datarow.trx'));
  const t = byName(r, '(-2.5,-3)');
  assert.ok(t.message.includes('Expected:<-3>. Actual:<-2>.'));
  assert.ok(t.message.includes('at line5()'));
  assert.ok(!t.message.includes('at line6()'));
});

test('TRX: each xUnit data row is its own test', () => {
  const r = parseTrx(fixture('trx-xunit.trx'));
  const rows = r.tests.filter((t) => t.name.startsWith('AC-003.1 rounds half up('));
  assert.strictEqual(rows.length, 2);
});

test('TRX: a failed MSTest data row inside InnerResults is reported', () => {
  const r = parseTrx(fixture('trx-mstest-datarow.trx'));
  checkShape(r, 'trx');
  assert.deepStrictEqual(r.tests.map((t) => [t.name, t.outcome]), [
    ['AC-020.1 rounds (2.5,3)', 'passed'],
    ['AC-020.1 rounds (-2.5,-3)', 'failed'],
    ['AC-020.2 takes too long', 'failed'],
  ]);
  assert.deepStrictEqual(counts(r), [3, 1, 2, 0]);
  assert.strictEqual(r.tests[1].className, 'Tests.C.RoundTests');
  assert.deepStrictEqual(r.warnings, [], 'the counters match the parent rows, so no warning');
});

test('TRX: duration text is converted to milliseconds', () => {
  const r = parseTrx(fixture('trx-mstest-datarow.trx'));
  assert.strictEqual(r.tests[0].durationMs, 10);
  assert.strictEqual(r.tests[2].durationMs, 86400000 + 2500);
  const one = parseTrx(trx('<UnitTestResult testName="a" duration="00:00:01.2345678" outcome="Passed"/>'));
  assert.strictEqual(one.tests[0].durationMs, 1234.568);
  assert.strictEqual(one.durationMs, 1234.568, 'without Times the total is the sum of the tests');
  const odd = parseTrx(trx('<UnitTestResult testName="a" duration="soon" outcome="Passed"/><UnitTestResult testName="b" outcome="Passed"/>'));
  assert.deepStrictEqual(odd.tests.map((t) => t.durationMs), [0, 0]);
  assert.strictEqual(parseTrx(fixture('trx-skipped-only.trx')).durationMs, 1500);
});

test('TRX: outcome map', () => {
  const map = {
    Passed: 'passed',
    Failed: 'failed',
    Error: 'failed',
    Timeout: 'failed',
    Aborted: 'failed',
    NotExecuted: 'skipped',
    Inconclusive: 'skipped',
    Pending: 'skipped',
    Warning: 'skipped',
    SomethingNew: 'skipped',
  };
  const rows = Object.keys(map).map((o) => `<UnitTestResult testName="t ${o}" outcome="${o}"/>`).join('');
  const r = parseTrx(trx(rows + '<UnitTestResult testName="t none"/>'));
  for (const [raw, outcome] of Object.entries(map)) {
    assert.strictEqual(byName(r, `t ${raw}`).outcome, outcome, raw);
  }
  assert.strictEqual(byName(r, 't none').outcome, 'skipped');
  assert.deepStrictEqual(counts(r), [11, 1, 4, 6]);
});

test('TRX: zero tests gives total 0', () => {
  const r = parseTrx(fixture('trx-empty.trx'));
  checkShape(r, 'trx');
  assert.deepStrictEqual(counts(r), [0, 0, 0, 0]);
  assert.deepStrictEqual(r.tests, []);
  assert.deepStrictEqual(r.warnings, []);
});

test('TRX: a file with only skipped tests has passed 0', () => {
  const r = parseTrx(fixture('trx-skipped-only.trx'));
  checkShape(r, 'trx');
  assert.deepStrictEqual(counts(r), [3, 0, 0, 3]);
  assert.strictEqual(r.tests[0].className, 'Tests.B.BankTests');
  assert.strictEqual(r.tests[1].className, '');
  assert.deepStrictEqual(r.warnings, []);
});

test('TRX: a mismatch between the counters and the listed results is a warning', () => {
  const r = parseTrx(fixture('trx-mismatch.trx'));
  assert.deepStrictEqual(counts(r), [2, 2, 0, 0], 'the counts come from the listed results');
  assert.strictEqual(r.warnings.length, 1);
  assert.match(r.warnings[0], /total=5/);
  assert.match(r.warnings[0], /total=2/);
});

test('TRX: each counter is compared', () => {
  const row = '<UnitTestResult testName="a" outcome="Passed"/><UnitTestResult testName="b" outcome="Error"/>';
  const summary = (c) => `<ResultSummary outcome="Failed"><Counters ${c}/></ResultSummary>`;
  assert.deepStrictEqual(parseTrx(trx(row, summary('total="2" passed="1" failed="0" error="1"'))).warnings, []);
  assert.strictEqual(parseTrx(trx(row, summary('total="2" passed="2" failed="0" error="1"'))).warnings.length, 1);
  assert.strictEqual(parseTrx(trx(row, summary('total="2" passed="1" failed="0" error="0"'))).warnings.length, 1);
  assert.strictEqual(parseTrx(trx(row, summary('total="3" passed="1" failed="1"'))).warnings.length, 1);
});

test('TRX: missing counters and a bad run outcome without a failed test are warnings', () => {
  const row = '<UnitTestResult testName="a" outcome="Passed"/>';
  const none = parseTrx(trx(row));
  assert.strictEqual(none.warnings.length, 1);
  assert.match(none.warnings[0], /Counters/);
  const aborted = parseTrx(trx(row, '<ResultSummary outcome="Aborted"><Counters total="1" passed="1" failed="0"/></ResultSummary>'));
  assert.strictEqual(aborted.warnings.length, 1);
  assert.match(aborted.warnings[0], /Aborted/);
  assert.deepStrictEqual(counts(aborted), [1, 1, 0, 0]);
});

test('TRX: a namespace prefix on the elements is accepted', () => {
  const text = '<t:TestRun xmlns:t="urn:x"><t:Results><t:UnitTestResult testName="a" outcome="Passed"/></t:Results>'
    + '<t:ResultSummary outcome="Completed"><t:Counters total="1" passed="1" failed="0"/></t:ResultSummary></t:TestRun>';
  const r = parseTrx(text);
  assert.deepStrictEqual(counts(r), [1, 1, 0, 0]);
  assert.deepStrictEqual(r.warnings, []);
});

test('TRX: wrong root is EFORMAT, broken XML is EXML', () => {
  assert.throws(() => parseTrx(fixture('junit-jest.xml')), (e) => e.code === 'EFORMAT');
  assert.throws(() => parseTrx('<TestRun><Results>'), (e) => e.code === 'EXML');
});

// ---------- JUnit ----------

test('JUnit from a real "node --test" run: nested suites, failed, skipped, todo', () => {
  const r = parseJUnit(fixture('junit-node.xml'));
  checkShape(r, 'junit');
  assert.deepStrictEqual(counts(r), [6, 3, 1, 2]);
  assert.deepStrictEqual(r.warnings, []);
  assert.strictEqual(byName(r, 'AC-001.1').outcome, 'passed');
  assert.strictEqual(byName(r, 'AC-002.1').outcome, 'skipped');
  assert.strictEqual(byName(r, 'AC-002.1').message, 'not ready');
  assert.strictEqual(byName(r, 'AC-003.2').outcome, 'passed');
  assert.strictEqual(byName(r, 'AC-003.2').className, 'invoice.totals');
  assert.strictEqual(byName(r, 'AC-003.3').outcome, 'skipped');
  assert.strictEqual(byName(r, 'AC-003.1').className, 'invoice');
});

test('JUnit: a name with XML entities is decoded', () => {
  const t = byName(parseJUnit(fixture('junit-node.xml')), 'AC-001.2');
  assert.strictEqual(t.name, 'AC-001.2 rejects a negative amount <b> & "q"');
  assert.strictEqual(t.outcome, 'failed');
  assert.ok(t.message.startsWith('Expected values to be strictly equal:\n\n1 !== 2'));
  const jest = byName(parseJUnit(fixture('junit-jest.xml')), 'AC-040.2');
  assert.strictEqual(jest.name, 'cart AC-040.2 it\'s "empty" at start');
});

test('JUnit: seconds are converted to milliseconds', () => {
  const r = parseJUnit(fixture('junit-node.xml'));
  assert.strictEqual(byName(r, 'AC-001.1').durationMs, 0.267);
  assert.strictEqual(r.durationMs, 1.357, 'no time on the root: the top suites plus the top test cases');
  assert.strictEqual(parseJUnit(fixture('junit-vitest.xml')).durationMs, 500);
  assert.strictEqual(parseJUnit(fixture('junit-pytest.xml')).durationMs, 51, 'the sum of the suites');
  const s = parseJUnit(fixture('junit-surefire.xml'));
  assert.strictEqual(s.durationMs, 1234500, 'a thousands comma is accepted');
  assert.strictEqual(s.tests[0].durationMs, 12);
  const odd = parseJUnit('<testsuite><testcase name="a" time="0,005"/><testcase name="b" time="x"/><testcase name="c"/></testsuite>');
  assert.deepStrictEqual(odd.tests.map((t) => t.durationMs), [5, 0, 0]);
});

test('JUnit from "node --test": a passed entry that is only a file is not a test', () => {
  const r = parseJUnit(fixture('junit-node-empty.xml'));
  checkShape(r, 'junit');
  assert.deepStrictEqual(counts(r), [0, 0, 0, 0]);
  assert.strictEqual(r.warnings.length, 1);
  assert.match(r.warnings[0], /t\/empty\.test\.js/);
});

test('JUnit from "node --test": a failed file entry stays a failed test', () => {
  const text = '<testsuites><testcase name="t\\bad.test.js" time="0.05" classname="test" file="C:\\work\\t\\bad.test.js">'
    + '<failure type="testCodeFailure" message="test failed"/></testcase></testsuites>';
  const r = parseJUnit(text);
  assert.deepStrictEqual(counts(r), [1, 0, 1, 0]);
  const passed = parseJUnit(text.replace(/<failure[^>]*\/>/, ''));
  assert.deepStrictEqual(counts(passed), [0, 0, 0, 0], 'a Windows path is matched too');
  const real = parseJUnit('<testsuites><testcase name="works" classname="test" file="/work/t/a.test.js"/></testsuites>');
  assert.deepStrictEqual(counts(real), [1, 1, 0, 0]);
});

test('JUnit Vitest: CDATA with a fake testcase inside is not a test', () => {
  const r = parseJUnit(fixture('junit-vitest.xml'));
  checkShape(r, 'junit');
  assert.deepStrictEqual(counts(r), [3, 1, 1, 1]);
  const failed = byName(r, 'AC-012.3');
  assert.strictEqual(failed.name, 'invoice > AC-012.3 rejects a negative amount');
  assert.strictEqual(failed.className, 'src/invoice.test.ts');
  assert.ok(failed.message.startsWith('expected 1 to be 2 // Object.is equality'));
  assert.ok(failed.message.includes('<testcase name="fake"/>'));
  assert.strictEqual(byName(r, 'AC-012.4').outcome, 'skipped');
});

test('JUnit Jest: a failure without a message attribute uses its text', () => {
  const r = parseJUnit(fixture('junit-jest.xml'));
  checkShape(r, 'junit');
  assert.deepStrictEqual(counts(r), [3, 1, 1, 1]);
  const failed = byName(r, 'AC-040.2');
  assert.ok(failed.message.startsWith('Error: expect(received).toBe(expected) // Object.is equality'));
  assert.ok(failed.message.includes('at Object.<anonymous> (/work/src/cart.test.js:9:24)'));
  assert.strictEqual(r.durationMs, 1250);
});

test('JUnit Playwright: a retry is listed twice, so a mixed rerun stays failed', () => {
  const r = parseJUnit(fixture('junit-playwright.xml'));
  checkShape(r, 'junit');
  assert.deepStrictEqual(counts(r), [3, 1, 1, 1]);
  const same = r.tests.filter((t) => t.name === 'AC-020.1 login works');
  assert.deepStrictEqual(same.map((t) => t.outcome), ['failed', 'passed']);
  assert.strictEqual(same[0].durationMs, 5200);
  assert.strictEqual(r.durationMs, 12500);
});

test('JUnit pytest: error is failed, a failed parameter row is reported, xfail is skipped', () => {
  const r = parseJUnit(fixture('junit-pytest.xml'));
  checkShape(r, 'junit');
  assert.deepStrictEqual(counts(r), [5, 1, 2, 2]);
  assert.strictEqual(byName(r, 'test_setup_breaks').outcome, 'failed');
  assert.ok(byName(r, 'test_setup_breaks').message.startsWith('failed on setup with "fixture \'db\' not found"'));
  assert.strictEqual(byName(r, 'test_round[2.5-3]').outcome, 'failed');
  assert.ok(byName(r, 'test_round[2.5-3]').message.includes('>       assert round(value) == expected'));
  assert.strictEqual(byName(r, 'test_known_bug').outcome, 'skipped');
  assert.strictEqual(byName(r, 'test_later').message.split('\n')[0], 'not ready');
});

test('JUnit Surefire: root testsuite, error, failed data row, flaky stays passed', () => {
  const r = parseJUnit(fixture('junit-surefire.xml'));
  checkShape(r, 'junit');
  assert.deepStrictEqual(counts(r), [5, 2, 2, 1]);
  assert.strictEqual(byName(r, '[2] value=-1').outcome, 'failed');
  assert.ok(byName(r, '[2] value=-1').message.startsWith('expected: <0> but was: <-1>'));
  assert.strictEqual(byName(r, 'loadsRates').outcome, 'failed');
  assert.ok(byName(r, 'loadsRates').message.startsWith('java.lang.IllegalStateException: no rates'));
  assert.strictEqual(byName(r, 'flakyButGreen').outcome, 'passed');
  assert.strictEqual(byName(r, 'addsLines').className, 'com.example.InvoiceTest');
});

test('JUnit: failure wins over skipped, the class name falls back to the suite name', () => {
  const r = parseJUnit('<testsuites><testsuite name="outer"><testsuite name="inner">'
    + '<testcase name="both"><skipped/><failure message="boom"/></testcase>'
    + '<testcase name="err"><error/></testcase>'
    + '<testcase/></testsuite></testsuite></testsuites>');
  assert.deepStrictEqual(r.tests.map((t) => [t.name, t.className, t.outcome, t.message]), [
    ['both', 'inner', 'failed', 'boom'],
    ['err', 'inner', 'failed', ''],
    ['', 'inner', 'passed', ''],
  ]);
});

test('JUnit: zero tests gives total 0', () => {
  for (const text of [fixture('junit-empty.xml'), '<testsuites/>', '<testsuite name="s" tests="0"></testsuite>']) {
    const r = parseJUnit(text);
    checkShape(r, 'junit');
    assert.deepStrictEqual(counts(r), [0, 0, 0, 0]);
  }
});

test('JUnit: a file with only skipped tests has passed 0', () => {
  const r = parseJUnit(fixture('junit-skipped-only.xml'));
  checkShape(r, 'junit');
  assert.deepStrictEqual(counts(r), [2, 0, 0, 2]);
  assert.strictEqual(r.tests[1].message, 'blocked');
});

test('JUnit: CRLF and a BOM are handled', () => {
  const text = '\uFEFF' + fixture('junit-vitest.xml').replace(/\r?\n/g, '\r\n');
  const r = parseJUnit(text);
  assert.deepStrictEqual(counts(r), [3, 1, 1, 1]);
  assert.ok(r.tests.every((t) => !t.message.includes('\r')));
});

test('JUnit: a cut file is EXML, a wrong root is EFORMAT', () => {
  const text = fixture('junit-vitest.xml');
  assert.throws(() => parseJUnit(text.slice(0, text.indexOf('<system-out>'))), (e) => e.code === 'EXML');
  assert.throws(() => parseJUnit(fixture('trx-xunit.trx')), (e) => e.code === 'EFORMAT');
});

test('JUnit: 50,000 nested suites do not overflow the stack', () => {
  const depth = 50000;
  const text = '<testsuites>' + '<testsuite name="s">'.repeat(depth) + '<testcase name="deep"/>' + '</testsuite>'.repeat(depth) + '</testsuites>';
  assert.deepStrictEqual(counts(parseJUnit(text)), [1, 1, 0, 0]);
});

// ---------- parseResultFile ----------

test('parseResultFile detects the format from the root element', () => {
  withTemp((dir) => {
    const cases = [
      ['trx-xunit.trx', 'a result.trx', 'trx', 6],
      ['junit-node.xml', 'node.xml', 'junit', 6],
      ['junit-surefire.xml', 'TEST-com.example.InvoiceTest.txt', 'junit', 5],
    ];
    for (const [from, to, format, total] of cases) {
      const file = path.join(dir, to);
      fs.copyFileSync(path.join(FIXTURES, from), file);
      const r = parseResultFile(file);
      checkShape(r, format);
      assert.strictEqual(r.total, total);
    }
  });
});

test('parseResultFile reads UTF-8 with a BOM and UTF-16 files', () => {
  withTemp((dir) => {
    const text = '<?xml version="1.0"?>\r\n<testsuite><testcase name="AC-001.1 caf\u00e9"/></testsuite>\r\n';
    const files = {
      'bom.xml': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]),
      'utf16le.xml': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
      'utf16be.xml': Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]),
    };
    for (const [name, bytes] of Object.entries(files)) {
      const file = path.join(dir, name);
      fs.writeFileSync(file, bytes);
      assert.strictEqual(parseResultFile(file).tests[0].name, 'AC-001.1 caf\u00e9', name);
    }
  });
});

test('parseResultFile: unknown root is EFORMAT, broken XML is EXML, both name the file', () => {
  withTemp((dir) => {
    const html = path.join(dir, 'page.xml');
    fs.writeFileSync(html, '<html><body/></html>');
    assert.throws(() => parseResultFile(html), (e) => e.code === 'EFORMAT' && e.message.includes('page.xml') && e.message.includes('html'));
    const cut = path.join(dir, 'cut.trx');
    fs.writeFileSync(cut, fixture('trx-xunit.trx').slice(0, 3000));
    assert.throws(() => parseResultFile(cut), (e) => e.code === 'EXML' && e.message.includes('cut.trx'));
    const empty = path.join(dir, 'empty.xml');
    fs.writeFileSync(empty, '');
    assert.throws(() => parseResultFile(empty), (e) => e.code === 'EXML');
    assert.throws(() => parseResultFile(path.join(dir, 'missing.xml')), (e) => e.code === 'ENOENT');
  });
});

// ---------- mergeResults ----------

test('mergeResults adds counts, tests, durations and warnings', () => {
  const a = parseTrx(fixture('trx-xunit.trx'));
  const b = parseTrx(fixture('trx-mismatch.trx'));
  const before = JSON.stringify([a, b]);
  const m = mergeResults([a, b]);
  checkShape(m, 'trx');
  assert.deepStrictEqual(counts(m), [8, 6, 1, 1]);
  assert.strictEqual(m.durationMs, a.durationMs + b.durationMs);
  assert.deepStrictEqual(m.warnings, b.warnings);
  assert.deepStrictEqual(m.tests, a.tests.concat(b.tests));
  assert.strictEqual(JSON.stringify([a, b]), before, 'the inputs are not changed');
});

test('mergeResults: different formats give "mixed", an empty list gives total 0', () => {
  const m = mergeResults([parseTrx(fixture('trx-xunit.trx')), parseJUnit(fixture('junit-node.xml'))]);
  checkShape(m, 'mixed');
  assert.deepStrictEqual(counts(m), [12, 7, 2, 3]);
  const none = mergeResults([]);
  checkShape(none, 'none');
  assert.deepStrictEqual(counts(none), [0, 0, 0, 0]);
  assert.throws(() => mergeResults(null), (e) => e.code === 'EARG');
  assert.throws(() => mergeResults([{}]), (e) => e.code === 'EARG');
});

test('mergeResults counts from the tests, not from the count fields', () => {
  const a = parseJUnit(fixture('junit-skipped-only.xml'));
  const lied = Object.assign({}, a, { passed: 2, skipped: 0 });
  assert.deepStrictEqual(counts(mergeResults([lied])), [2, 0, 0, 2]);
});

// ---------- findIds ----------

test('findIds joins IDs in test names with the outcomes', () => {
  const ids = findIds(parseTrx(fixture('trx-xunit.trx')), AC);
  assert.deepStrictEqual(Object.keys(ids).sort(), ['AC-001.1', 'AC-001.2', 'AC-002.1', 'AC-003.1']);
  assert.deepStrictEqual(ids['AC-001.1'], [{ name: 'AC-001.1 adds two numbers', outcome: 'passed' }]);
  assert.deepStrictEqual(ids['AC-001.2'].map((t) => t.outcome), ['failed']);
  assert.deepStrictEqual(ids['AC-002.1'].map((t) => t.outcome), ['skipped']);
  assert.strictEqual(ids['AC-003.1'].length, 2, 'two data rows for one ID');
});

test('findIds: several IDs in one name, the same ID twice, a retry, no ID', () => {
  const r = parseJUnit('<testsuite>'
    + '<testcase name="AC-1 and AC-2.1 and AC-1 again"/>'
    + '<testcase name="AC-2.1 retry"><failure/></testcase>'
    + '<testcase name="AC-2.1 retry"/>'
    + '<testcase name="xAC-9 FAC-7 no id here"/>'
    + '</testsuite>');
  const ids = findIds(r, AC);
  assert.deepStrictEqual(Object.keys(ids).sort(), ['AC-1', 'AC-2.1']);
  assert.deepStrictEqual(ids['AC-1'], [{ name: 'AC-1 and AC-2.1 and AC-1 again', outcome: 'passed' }]);
  assert.deepStrictEqual(ids['AC-2.1'].map((t) => t.outcome), ['passed', 'failed', 'passed']);
});

test('findIds works without the g flag, keeps the pattern state, refuses a non-RegExp', () => {
  const r = parseJUnit(fixture('junit-node.xml'));
  const plain = /AC-\d+\.\d+/;
  assert.deepStrictEqual(Object.keys(findIds(r, plain)).sort(), Object.keys(findIds(r, AC)).sort());
  assert.strictEqual(Object.keys(findIds(r, AC)).length, 6);
  const sticky = /\bAC-\d+(\.\d+)?\b/g;
  sticky.lastIndex = 5;
  findIds(r, sticky);
  assert.strictEqual(sticky.lastIndex, 5);
  assert.throws(() => findIds(r, 'AC-'), (e) => e.code === 'EARG');
  assert.deepStrictEqual(findIds(parseJUnit('<testsuites/>'), AC), {});
});

test('findIds: an ID named like an object member is safe', () => {
  const r = parseJUnit('<testsuite><testcase name="constructor works"/><testcase name="__proto__ works"/></testsuite>');
  const ids = findIds(r, /\b(constructor|__proto__)\b/g);
  assert.deepStrictEqual(ids.constructor, [{ name: 'constructor works', outcome: 'passed' }]);
  assert.deepStrictEqual(Object.keys(ids).sort(), ['__proto__', 'constructor']);
});

test('BK-121: TRX keeps the TestMethod name as methodName next to className', () => {
  const defs = '<TestDefinitions><UnitTest id="u1" name="Adds two"><TestMethod className="Tests.A.CalcTests" name="Adds_two_numbers"/></UnitTest><UnitTest id="u2" name="Old"><TestMethod className="Tests.A.CalcTests"/></UnitTest></TestDefinitions>';
  const r = parseTrx(trx('<UnitTestResult testId="u1" testName="Adds two (1,2)" outcome="Passed"/><UnitTestResult testId="u2" testName="Old" outcome="Passed"/><UnitTestResult testName="Free" outcome="Passed"/>', defs));
  checkShape(r, 'trx');
  assert.deepStrictEqual(r.tests.map((t) => [t.name, t.className, t.methodName]), [
    ['Adds two (1,2)', 'Tests.A.CalcTests', 'Adds_two_numbers'],
    ['Old', 'Tests.A.CalcTests', undefined],
    ['Free', '', undefined],
  ]);
});
