'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { lib, feature, DESIGN } = require('./fixtures/09b/g2-helper');

const coverage = lib('coverage');
const store = lib('store');

const PRICE = Array.from({ length: 10 }, (_, i) => `    int p${i};`);
const REFUND = Array.from({ length: 10 }, (_, i) => `    int r${i};`);
const FILES = {
  'src/Orders/Price.cs': ['class Price', '{', ...PRICE, '}', ''].join('\n'),
  'src/Orders/Refund.cs': ['class Refund', '{', ...REFUND, '}', ''].join('\n'),
  'src/Orders/Audit.cs': 'class Audit\n{\n    int a;\n    int b;\n}\n',
  'src/Orders/IRefundPolicy.cs': '// the policy\npublic interface IRefundPolicy\n{\n    bool Allows(int days);\n}\n',
  'src/web/types.d.ts': 'export interface A { a: number }\n',
  'src/web/model.ts': 'import { A } from "./types";\nexport type B = A & { b: string };\n',
  'tests/OrderTests.cs': '[Fact]\npublic void A() {}\n',
  'docs/feat/notes.cs': 'class Notes {}\n',
};

function lines(from, to, hits) {
  const out = [];
  for (let n = from; n <= to; n += 1) out.push(`<line hits="${typeof hits === 'function' ? hits(n) : hits}" number="${n}" branch="false"/>`);
  return out.join('');
}

function cobertura(top) {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<coverage line-rate="0.8" version="1.9">',
    `<sources><source>${path.join(top, 'src')}</source></sources>`,
    '<packages><package name="Orders"><classes>',
    `<class name="Price" filename="Orders/Price.cs" line-rate="1"><lines>${lines(3, 12, 2)}</lines></class>`,
    `<class name="Price.Inner" filename="Orders\\Price.cs" line-rate="1"><lines>${lines(3, 4, 0)}</lines></class>`,
    `<class name="Gone" filename="/app/src/Orders/Gone.cs"><lines>${lines(1, 2, 1)}</lines></class>`,
    '</classes></package></packages></coverage>',
  ].join('\r\n');
}

function lcov(top, missed) {
  const da = [];
  for (let n = 3; n <= 12; n += 1) da.push(`DA:${n},${missed.includes(n) ? 0 : 3}`);
  return ['TN:', `SF:${path.join(top, 'src', 'ORDERS', 'refund.cs')}`, ...da, 'end_of_record', 'SF:/app/other.ts', 'DA:1,1', 'end_of_record', ''].join('\n');
}

function build(options) {
  const made = feature(options);
  for (const [name, text] of Object.entries(FILES)) made.repo.write(name, text);
  made.repo.commit('feat: orders');
  return made;
}

function reports(made, missed) {
  made.repo.write('TestResults/coverage.xml', cobertura(made.repo.top));
  made.repo.write('coverage/lcov.info', lcov(made.repo.top, missed));
}

function byFile(result) {
  return Object.fromEntries(result.files.map((item) => [item.file, item]));
}

