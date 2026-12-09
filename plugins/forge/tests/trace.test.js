'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isolateGit, ctxFor } = require('./helpers/store');
const store = require('../scripts/lib/store');
const tracelib = require('../scripts/lib/tracelib');
const specdoc = require('../scripts/lib/specdoc');
const trace = require('../scripts/commands/trace');
const mutations = require('./fixtures/03-intake-discover-spec/mutations');
const { makeWorld, runCommand, forgectl } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const REAL = path.join(__dirname, '..');
const DOCS = 'docs/' + mutations.FEATURE;
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge trace test ')));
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

function xml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

/** Write a JUnit file into the repo. cases: [[name, 'passed' | 'failed' | 'skipped']]. */
function junit(w, name, cases) {
  const rows = cases.map(([title, outcome]) => {
    const head = `<testcase name="${xml(title)}" classname="ExportTests" time="0.01"`;
    if (outcome === 'failed') return `${head}><failure message="boom">boom</failure></testcase>`;
    if (outcome === 'skipped') return `${head}><skipped/></testcase>`;
    return head + '/>';
  });
  const failures = cases.filter((item) => item[1] === 'failed').length;
  const skipped = cases.filter((item) => item[1] === 'skipped').length;
  const text = `<?xml version="1.0" encoding="utf-8"?>\n<testsuites>\n<testsuite name="ExportTests" tests="${cases.length}" failures="${failures}" skipped="${skipped}">\n${rows.join('\n')}\n</testsuite>\n</testsuites>\n`;
  w.repo.write(name, text);
  return name;
}

function allIds(w) {
  return trace.testIds(specdoc.loadDocs(ctxFor(w.repo)));
}

/** A plugin folder with a fixture of the evidence library of area 05 (or none). */
function pluginWith(name, evidence) {
  const plugin = path.join(root, name);
  fs.mkdirSync(path.join(plugin, 'scripts', 'lib'), { recursive: true });
  fs.mkdirSync(path.join(plugin, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), '{"name":"forge","version":"1.0.0"}\n');
  fs.cpSync(path.join(REAL, 'rules'), path.join(plugin, 'rules'), { recursive: true });
  if (evidence) fs.writeFileSync(path.join(plugin, 'scripts', 'lib', 'evidence.js'), evidence);
  return plugin;
}

function runWith(w, plugin, argv) {
  const chunks = [];
  const ctx = ctxFor(w.repo, { command: 'trace', origin: 'cli', pluginRoot: plugin, stream: { write(text) { chunks.push(String(text)); return true; } } });
  let code;
  let err = '';
  try {
    code = trace.run(ctx, argv);
  } catch (cause) {
    if (!Number.isInteger(cause.exit)) throw cause;
    code = cause.exit;
    err = cause.message;
  }
  ctx.out.finish();
  return { code, err, ctx, lines: chunks.join('').split('\n').slice(0, -1) };
}

test('the module has the command shape', () => {
  assert.strictEqual(trace.name, 'trace');
  assert.strictEqual(typeof trace.summary, 'string');
  assert.match(trace.usage, /^forgectl trace \[--gate spec\|design\|plan\] \| forgectl trace --tests /);
  for (const name of ['run', 'check', 'parseArgs', 'testIds']) assert.strictEqual(typeof trace[name], 'function', name);
});

test('parseArgs: the four modes', () => {
  const empty = { tests: false, all: false, gate: null, results: null, ids: null, impact: null };
  assert.deepStrictEqual(trace.parseArgs([]), empty);
  assert.deepStrictEqual(trace.parseArgs(['--gate', 'plan']), Object.assign({}, empty, { gate: 'plan' }));
  assert.deepStrictEqual(trace.parseArgs(['--impact', 'R-002', 'BR-014']), Object.assign({}, empty, { impact: ['R-002', 'BR-014'] }));
  assert.deepStrictEqual(trace.parseArgs(['--ids', 'R,AC-001.2', 'BR']), Object.assign({}, empty, { ids: ['R', 'AC-001.2', 'BR'] }));
  assert.deepStrictEqual(trace.parseArgs(['--tests', '--results', 'a.xml', 'b dir/c.trx', '--ids', 'AC-001.1,BR-014.2']),
    Object.assign({}, empty, { tests: true, results: ['a.xml', 'b dir/c.trx'], ids: ['AC-001.1', 'BR-014.2'] }));
  assert.deepStrictEqual(trace.parseArgs(['--tests', '--all']), Object.assign({}, empty, { tests: true, all: true }));
});

