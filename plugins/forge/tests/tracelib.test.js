'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const specdoc = require('../scripts/lib/specdoc');
const tracelib = require('../scripts/lib/tracelib');
const results = require('../scripts/lib/results');
const mutations = require('./fixtures/03-intake-discover-spec/mutations');
const sabotage = require('./fixtures/03-intake-discover-spec/sabotage');
const { makeWorld } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge tracelib test ')));
const worlds = [];
test.after(() => {
  worlds.forEach((world) => world.repo.cleanup());
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

const base = mutations.base();
const RULES = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', '03-intake-discover-spec', 'trace-rules.json'), 'utf8'));

function trace(lib, texts, ticket) {
  return lib.traceSpec(specdoc.fromTexts(Object.assign({}, base, texts), 'M'), { ticket: ticket === undefined ? 'FIN-1234' : ticket });
}

function swap(doc, from, to) {
  assert.ok(base[doc].includes(from), from);
  return { [doc]: base[doc].replace(from, to) };
}

/** [name, texts, code, id, message pattern]. One row per join of traceSpec. */
const JOINS = [
  ['R without a source', swap('spec', 'source: D-006\n', ''), 'T10', 'R-005', /has no source: nobody asked for it/],
  ['a source that is no decision', swap('spec', 'source: D-006', 'source: D-099'), 'T10', 'R-005', /source "D-099" is not a decision/],
  ['an observed rule is no source', swap('domain', 'status: confirmed (D-004', 'status: observed (D-004'), 'T10', 'R-003', /source "BR-015"/],
  ['a proposed rule is no source', swap('domain', 'status: confirmed (D-002', 'status: proposed (D-002'), 'T10', 'R-002', /source "BR-014"/],
  ['an example row that does not exist', swap('spec', 'Example: rows BR-017.1-2.', 'Example: rows BR-017.5-6.'), 'T15', 'AC-004.1', /example row BR-017\.6 does not exist/],
  ['a decision without carrier', swap('decisions', '; carrier: R-005', ''), 'T21', 'D-006', /has no carrier/],
  ['a carrier that does not exist', swap('decisions', 'carrier: R-004, BR-017', 'carrier: R-004, BR-077'), 'T21', 'D-005', /carrier BR-077 does not exist/],
  ['an N that is not in the log', swap('decisions', '- N-001 open 2026-12-05 round-3', '- N-002 open 2026-12-05 round-3'), 'T25', 'N-001', /is not in the decisions log/],
  ['a rule change that is not in domain.md', swap('spec', '- BR-016 new', '- BR-016 new\n- BR-031 relied on'), 'T30', 'BR-031', /is not in domain\.md/],
  ['a risk end that is no risk decision', swap('spec', 'risk D-007', 'risk D-001'), 'T60', 'AB-002', /D-001 is not a decision of kind "risk"/],
  ['an abuse end that names a missing R', swap('spec', '| R-005 |', '| R-009 |'), 'T60', 'AB-003', /R-009 does not exist/],
  ['an abuse end that names a missing row', swap('spec', 'another office. | BR-017.2 |', 'another office. | BR-017.9 |'), 'T60', 'AB-001', /row BR-017\.9 does not exist/],
];

function joinsFail(libDir) {
  const lib = require(path.join(libDir, 'tracelib.js'));
  if (lib.traceSpec(specdoc.fromTexts(base, 'M'), { ticket: 'FIN-1234' }).length > 0) return true;
  if (JOINS.some(([, texts, code, id]) => !trace(lib, texts).some((item) => item.code === code && item.id === id))) return true;
  const merged = { tests: [{ name: 'AC_001_1_export', outcome: 'skipped' }, { name: 'other', outcome: 'passed' }] };
  const skipped = lib.traceTests(['AC-001.1'], merged);
  const none = lib.traceTests(['AC-009.9'], merged);
  return skipped.passed.length !== 0 || skipped.missing.length !== 1 || none.matchedTests !== 0;
}

test('traceSpec: the clean sample has no problem; every join fires on its mutation', () => {
  assert.deepStrictEqual(trace(tracelib, {}), []);
  for (const [name, texts, code, id, text] of JOINS) {
    const found = trace(tracelib, texts).filter((item) => item.code === code && item.id === id);
    assert.strictEqual(found.length, 1, name);
    assert.match(found[0].msg, text, name);
    assert.strictEqual(found[0].level, 'error');
  }
});

test('traceSpec: the ticket key and "idea" are sources only when they fit', () => {
  assert.deepStrictEqual(trace(tracelib, swap('spec', 'source: D-006', 'source: idea')), []);
  assert.deepStrictEqual(trace(tracelib, {}, 'OPS-7').map((item) => [item.code, item.id]), [['T10', 'R-001']]);
  assert.match(trace(tracelib, swap('spec', 'source: D-006', 'source: FIN-9'), null)[1].msg, /the ticket \(none\)/);
  assert.deepStrictEqual(trace(tracelib, swap('decisions', 'carrier: R-005', 'carrier: no effect (logging only)')), []);
});

test('scanIds: a definition starts a heading, a list item or a table row; the rest are references', () => {
  const text = ['### R-001 Title', 'source: D-001, BR-014', '- AC-001.1 [calc]: see BR-014.2 and R-001.', '| BR-014.2 | x | AC-001.1 |', '  - D-003 nested', '* A-001: star item',
    '```', '### R-009 in a fence', '```', 'XR-002, R-0021 and AC-001.12a are no IDs; R-002. is one.'].join('\n');
  const scan = tracelib.scanIds(text);
  assert.deepStrictEqual(scan.defs.map((item) => [item.id, item.line, item.prefix, item.heading]),
    [['R-001', 1, 'R', true], ['AC-001.1', 3, 'AC', false], ['BR-014.2', 4, 'BR-row', false], ['D-003', 5, 'D', false], ['A-001', 6, 'A', false]]);
  assert.deepStrictEqual(scan.refs.map((item) => `${item.id}@${item.line}`), ['D-001@2', 'BR-014@2', 'BR-014.2@3', 'R-001@3', 'AC-001.1@4', 'R-002@10']);
  assert.deepStrictEqual(tracelib.scanIds('- T-001 card\nsee T-001 and R-001', [{ id: 'T', pattern: 'T-\\d{3}', file: 'plan.md' }]).refs.map((item) => item.id), ['T-001']);
  assert.deepStrictEqual(tracelib.scanIds('### R-001 x\r\n- AC-001.1: y\r\n').defs.length, 2);
});

test('traceDocs on the sample: green at the spec gate, with counts', () => {
  const w = world();
  const result = tracelib.traceDocs(w.ctx, { gate: 'spec', rules: RULES });
  assert.deepStrictEqual(result.problems, []);
  assert.strictEqual(result.defined, 5 + 12 + 18 + 4 + 4 + 1 + 1 + 8, 'R, AC, rule rows, BR, AB, A, N, D');
  assert.ok(result.references > 40);
});

test('traceDocs: T01 for an ID that is defined nowhere; an ID of a later document waits for its gate', () => {
  const w = world();
  w.edit('spec', 'source: D-006', 'source: D-006, D-044');
  w.edit('decisions', 'carrier: R-003', 'carrier: R-003, AC-003.7');
  w.edit('spec', 'check: count per month on the test data in M1.', 'check: count per month in M1, see DS-04 and T-012.');
  const atSpec = tracelib.traceDocs(w.ctx, { gate: 'spec', rules: [] }).problems;
  assert.deepStrictEqual(atSpec.map((item) => [item.code, item.id]), [['T01', 'D-044'], ['T01', 'AC-003.7']]);
  assert.match(atSpec[0].msg, /^D-044 \(spec\.md:\d+\) is defined nowhere$/);
  const atDesign = tracelib.traceDocs(w.ctx, { gate: 'design', rules: [] }).problems.map((item) => item.id);
  assert.deepStrictEqual(atDesign, ['D-044', 'DS-04', 'AC-003.7']);
  const atPlan = tracelib.traceDocs(w.ctx, { gate: 'm1', rules: [] }).problems.map((item) => item.id).sort();
  assert.deepStrictEqual(atPlan, ['AC-003.7', 'D-044', 'DS-04', 'M1', 'T-012']);
  w.repo.write(w.docPath('design'), '## DS-04 Data model\nR-001\n');
  w.repo.write(w.docPath('plan'), '### M1 First\n| AC-001.1 | unit | M1 |\n<!-- forge:tasks -->\n### T-012 Count\ncovers: AC-001.1\n');
  assert.deepStrictEqual(tracelib.traceDocs(w.ctx, { gate: 'finish', rules: [] }).problems.map((item) => item.id).sort(), ['AC-003.7', 'D-044']);
});

test('traceDocs: a property line of a money rule defines its ID (no T01)', () => {
  const w = world();
  w.edit('spec', '| BR-017.3 | Manager | * | exported | normal |', '| BR-017.3 | Manager | * | exported | normal |\n\nproperty BR-017.90: an export never holds a row of another office');
  w.edit('spec', 'check: count per month on the test data in M1.', 'check: count per month on the test data in M1, see BR-017.90.');
  assert.deepStrictEqual(tracelib.traceDocs(w.ctx, { gate: 'spec', rules: [] }).problems, []);
  assert.deepStrictEqual(tracelib.scanIds('property BR-001.90: x').defs.map((item) => [item.id, item.prefix]), [['BR-001.90', 'BR-row']]);
  assert.deepStrictEqual(tracelib.scanIds('see property BR-001.90 here').defs, []);
});

test('traceDocs: T02 for an ID that is defined twice', () => {
  const w = world();
  w.repo.write(w.docPath('design'), '## DS-01 Data\n\n## DS-02 Contracts\n\n## DS-01 Again\n\n### R-001 Export copy\n\n| R-002 | a table row is a reference |\n');
  fs.appendFileSync(path.join(w.repo.top, w.docPath('decisions')), '- D-008 default decided 2026-12-06 chat\n  Q: again? A: yes.\n  picked: default; basis: none; check: n/a; carrier: no effect (x)\n');
  const problems = tracelib.traceDocs(w.ctx, { gate: 'design', rules: [] }).problems;
  assert.deepStrictEqual(problems.map((item) => [item.code, item.id]), [['T02', 'D-008'], ['T02', 'DS-01'], ['T02', 'R-001']]);
  assert.match(problems[1].msg, /^DS-01 is defined twice in design\.md \(lines 1 and 5\)$/);
  assert.match(problems[2].msg, /^R-001 is defined in spec\.md and again in design\.md:7$/);
  w.repo.write(w.docPath('design'), '| DS-01 | summary row |\n| DS-01 | second table |\n\n## DS-01 Data\n');
  assert.deepStrictEqual(tracelib.traceDocs(w.ctx, { gate: 'design', rules: [] }).problems.map((item) => item.id), ['D-008'], 'table rows beside one heading are no second definition');
});

test('traceDocs: a row of trace-rules.json is red from its gate on and skips manual criteria', () => {
  const w = world();
  w.edit('spec', '- AC-005.1:', '- AC-005.1 [manual: the audit screen has no test tool]:');
  const acs = specdoc.parseSpec(base.spec).reqs.flatMap((req) => req.acs.map((ac) => ac.id));
  w.repo.write(w.docPath('design'), '## DS-01 Flow\ncovers R-001, R-002, R-003 and R-004\n');
  w.repo.write(w.docPath('plan'), '### M1 First\n' + acs.filter((id) => id !== 'AC-002.3' && id !== 'AC-005.1').map((id) => `| ${id} | unit | 1 |`).join('\n') + '\n');
  assert.deepStrictEqual(tracelib.traceDocs(w.ctx, { gate: 'spec', rules: RULES }).problems, []);
  assert.deepStrictEqual(tracelib.traceDocs(w.ctx, { gate: 'design', rules: RULES }).problems.map((item) => [item.code, item.id, item.msg]),
    [['T41', 'R-005', 'R-005 is named in no section of design.md']]);
  assert.deepStrictEqual(tracelib.traceDocs(w.ctx, { gate: 'plan', rules: RULES }).problems.map((item) => [item.code, item.id]), [['T40', 'AC-002.3'], ['T41', 'R-005']]);
  fs.rmSync(path.join(w.repo.top, w.docPath('plan')));
  assert.strictEqual(tracelib.traceDocs(w.ctx, { gate: 'plan', rules: RULES }).problems.filter((item) => item.code === 'T40').length, 11, 'a missing document holds no ID');
  assert.strictEqual(tracelib.traceDocs(w.ctx, { gate: 'plan' }).problems.filter((item) => item.code === 'T40').length, 11, 'without options.rules the rows of rules/trace-rules.json are used');
  const bare = Object.assign(Object.create(Object.getPrototypeOf(w.ctx)), w.ctx, { pluginRoot: path.join(root, 'no rules') });
  assert.deepStrictEqual(tracelib.traceDocs(bare, { gate: 'plan' }).problems.filter((item) => item.code === 'T40'), [], 'no rules file in the plugin = no row');
});

test('loadRules: a missing or broken file gives no rows', () => {
  assert.deepStrictEqual(tracelib.loadRules(path.join(root, 'none')), []);
  fs.mkdirSync(path.join(root, 'plug', 'rules'), { recursive: true });
  fs.writeFileSync(path.join(root, 'plug', 'rules', 'trace-rules.json'), '{ broken');
  assert.deepStrictEqual(tracelib.loadRules(path.join(root, 'plug')), []);
  fs.writeFileSync(path.join(root, 'plug', 'rules', 'trace-rules.json'), JSON.stringify(RULES));
  assert.strictEqual(tracelib.loadRules(path.join(root, 'plug')).length, 2);
});

test('traceDocs at tier S: the decisions live in spec.md', () => {
  const s = world({ tier: 'S', ticket: null });
  const result = tracelib.traceDocs(s.ctx, { gate: 'spec', rules: [] });
  assert.deepStrictEqual(result.problems, []);
  s.edit('spec', 'source: D-001, BR-015', 'source: D-002, BR-015');
  assert.deepStrictEqual(tracelib.traceDocs(s.ctx, { gate: 'spec', rules: [] }).problems.map((item) => [item.code, item.id]), [['T01', 'D-002']]);
});

test('impact: every document line that refers to the IDs', () => {
  const w = world();
  w.repo.write(w.docPath('plan'), '| AC-002.1 | unit | 1 |\n### T-003 Voided\ncovers: R-002, R-0021\n');
  const hits = tracelib.impact(w.ctx, ['R-002', 'BR-014']);
  const of = (id, file) => hits.filter((hit) => hit.id === id && hit.file.endsWith(file)).map((hit) => hit.line);
  assert.deepStrictEqual(of('R-002', 'plan.md'), [1, 3]);
  assert.strictEqual(of('R-002', 'spec.md').length, 4, 'the heading and its three criteria');
  assert.strictEqual(of('R-002', 'decisions.md').length, 1);
  assert.strictEqual(of('BR-014', 'docs/domain.md').length, 1);
  assert.ok(of('BR-014', 'spec.md').length >= 9, 'the source line, the change line, the table and the examples');
  assert.ok(hits.every((hit) => !path.isAbsolute(hit.file) && typeof hit.text === 'string' && hit.line > 0));
  assert.deepStrictEqual(tracelib.impact(w.ctx, ['R-077']), []);
  assert.throws(() => tracelib.impact({ feature: null }, ['R-001']), { code: 'ENOFEATURE' });
});

test('idPatterns: the three name forms', () => {
  assert.deepStrictEqual(tracelib.idPatterns('AC-001.2'), ['AC-001.2', 'AC_001_2', 'AC001_2']);
  assert.deepStrictEqual(tracelib.idPatterns('BR-014.1'), ['BR-014.1', 'BR_014_1', 'BR014_1']);
  assert.deepStrictEqual(tracelib.idPatterns('S-003'), ['S-003', 'S_003', 'S003']);
});

test('traceTests: three name forms pass; zero matched tests, a failed test and a skipped test are red', () => {
  const t = (name, outcome, className) => ({ name, className: className || '', outcome, durationMs: 1, message: '' });
  const merged = { tests: [
    t('AC-001.1 exports one row per invoice', 'passed'),
    t('Export_AC_001_2_NoInvoices', 'passed'),
    t('AC001_3_TooMany', 'passed', 'ExportTests'),
    t('Voided', 'passed', 'Tests.AC_002_1'),
    t('AC_002_2_first', 'passed'),
    t('AC_002_2_second', 'failed'),
    t('AC_002_3_draft', 'skipped'),
    t('AC_001_10_other', 'passed'),
    t('BR_014_1 row', 'passed'),
    t('unrelated', 'passed'),
  ] };
  const got = tracelib.traceTests(['AC-001.1', 'AC-001.2', 'AC-001.3', 'AC-002.1', 'AC-002.2', 'AC-002.3', 'AC-003.1', 'BR-014.1'], merged);
  assert.deepStrictEqual(got, { passed: ['AC-001.1', 'AC-001.2', 'AC-001.3', 'AC-002.1', 'BR-014.1'], failed: ['AC-002.2'], missing: ['AC-002.3', 'AC-003.1'], matchedTests: 8 });
  assert.deepStrictEqual(tracelib.traceTests(['AC-001.1'], { tests: [t('AC_001_10_other', 'passed'), t('XAC_001_1', 'passed')] }), { passed: [], failed: [], missing: ['AC-001.1'], matchedTests: 0 });
  assert.deepStrictEqual(tracelib.traceTests(['AC-001.1'], null), { passed: [], failed: [], missing: ['AC-001.1'], matchedTests: 0 });
});

test('traceTests reads the merged result of lib/results.js', () => {
  const xml = '<testsuite name="s" tests="3"><testcase classname="ExportTests" name="AC_001_1_Rows" time="0.1"/>'
    + '<testcase classname="ExportTests" name="AC_001_2_Empty" time="0.1"><failure message="boom">x</failure></testcase>'
    + '<testcase classname="ExportTests" name="AC_001_3_Limit" time="0.1"><skipped/></testcase></testsuite>';
  const file = path.join(root, 'junit.xml');
  fs.writeFileSync(file, xml);
  const merged = results.mergeResults([results.parseResultFile(file)]);
  assert.deepStrictEqual(tracelib.traceTests(['AC-001.1', 'AC-001.2', 'AC-001.3'], merged), { passed: ['AC-001.1'], failed: ['AC-001.2'], missing: ['AC-001.3'], matchedTests: 3 });
});

test('sabotage: every broken copy of tracelib.js is caught', () => {
  const libDir = sabotage.copyLib(path.join(root, 'copy'));
  assert.strictEqual(joinsFail(libDir), false, 'the clean copy passes');
  for (const variant of sabotage.TRACE) assert.ok(sabotage.caught(libDir, variant, joinsFail), 'not caught: ' + variant[1]);
});