test('coverage: threshold, missing file, declaration-only file', () => {
  const made = build({});
  try {
    reports(made, [5, 6, 7, 10]);
    const result = coverage.runFor(made.fresh(), { scope: 'milestone' });
    const files = byFile(result);
    assert.deepStrictEqual(files['src/Orders/Price.cs'], { file: 'src/Orders/Price.cs', state: 'measured', added: 13, coverable: 10, covered: 10, missed: [] });
    assert.deepStrictEqual(files['src/Orders/Refund.cs'], { file: 'src/Orders/Refund.cs', state: 'measured', added: 13, coverable: 10, covered: 6, missed: [5, 6, 7, 10] });
    assert.deepStrictEqual(files['src/Orders/Audit.cs'], { file: 'src/Orders/Audit.cs', state: 'not-in-report', added: 5, covered: 0 });
    assert.strictEqual(files['src/Orders/IRefundPolicy.cs'].state, 'declaration-only');
    assert.strictEqual(files['src/web/types.d.ts'].state, 'declaration-only');
    assert.strictEqual(files['src/web/model.ts'].state, 'declaration-only');
    assert.ok(!files['tests/OrderTests.cs'] && !files['docs/feat/notes.cs'] && !files['README.md']);
    assert.deepStrictEqual([result.covered, result.total, result.pct, result.min, result.pass, result.ok, result.mode], [16, 25, 64, 90, false, false, 'gate']);
    assert.deepStrictEqual(result.outside.sort(), ['/app/other.ts', '/app/src/Orders/Gone.cs']);
    assert.deepStrictEqual(result.reports, ['TestResults/coverage.xml', 'coverage/lcov.info']);
    const ctx = made.fresh();
    const saved = JSON.parse(fs.readFileSync(path.join(ctx.feature.paths.evidence, 'coverage-milestone.json'), 'utf8'));
    assert.deepStrictEqual([saved.covered, saved.total, saved.pass], [16, 25, false]);
    const event = store.lastEvent(ctx, 'coverage.run');
    assert.deepStrictEqual(event.data, { scope: 'milestone', tree: result.tree, ok: false, pct: 64, covered: 16, total: 25, min: 90, mode: 'gate', notInReport: 1, file: 'evidence/coverage-milestone.json', milestone: 1, source: 'manual' });
    assert.strictEqual(coverage.headLine(result), '64% of 25 added lines (need 90%): RED');
    assert.strictEqual(coverage.fileLine(files['src/Orders/Refund.cs'], 0), '  src/Orders/Refund.cs  6/10  missed 5-7, 10');
    assert.deepStrictEqual(coverage.mdSection(ctx).slice(0, 2), ['Diff coverage (milestone): 64% of 25 added lines (need 90%): RED', '- src/Orders/Audit.cs not in the report: 0/5']);
  } finally {
    made.repo.cleanup();
  }
});

test('coverage: Cobertura sources and LCOV', () => {
  const made = build({});
  try {
    reports(made, []);
    const top = made.repo.top;
    const xml = coverage.readReport(top, 'TestResults/coverage.xml');
    assert.deepStrictEqual([...xml.hits.keys()], ['src/Orders/Price.cs']);
    assert.deepStrictEqual([xml.hits.get('src/Orders/Price.cs').get(3), xml.hits.get('src/Orders/Price.cs').get(12), xml.hits.get('src/Orders/Price.cs').size], [2, 2, 10]);
    assert.deepStrictEqual(xml.outside, ['/app/src/Orders/Gone.cs']);
    const info = coverage.readReport(top, path.join(top, 'coverage', 'lcov.info'));
    assert.deepStrictEqual([...info.hits.keys()].map((name) => name.toLowerCase()), ['src/orders/refund.cs']);
    made.repo.write('rel/lcov.info', 'SF:src/Orders/Audit.cs\nDA:3,1\nDA:4,0\nend_of_record\n');
    const base = made.fresh().feature.control.base.sha;
    const options = { from: base, to: 'HEAD', docsPath: 'docs/feat', min: 100, include: ['**/*.cs'], exclude: ['**/Refund.cs'], tests: ['tests/**'] };
    const result = coverage.run(top, Object.assign({ reports: ['TestResults/coverage.xml', 'rel/lcov.info'] }, options));
    assert.deepStrictEqual([result.covered, result.total, result.pct, result.pass], [11, 12, 91.6, false]);
    assert.deepStrictEqual(byFile(result)['src/Orders/Audit.cs'].missed, [4]);
    assert.strictEqual(coverage.run(top, Object.assign({}, options, { reports: ['rel/lcov.info'], include: ['**/*.md'] })).pass, true, 'no coverable added line passes');
    assert.throws(() => coverage.run(top, Object.assign({}, options, { reports: [] })), { code: 'ENOREPORT' });
    assert.deepStrictEqual(coverage.findReports(top, ['**/lcov.info', '**/coverage.xml']), ['TestResults/coverage.xml', 'coverage/lcov.info', 'rel/lcov.info']);
    assert.strictEqual(coverage.ranges([1, 2, 3, 7, 9, 10]), '1-3, 7, 9-10');
  } finally {
    made.repo.cleanup();
  }
});