test('parseArgs: every bad call is a usage refusal with exit 2', () => {
  const cases = [
    [['--fast'], /unknown option "--fast"/],
    [['R-001'], /unknown option "R-001"/],
    [['--gate'], /--gate needs a value/],
    [['--gate', 'finish'], /--gate is one of spec, design, plan/],
    [['--impact'], /--impact needs a value/],
    [['--impact', 'R-2'], /"R-2" is not an ID/],
    [['--impact', 'R-002', '--gate', 'spec'], /--impact stands alone/],
    [['--ids', 'r-001'], /"r-001" is not an ID or a prefix/],
    [['--all'], /--all and --results need --tests/],
    [['--results', 'a.xml'], /--all and --results need --tests/],
    [['--tests'], /--tests needs --ids <list> or --all/],
    [['--tests', '--results', 'a.xml'], /--tests needs --ids <list> or --all/],
    [['--tests', '--all', '--ids', 'AC-001.1'], /--tests needs --ids <list> or --all/],
    [['--tests', '--ids', 'AC'], /"AC" is not an ID/],
    [['--tests', '--all', '--gate', 'spec'], /--gate does not fit --tests/],
    [['--impact', '$(rm -rf x)'], /is not an ID/],
  ];
  for (const [argv, text] of cases) {
    assert.throws(() => trace.parseArgs(argv), (err) => err.exit === 2 && /^forgectl trace: .*usage: forgectl trace /.test(err.message) && text.test(err.message), argv.join(' '));
  }
});

test('trace on the sample: exit 0 and the count line', () => {
  const w = world();
  const run = runCommand(w, 'trace', []);
  assert.deepStrictEqual([run.code, run.lines], [0, ['trace: OK  (defined 53 IDs, 52 references)']]);
  assert.strictEqual(store.events(run.ctx, { type: 'trace.run' }).length, 0, 'the document joins write no event');
});

test('trace on a mutation: exit 1 and the T code with the ID', () => {
  const w = world();
  w.edit('spec', 'source: D-006', 'source: D-099');
  const run = runCommand(w, 'trace', []);
  assert.strictEqual(run.code, 1);
  assert.match(run.lines[0], /^trace: FAIL {2}\d+ problems? {2}\(defined 53 IDs, \d+ references\)$/);
  assert.ok(run.lines.some((line) => /^T01 D-099 /.test(line)), run.lines.join('\n'));
  assert.ok(run.lines.includes('T10 R-005: source "D-099" is not a decision, a confirmed rule, the ticket FIN-1234 or "idea"'));

  const noSource = world();
  noSource.edit('spec', 'source: D-006', 'source: BR-999');
  assert.ok(runCommand(noSource, 'trace', []).lines.some((line) => /^T10 R-005: source "BR-999" is not a decision/.test(line)));
});

test('trace --gate: a row of trace-rules.json is red from its gate on, not before', () => {
  const w = world();
  const acs = allIds(w).filter((id) => id.startsWith('AC-'));
  w.repo.write(`${DOCS}/plan.md`, '# Plan\n\n| Covers | Level |\n|---|---|\n' + acs.slice(1).map((id) => `| ${id} | unit |`).join('\n') + '\n');
  w.repo.write(`${DOCS}/design.md`, '# Design\n\nCovers R-001, R-002, R-003, R-004 and R-005.\n');
  assert.strictEqual(runCommand(w, 'trace', []).code, 0, 'gate spec: the plan rule is not due');
  assert.strictEqual(runCommand(w, 'trace', ['--gate', 'design']).code, 0);
  const plan = runCommand(w, 'trace', ['--gate', 'plan']);
  assert.strictEqual(plan.code, 1);
  assert.ok(plan.lines.includes(`T40 ${acs[0]} is in no row of the coverage map in plan.md`), plan.lines.join('\n'));
  w.repo.write(`${DOCS}/design.md`, '# Design\n\nCovers R-001, R-002, R-003 and R-004.\n');
  assert.ok(runCommand(w, 'trace', ['--gate', 'design']).lines.includes('T41 R-005 is named in no section of design.md'));
});