test('coverage: stale report', () => {
  const made = build({});
  try {
    reports(made, []);
    const old = new Date(Date.now() - 3600 * 1000);
    fs.utimesSync(path.join(made.repo.top, 'TestResults', 'coverage.xml'), old, old);
    fs.utimesSync(path.join(made.repo.top, 'coverage', 'lcov.info'), old, old);
    assert.throws(() => coverage.runFor(made.fresh(), { scope: 'milestone' }), { code: 'ESTALE', message: /^coverage: the report TestResults\/coverage\.xml is older than the last change of src\/.+\. Run the line "task:" of "Verify commands" again\.$/ });
    assert.strictEqual(store.lastEvent(made.fresh(), 'coverage.run'), null);
  } finally {
    made.repo.cleanup();
  }
});

test('coverage: a profile with no report glob names the flag to use', () => {
  const made = build({ design: require('./fixtures/09b/g2-helper').DESIGN.replace('**/coverage.xml, **/lcov.info', '-') });
  try {
    const none = coverage.runFor(made.fresh(), { scope: 'milestone' });
    assert.deepStrictEqual([none.ok, none.line], [false, 'coverage: the quality profile names no report. Run the tests with coverage, then forgectl coverage --milestone --report <file>. Result: not verified.']);
  } finally {
    made.repo.cleanup();
  }
});

test('coverage: no report, mode none, tier S, task scope', () => {
  const made = build({});
  try {
    const none = coverage.runFor(made.fresh(), { scope: 'milestone' });
    assert.deepStrictEqual([none.ok, none.measured, none.notVerified], [false, false, 'no-result-files']);
    assert.strictEqual(none.line, 'coverage: no report found for **/coverage.xml, **/lcov.info. Run the check step first (the line "task:" of "Verify commands"). Result: not verified.');
    made.repo.write(process.platform === 'win32' ? 'dev.cmd' : 'dev', '#!/bin/sh\n');
    assert.match(coverage.runFor(made.fresh(), { scope: 'milestone' }).line, /Run the check step first \(\.\/dev check\)\. Result: not verified\.$/);
    fs.rmSync(path.join(made.repo.top, process.platform === 'win32' ? 'dev.cmd' : 'dev'));
    assert.strictEqual(store.lastEvent(made.fresh(), 'coverage.run'), null);
    assert.strictEqual(coverage.runFor(made.fresh(), { scope: 'milestone', reports: ['nope.info'] }).ok, false);
    assert.deepStrictEqual(coverage.mdSection(made.fresh()), ['Diff coverage: not measured.']);
    assert.throws(() => coverage.runFor(made.fresh(), { scope: 'staged' }), { code: 'ESCOPE' });
    made.repo.write('src/Orders/Audit.cs', 'class Audit\n{\n    int a;\n    int b;\n    int c;\n}\n');
    made.repo.write('src/Orders/Fresh.cs', 'class Fresh\n{\n    int a;\n}\n');
    made.repo.write('out/my.info', 'SF:src/Orders/Audit.cs\nDA:5,4\nend_of_record\nSF:src/Orders/Fresh.cs\nDA:3,0\nend_of_record\n');
    const task = coverage.runFor(made.fresh(), { scope: 'task', task: 'T-001', reports: [path.join(made.repo.top, 'out', 'my.info')] });
    assert.deepStrictEqual([task.covered, task.total, task.pct, task.ok, task.task], [1, 2, 50, false, 'T-001']);
    assert.deepStrictEqual(task.reports, ['out/my.info']);
  } finally {
    made.repo.cleanup();
  }
  const off = build({ design: DESIGN.replace('| recipe | gate | 90 |', '| recipe | none (no test project) | - |') });
  try {
    const result = coverage.runFor(off.fresh(), { scope: 'milestone' });
    assert.deepStrictEqual([result.ok, result.measured, result.notVerified], [true, false, 'coverage-mode-none']);
    assert.strictEqual(result.line, 'coverage: the profile row "coverage" has mode none (no test project). Result: not verified.');
  } finally {
    off.repo.cleanup();
  }
  const small = build({ tier: 'S' });
  try {
    const none = coverage.runFor(small.fresh(), { scope: 'final' });
    assert.deepStrictEqual([none.ok, none.measured, none.mode], [true, false, 'report']);
    small.repo.write('cov/x.info', 'SF:src/Orders/Audit.cs\nDA:3,0\nDA:4,0\nend_of_record\n');
    const result = coverage.runFor(small.fresh(), { scope: 'final', reports: ['cov/x.info'] });
    assert.deepStrictEqual([result.ok, result.pass, result.mode, result.milestone], [true, false, 'report', null]);
    assert.match(coverage.headLine(result), /report only$/);
  } finally {
    small.repo.cleanup();
  }
});