test('rules/trace-rules.json: every row has the fields of a rule and a code of its own', () => {
  const rows = JSON.parse(fs.readFileSync(path.join(REAL, 'rules', 'trace-rules.json'), 'utf8'));
  assert.ok(Array.isArray(rows) && rows.length >= 1);
  const codes = rows.map((row) => row.code);
  assert.deepStrictEqual(codes.filter((code, i) => codes.indexOf(code) !== i), []);
  for (const row of rows) {
    assert.match(row.code, /^T[4-9]\d$/, 'T40 and above');
    assert.ok(tracelib.GATE_ORDER.includes(row.gate), `${row.code}: gate ${row.gate}`);
    assert.match(row.prefix, /^[A-Z]{1,3}$/);
    assert.match(row.definedIn, /^[a-z-]+\.md$/);
    assert.match(row.mustAppearIn, /^[a-z-]+\.md$/);
    assert.ok(row.message.includes('{id}'), row.code);
    if (row.except !== undefined) assert.strictEqual(row.except, 'manual');
  }
  assert.deepStrictEqual(tracelib.loadRules(REAL).map((row) => row.code), codes);
  assert.ok(codes.includes('T40'));
});

test('trace --ids: the definitions of IDs and prefixes; a full ID that is not defined gives exit 1, a prefix without IDs exit 0', () => {
  const w = world();
  const run = runCommand(w, 'trace', ['--ids', 'R', 'BR-015']);
  assert.strictEqual(run.code, 0);
  assert.strictEqual(run.lines[0], 'trace ids: 6 found');
  assert.strictEqual(run.lines[1], `R-001  ${DOCS}/spec.md:32  ### R-001 Export one month as CSV`);
  assert.ok(run.lines[6].startsWith('BR-015  docs/domain.md:'));
  const missing = runCommand(w, 'trace', ['--ids', 'R-001,R-077']);
  assert.deepStrictEqual([missing.code, missing.lines[0], missing.lines.length], [1, 'trace ids: 1 found, not defined: R-077', 2]);
  const noPrefix = runCommand(w, 'trace', ['--ids', 'R', 'S', 'FL']);
  assert.deepStrictEqual([noPrefix.code, noPrefix.lines[0]], [0, 'trace ids: 5 found, not defined: S, FL']);
  assert.ok(runCommand(w, 'trace', ['--ids', 'AC']).lines.every((line) => line.length <= 220));
});

test('trace --impact: every line that names the ID, the criteria of a requirement too; always exit 0', () => {
  const w = world();
  const run = runCommand(w, 'trace', ['--impact', 'R-002']);
  assert.strictEqual(run.code, 0);
  assert.strictEqual(run.lines[0], 'trace impact: 5 lines in 2 files for R-002');
  assert.ok(run.lines.some((line) => line.startsWith(`R-002  ${DOCS}/spec.md:44  - AC-002.1 [state]: `)));
  assert.ok(run.lines.slice(1).every((line) => line.length <= 200));
  const none = runCommand(w, 'trace', ['--impact', 'R-099', 'BR-014']);
  assert.strictEqual(none.code, 0);
  assert.match(none.lines[0], /^trace impact: \d+ lines in 3 files for R-099, BR-014$/);
  assert.ok(none.lines.some((line) => line.startsWith('BR-014  docs/domain.md:')));
});

test('testIds: every criterion that is not manual and every rule row', () => {
  const w = world();
  const ids = allIds(w);
  assert.strictEqual(ids.filter((id) => id.startsWith('AC-')).length, 12);
  assert.strictEqual(ids.filter((id) => /^BR-\d{3}\.\d+$/.test(id)).length, 18);
  w.edit('spec', '- AC-005.1:', '- AC-005.1 [manual: no test tool]:');
  assert.ok(!allIds(w).includes('AC-005.1'));
});

test('trace --tests --results: green only when every ID has a passed test; the three name forms count', () => {
  const w = world();
  const ids = allIds(w);
  const forms = (id, i) => tracelib.idPatterns(id)[i % 3];
  const file = junit(w, 'TestResults/all.xml', ids.map((id, i) => [`Export_${forms(id, i)}_works`, 'passed']));
  const run = runCommand(w, 'trace', ['--tests', '--results', file, '--all']);
  assert.strictEqual(run.code, 0, run.lines.join('\n'));
  assert.deepStrictEqual(run.lines, [`trace tests: OK  30 IDs: 30 passed, 0 failed, 0 without a passed test  (30 matched tests of 30)`]);
  const event = store.lastEvent(run.ctx, 'trace.run');
  assert.deepStrictEqual([event.data.ok, event.data.upTo, event.data.missing, event.data.source], [true, 'all', [], 'manual']);
  assert.ok(Object.prototype.hasOwnProperty.call(event.data, 'tree'));
});

test('trace --tests --results: a failed test, a skipped test, a missing test and zero matched tests are red', () => {
  const w = world();
  const file = junit(w, 'results one.xml', [['AC-001.1 header row', 'passed'], ['AC_001_2 empty month', 'failed'], ['AC001_3 big month', 'skipped'], ['other test', 'passed']]);
  const run = runCommand(w, 'trace', ['--tests', '--results', file, '--ids', 'AC-001.1,AC-001.2,AC-001.3,AC-002.1']);
  assert.strictEqual(run.code, 1);
  assert.deepStrictEqual(run.lines, [
    'trace tests: FAIL  4 IDs: 1 passed, 1 failed, 2 without a passed test  (3 matched tests of 4)',
    'AC-001.2: a test with this ID failed',
    'AC-001.3: no passed test holds this ID (name forms: AC-001.3, AC_001_3, AC001_3)',
    'AC-002.1: no passed test holds this ID (name forms: AC-002.1, AC_002_1, AC002_1)',
  ]);
  assert.deepStrictEqual(store.lastEvent(run.ctx, 'trace.run').data.missing, ['AC-001.2', 'AC-001.3', 'AC-002.1']);
  assert.strictEqual(store.lastEvent(run.ctx, 'trace.run').data.ok, false);

  const zero = runCommand(w, 'trace', ['--tests', '--results', junit(w, 'none.xml', [['other test', 'passed']]), '--ids', 'AC-001.1']);
  assert.strictEqual(zero.code, 1);
  assert.strictEqual(zero.lines[zero.lines.length - 1], 'No test name holds one of the IDs. Zero matched tests is never green.');
  const empty = world({ tier: 'S', ticket: null });
  empty.edit('spec', '- AC-001.1 [calc]:', '- AC-001.1 [manual: checked by hand]:');
  empty.edit('spec', '- AC-001.2 [fail]:', '- AC-001.2 [manual: checked by hand]:');
  for (const n of [1, 2, 3]) empty.repo.write(`${DOCS}/spec.md`, empty.repo.read(`${DOCS}/spec.md`).replace(new RegExp(`^\\| BR-015\\.${n} .*\\n`, 'm'), ''));
  const nothing = runCommand(empty, 'trace', ['--tests', '--results', junit(empty, 'ok.xml', [['other test', 'passed']]), '--all']);
  assert.deepStrictEqual([nothing.code, nothing.lines[0]], [1, 'trace tests: FAIL  0 IDs: 0 passed, 0 failed, 0 without a passed test  (0 matched tests of 1)'], 'nothing to check is not green');
  const near = runCommand(w, 'trace', ['--tests', '--results', junit(w, 'near.xml', [['AC-001.12 other criterion', 'passed']]), '--ids', 'AC-001.1']);
  assert.strictEqual(near.code, 1, 'AC-001.12 is not AC-001.1');
});

test('trace --tests --results: two result files are merged; a file that is no result file gives exit 1', () => {
  const w = world();
  const a = junit(w, 'a.xml', [['AC-001.1 header row', 'passed']]);
  const b = junit(w, 'b.xml', [['AC-001.2 empty month', 'passed']]);
  const both = runCommand(w, 'trace', ['--tests', '--results', a, b, '--ids', 'AC-001.1,AC-001.2']);
  assert.strictEqual(both.code, 0, both.lines.join('\n'));
  w.repo.write('broken.xml', 'this is no xml <');
  for (const name of ['broken.xml', 'missing.xml']) {
    const bad = runCommand(w, 'trace', ['--tests', '--results', name, '--ids', 'AC-001.1']);
    assert.deepStrictEqual([bad.code, bad.err, bad.lines], [1, `Cannot read ${name} as TRX or JUnit XML.`, []], name);
  }
});

test('trace --tests without --results: usage refusal while the evidence library of area 05 is not built', () => {
  const w = world();
  const run = runWith(w, pluginWith('no evidence', null), ['--tests', '--all']);
  assert.strictEqual(run.code, 2);
  assert.match(run.err, /^forgectl trace: --tests needs --results <file>\.\.\. in this plugin version\. usage: /);
  assert.strictEqual(store.lastEvent(run.ctx, 'trace.run'), null);
});