test('BK-015: reportTop searches the reports in the checkout of the check line and maps their paths against it', () => {
  const made = build({});
  const other = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge coverage checkout ')));
  try {
    for (const [name, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(other, name)), { recursive: true });
      fs.writeFileSync(path.join(other, name), text);
    }
    fs.mkdirSync(path.join(other, 'TestResults'), { recursive: true });
    fs.mkdirSync(path.join(other, 'coverage'), { recursive: true });
    fs.writeFileSync(path.join(other, 'TestResults', 'coverage.xml'), cobertura(other));
    fs.writeFileSync(path.join(other, 'coverage', 'lcov.info'), lcov(other, []));
    const here = coverage.runFor(made.fresh(), { scope: 'milestone', record: false });
    assert.deepStrictEqual([here.measured, here.notVerified], [false, 'no-result-files'], 'the main checkout has no report');
    const there = coverage.runFor(made.fresh(), { scope: 'milestone', record: false, reportTop: other, sinceMs: Date.now() - 60000, verifyRun: true });
    assert.deepStrictEqual([there.measured, there.reports, there.ignored, there.outside.length], [true, ['TestResults/coverage.xml', 'coverage/lcov.info'], [], 2]);
    assert.strictEqual(byFile(there)['src/Orders/Price.cs'].state, 'measured');
    assert.strictEqual(byFile(there)['src/Orders/Refund.cs'].state, 'measured');
  } finally {
    fs.rmSync(other, { recursive: true, force: true });
    made.repo.cleanup();
  }
});

test('BK-015: forgectl coverage names the merged reports of a manual run and the ignored reports', () => {
  const command = require('../scripts/commands/coverage');
  const libCoverage = require('../scripts/lib/coverage');
  const made = build({});
  try {
    reports(made, []);
    const out = [];
    const ctx = Object.assign(made.fresh(), { out: { line: (text) => out.push(text) } });
    command.run(ctx, []);
    assert.ok(out.includes('manual run: not proof; reports merged: TestResults/coverage.xml, coverage/lcov.info'), out.join('\n'));
    assert.ok(!out.some((line) => line.startsWith('reports ignored')), 'nothing was ignored');
    const real = libCoverage.runFor;
    const seen = [];
    try {
      libCoverage.runFor = (c, o) => Object.assign(real(c, Object.assign({}, o, { record: false })), { ignored: ['scratch/lcov.info'], source: undefined });
      ctx.out = { line: (text) => seen.push(text) };
      command.run(ctx, []);
    } finally {
      libCoverage.runFor = real;
    }
    assert.ok(seen.includes('reports ignored (older than the run): scratch/lcov.info'), seen.join('\n'));
    assert.ok(!seen.some((line) => line.startsWith('manual run')), 'a verify run is no manual run');
  } finally {
    made.repo.cleanup();
  }
});