test('trace --tests without --results: the rows of evidence.acStatus decide, printed by evidence.formatTrace', () => {
  const w = world();
  const fixture = `'use strict';
module.exports = {
  acStatus(ctx, options) {
    if (options.upTo !== 'all') throw new Error('upTo');
    return [{ ac: 'AC-001.1', state: 'green' }, { ac: 'AC-001.2', state: 'red' }, { ac: 'AC-001.3', state: 'no-test' }, { ac: 'AC-005.1', state: 'manual' }];
  },
  formatTrace(rows) {
    return rows.filter((row) => row.state !== 'green').map((row) => row.ac + ' ' + row.state).concat('rows: ' + rows.length);
  },
};
`;
  const plugin = pluginWith('with evidence', fixture);
  const all = runWith(w, plugin, ['--tests', '--all']);
  assert.strictEqual(all.code, 1);
  assert.deepStrictEqual(all.lines, ['AC-001.2 red', 'AC-001.3 no-test', 'AC-005.1 manual', 'rows: 4']);
  assert.deepStrictEqual(store.lastEvent(all.ctx, 'trace.run').data.missing, ['AC-001.2', 'AC-001.3']);
  const one = runWith(w, plugin, ['--tests', '--ids', 'AC-001.1,AC-005.1']);
  assert.deepStrictEqual([one.code, one.lines], [0, ['AC-005.1 manual', 'rows: 2']]);
  assert.strictEqual(store.lastEvent(one.ctx, 'trace.run').data.ok, true);
  const absent = runWith(w, plugin, ['--tests', '--ids', 'AC-001.1,AC-009.9']);
  assert.strictEqual(absent.code, 1);
  assert.ok(absent.lines.includes('AC-009.9: not in the coverage map of the plan'));
});

test('trace --tests without --results: no approved plan is a refusal with exit 1, and the real evidence library loads', () => {
  const w = world();
  const fixture = "'use strict';\nmodule.exports = { acStatus() { throw Object.assign(new Error('no approved plan: x'), { code: 'ENOPLAN' }); }, formatTrace: () => [] };\n";
  const run = runWith(w, pluginWith('no plan', fixture), ['--tests', '--all']);
  assert.strictEqual(run.code, 1);
  assert.match(run.err, /^forgectl trace: --tests without --results needs an approved plan\./);
  assert.strictEqual(store.lastEvent(run.ctx, 'trace.run'), null);
  const real = require('../scripts/lib/evidence');
  assert.strictEqual(typeof real.acStatus, 'function');
  assert.strictEqual(typeof real.formatTrace, 'function');
  const live = runWith(w, REAL, ['--tests', '--all']);
  assert.strictEqual(live.code, 1);
  assert.match(live.err, /needs an approved plan/);
});

test('a missing spec.md: exit 1 and the template to start from', () => {
  const w = world({ tier: 'S', ticket: null });
  fs.rmSync(path.join(w.repo.top, ...`${DOCS}/spec.md`.split('/')));
  const run = runCommand(w, 'trace', []);
  assert.deepStrictEqual([run.code, run.err], [1, `${DOCS}/spec.md does not exist. Create it from templates/spec-s.md (forgectl guide spec).`]);
});

test('the real CLI: exit 0 on the sample, at most 40 lines on a long list, exit 2 and 3', () => {
  const w = world();
  const ok = forgectl(w, ['trace']);
  assert.deepStrictEqual([ok.code, ok.lines[ok.lines.length - 1]], [0, 'trace: OK  (defined 53 IDs, 52 references)']);
  const refs = Array.from({ length: 70 }, (_, i) => `- see R-${String(200 + i)}`).join('\n');
  w.edit('spec', '## Rule changes', refs + '\n\n## Rule changes');
  const long = forgectl(w, ['trace']);
  assert.strictEqual(long.code, 1, long.err);
  assert.ok(long.lines.length <= 40, `${long.lines.length} lines`);
  assert.match(long.lines[0], /^trace: FAIL {2}\d+ problems /);
  assert.match(long.lines[long.lines.length - 1], /logs/);
  const usage = forgectl(w, ['trace', '--tests']);
  assert.deepStrictEqual([usage.code, usage.out], [2, '']);
  assert.match(usage.err, /^forgectl trace: --tests needs --ids <list> or --all\. usage: /);
  w.repo.git(['switch', '-q', '-c', 'plain']);
  assert.strictEqual(forgectl(w, ['trace']).code, 3);
});
