'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loop = require('./fixtures/05b-task-loop/loop');
const { feature } = require('./fixtures/09b/g2-helper');
const taskloop = require('../scripts/lib/taskloop');
const diffcheck = require('../scripts/lib/diffcheck');
const evidence = require('../scripts/lib/evidence');
const hash = require('../scripts/lib/hash');
const store = require('../scripts/lib/store');
const { codeTreeId, codeInDocs } = require('../scripts/lib/treeid');

const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const CASES_2 = 'AC-001.1 stores the value | src/value.txt | new\nAC_001_2 refuses an empty text | src/refuse.txt | yes\n';

function make(options) {
  const toy = loop.makeLoop(options);
  toys.push(toy);
  return toy;
}

async function message(fn) {
  const err = await loop.refusalOf(fn);
  assert.ok(err, 'the call must be refused');
  assert.ok(['EREFUSED', 'ENOTASK', 'ENOPLAN'].includes(err.code), `${err.code}: ${err.stack}`);
  return err.message;
}

/** T-001 done, T-002 started. With held: tests/held.cases is a held test of T-002 (copied at start). */
async function startedSecond(options) {
  const opts = options || {};
  const toy = make(opts.make);
  taskloop.start(toy.ctx, 'T-001');
  toy.write('src/contracts/store.txt', 'contract\n');
  await taskloop.green(toy.ctx, 'T-001');
  toy.commit('T-001 contracts');
  loop.heldFixture(toy.ctx, 1);
  if (opts.held) holdFiles(toy, 'T-002', opts.held);
  taskloop.start(toy.ctx, 'T-002');
  return toy;
}

/** Write the held index of M1 by hand: files { path: text } of a task. */
function holdFiles(toy, task, files, was) {
  const dir = toy.ctx.feature.paths.held;
  const indexFile = path.join(dir, 'index.json');
  const old = fs.existsSync(indexFile) ? JSON.parse(fs.readFileSync(indexFile, 'utf8')).files : [];
  const list = [];
  for (const [rel, text] of Object.entries(files)) {
    const copy = path.join(dir, 'M1', ...rel.split('/'));
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, text);
    const item = { milestone: 1, path: rel, hash: hash.fileDocHash(copy), task, acs: [] };
    if (was && was[rel]) item.was = was[rel];
    list.push(item);
  }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(indexFile, JSON.stringify({ files: old.filter((item) => !files[item.path]).concat(list) }));
}

async function doneSecond(options) {
  const toy = await startedSecond(options);
  toy.write('tests/value.cases', CASES_2);
  await taskloop.red(toy.ctx, 'T-002');
  toy.write('src/value.txt', 'new\n');
  toy.write('src/refuse.txt', 'yes\n');
  await taskloop.green(toy.ctx, 'T-002');
  toy.commit('T-002 store the value');
  taskloop.settleCommit(toy.ctx);
  return toy;
}

// #region Frozen tests

test('BK-022: the red test stays frozen after the first green; a second green with a gutted test is refused', async () => {
  const toy = await startedSecond();
  toy.write('tests/value.cases', CASES_2);
  await taskloop.red(toy.ctx, 'T-002');
  toy.write('src/value.txt', 'new\n');
  toy.write('src/refuse.txt', 'yes\n');
  await taskloop.green(toy.ctx, 'T-002');
  assert.ok(taskloop.state(toy.ctx).frozen['tests/value.cases'], 'frozen until the commit');
  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/base.txt | ok\nAC_001_2 refuses an empty text | src/base.txt | ok\n');
  fs.rmSync(path.join(toy.top, 'src', 'value.txt'));
  assert.match(await message(() => taskloop.green(toy.ctx, 'T-002')), /^frozen test changed: tests\/value\.cases\./);
  toy.write('tests/value.cases', CASES_2);
  toy.write('src/value.txt', 'new\n');
  await taskloop.green(toy.ctx, 'T-002');
  toy.commit('T-002 store the value');
  taskloop.settleCommit(toy.ctx);
  assert.strictEqual(taskloop.state(toy.ctx).frozen['tests/value.cases'], undefined, 'released at the commit');
});

test('BK-023: a red test file outside the test globs of the card is frozen too', async () => {
  const toy = await startedSecond();
  toy.write('tests/value.cases', CASES_2);
  toy.write('src/value.test.js', "test('AC-001.1 stores the value', () => {});\n");
  const red = await taskloop.red(toy.ctx, 'T-002');
  assert.ok(red.lines.includes('frozen: 2 test files (0 held, 2 new)'), red.lines.join('\n'));
  assert.strictEqual(taskloop.state(toy.ctx).frozen['src/value.test.js'].task, 'T-002');
  toy.write('src/value.test.js', '');
  toy.write('src/value.txt', 'new\n');
  toy.write('src/refuse.txt', 'yes\n');
  assert.match(await message(() => taskloop.green(toy.ctx, 'T-002')), /^frozen test changed: src\/value\.test\.js\./);
});

test('BK-027: red of a later task refuses a changed held test of a done task and never takes it over', async () => {
  const held = 'AC-001.1 stores the value | src/value.txt | new\n';
  const toy = await doneSecond({ held: { 'tests/held.cases': held } });
  assert.strictEqual(taskloop.state(toy.ctx).frozen['tests/held.cases'].task, 'T-002');
  taskloop.start(toy.ctx, 'T-003');
  toy.write('tests/held.cases', 'AC-001.1 stores the value | src/base.txt | ok\n');
  toy.write('tests/read.cases', 'AC-001.3 reads the value | src/read/out.txt | new\n');
  assert.match(await message(() => taskloop.red(toy.ctx, 'T-003')), /^frozen test changed: tests\/held\.cases\. Restore it, or run: forgectl task reopen-test/);
  toy.write('tests/held.cases', held);
  const red = await taskloop.red(toy.ctx, 'T-003');
  assert.ok(red.lines.includes('frozen: 1 test files (0 held, 1 new)'), red.lines.join('\n'));
  assert.strictEqual(taskloop.state(toy.ctx).frozen['tests/held.cases'].task, 'T-002', 'the owner stays');
});

test('BK-028: a held copy that rewrites a frozen test of a done task is refused; one that only adds tests is taken', async () => {
  const held = 'AC-001.1 stores the value | src/value.txt | new\n';
  const toy = await doneSecond({ held: { 'tests/held.cases': held } });
  const was = { 'tests/held.cases': hash.fileDocHash(path.join(toy.top, 'tests', 'held.cases')) };
  holdFiles(toy, 'T-003', { 'tests/held.cases': 'AC-001.1 stores the value | src/base.txt | ok\nAC-001.3 reads the value | src/read/out.txt | new\n' }, was);
  assert.match(await message(() => taskloop.start(toy.ctx, 'T-003')), /^tests\/held\.cases is a frozen test of T-002: the new version changes or removes its lines\. Only new tests may be added\./);
  holdFiles(toy, 'T-003', { 'tests/held.cases': held + 'AC-001.3 reads the value | src/read/out.txt | new\n' }, was);
  const started = taskloop.start(toy.ctx, 'T-003');
  assert.ok(started.lines.includes('held tests copied and frozen: tests/held.cases'), started.lines.join('\n'));
});

test('BK-086: a local helper that a held test loads is frozen with it', async () => {
  const toy = await startedSecond({
    make: { files: { 'tests/helpers/same.js': 'exports.same = (a, b) => a === b;\n', 'src/vat.js': 'exports.vat = () => 1;\n' } },
    held: { 'tests/vat.test.js': "const { same } = require('./helpers/same');\nconst { vat } = require('../src/vat');\ntest('AC-001.1 vat', () => same(vat(), 1));\n" },
  });
  const st = taskloop.state(toy.ctx);
  assert.strictEqual(st.frozen['tests/helpers/same.js'].kind, 'held');
  assert.strictEqual(st.frozen['src/vat.js'], undefined, 'code under test is never frozen');
  const view = store.gateView(path.join(toy.top, 'tests', 'helpers', 'same.js'));
  assert.ok(Object.keys(view.frozen).includes('tests/helpers/same.js'), 'the write gate sees the helper as frozen');
  toy.write('tests/helpers/same.js', 'exports.same = () => true;\n');
  toy.write('tests/value.cases', CASES_2);
  assert.match(await message(() => taskloop.red(toy.ctx, 'T-002')), /^frozen test changed: tests\/helpers\/same\.js\./);
});

// #endregion

// #region Unchanged and restart

test('BK-025: red --unchanged on a first-round task is refused, even with an answered decision', async () => {
  const toy = await startedSecond();
  toy.write('tests/value.cases', CASES_2);
  toy.write('src/value.txt', 'new\n');
  toy.write('src/refuse.txt', 'yes\n');
  assert.strictEqual(
    await message(() => taskloop.red(toy.ctx, 'T-002', { unchanged: ['AC-001.1', 'AC-001.2'], decision: 'D-001' })),
    '--unchanged is only for IDs that a change named (forgectl change impact) or that code from before this task already does. This task changed code before its red run, and no earlier green run passed: AC-001.1, AC-001.2. Take the code out and run it again, or write a failing test for them.',
  );
  assert.strictEqual(store.lastEvent(toy.ctx, 'task.red'), null);
});

test('BK-046: tier S, a card with no covered IDs that a change reopened closes with red and no new failing test', async () => {
  const spec = `${loop.SPEC}\n## Plan\n\n### Coverage\n\n| covers | level | note |\n|---|---|---|\n| AC-001.1 | unit | |\n\n### Verify commands\n\n\`\`\`forge-verify\ntask: ./dev check\nmilestone: ./dev check\nfinal: ./dev check\nresults: out/**/*.xml junit\n\`\`\`\n\n### Tasks\n\n- [ ] T-001 Store the value (files: src/**, tests/**)\n`;
  const toy = make({ plan: false, tier: 'S', docs: false });
  const { ctx } = toy;
  const rel = 'docs/toy/spec.md';
  toy.write(rel, spec);
  const copy = path.join(ctx.feature.paths.approved, 'spec', ...rel.split('/'));
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, spec);
  require('./helpers/store').approveFixture(ctx, 'spec', [rel]);
  ctx.reload();
  taskloop.start(ctx, 'T-001');
  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/value.txt | new\n');
  toy.write('src/value.txt', 'new\n');
  assert.strictEqual(await message(() => taskloop.red(ctx, 'T-001')), 'no test failed: a test must fail before the code exists. Code of T-001 is there already: src/value.txt. Way out: take it out, run forgectl task red T-001, then write it again.', 'not on a first round');
  fs.rmSync(path.join(toy.top, 'src', 'value.txt'));
  await taskloop.red(ctx, 'T-001');
  toy.write('src/value.txt', 'new\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 store the value');
  taskloop.settleCommit(ctx);
  evidence.markStale(ctx, { tasks: ['T-001'], milestones: [], reason: 'change C-001' });
  taskloop.start(ctx, 'T-001');
  toy.write('tests/value.cases', 'AC-001.1 stores the value | src/value.txt | new\n\n');
  const red = await taskloop.red(ctx, 'T-001');
  assert.ok(red.lines.some((line) => line.startsWith('restart: the card covers no IDs and an earlier round of T-001 was committed')), red.lines.join('\n'));
  assert.strictEqual(store.lastEvent(ctx, 'task.red').data.restart, true);
  assert.match((await taskloop.green(ctx, 'T-001')).lines[0], /^T-001 green/);
});

// #endregion

// #region Scope

test('BK-008: the milestone range starts at the plan approval, and code outside every card is red', async () => {
  const toy = make();
  const { ctx } = toy;
  const approval = store.lastEvent(ctx, 'gate.approved', (event) => event.data.gate === 'plan');
  toy.write('evil/x.cs', 'class X {}\n');
  toy.commit('T-001 contracts helper');
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/a.txt', 'a\n');
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  taskloop.settleCommit(ctx);
  assert.strictEqual(taskloop.milestoneBase(ctx, 'M1'), approval.head);
  assert.notStrictEqual(taskloop.milestoneBase(ctx, 'M1'), taskloop.state(ctx).tasks['T-001'].head);
  assert.strictEqual(taskloop.range(ctx, 'milestone', 1).from, approval.head);
  const result = diffcheck.run(toy.fresh(), { scope: 'final', record: false });
  assert.ok(result.red.some((item) => item.kind === 'out-of-scope' && item.file === 'evil/x.cs' && item.task === '(no card)'), JSON.stringify(result.red));
  assert.strictEqual(result.ok, false);
});

test('BK-009: moving an out-of-card file into the card folder is out of scope', async () => {
  const lines = Array.from({ length: 40 }, (_, i) => `    int rate${i} = ${i};`);
  const tax = (extra) => ['class Tax', '{', ...extra, ...lines, '}', ''].join('\n');
  const toy = make({ files: { 'src/billing/Tax.cs': tax([]) } });
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  fs.mkdirSync(path.join(toy.top, 'src', 'contracts'), { recursive: true });
  toy.repo.git(['mv', 'src/billing/Tax.cs', 'src/contracts/Tax.cs']);
  toy.write('src/contracts/Tax.cs', tax(['    bool skipValidation = true;']));
  assert.match(await message(() => taskloop.green(ctx, 'T-001')), /^files outside the card: src\/billing\/Tax\.cs\./);
  const result = diffcheck.run(toy.fresh(), { scope: 'task', task: 'T-001', record: false });
  assert.ok(result.red.some((item) => item.kind === 'out-of-scope' && item.file === 'src/billing/Tax.cs'), JSON.stringify(result.red));
});

test('BK-057: a source file under the docs folder is code; .claude/worktrees committed is red', async () => {
  assert.strictEqual(codeInDocs('src/Evil.cs'), true);
  assert.strictEqual(codeInDocs('spec.md'), false);
  assert.strictEqual(codeInDocs('ui/mock/orders.js'), false, 'the UI kit stays a document');
  assert.strictEqual(codeInDocs('ui/kit/runtime/shell.js'), false);
  const toy = make();
  const { ctx } = toy;
  taskloop.start(ctx, 'T-001');
  toy.write('src/contracts/a.txt', 'a\n');
  toy.write('docs/toy/src/Evil.cs', 'class Evil {}\n');
  assert.match(await message(() => taskloop.green(ctx, 'T-001')), /^files outside the card: docs\/toy\/src\/Evil\.cs\./);
  fs.rmSync(path.join(toy.top, 'docs', 'toy', 'src'), { recursive: true });
  await taskloop.green(ctx, 'T-001');
  toy.commit('T-001 contracts');
  taskloop.settleCommit(ctx);
  const before = codeTreeId(toy.top, { exclude: ['docs/toy'] });
  toy.write('docs/toy/notes.md', 'notes\n');
  assert.strictEqual(codeTreeId(toy.top, { exclude: ['docs/toy'] }), before, 'a document does not change the code tree');
  toy.write('docs/toy/src/Evil.cs', 'class Evil {}\n');
  assert.notStrictEqual(codeTreeId(toy.top, { exclude: ['docs/toy'] }), before, 'code under the docs folder changes the code tree');
  fs.rmSync(path.join(toy.top, 'docs', 'toy', 'src'), { recursive: true });
  fs.rmSync(path.join(toy.top, 'docs', 'toy', 'notes.md'));
  toy.write('.claude/worktrees/x/Evil2.cs', 'class Evil2 {}\n');
  toy.repo.git(['add', '-f', '.claude/worktrees/x/Evil2.cs']);
  toy.repo.git(['commit', '-q', '-m', 'T-001 more']);
  const result = diffcheck.run(toy.fresh(), { scope: 'final', record: false });
  assert.ok(result.red.some((item) => item.kind === 'out-of-scope' && item.file === '.claude/worktrees/x/Evil2.cs'), JSON.stringify(result.red));
});

// #endregion

// #region Weakened checks

const BASE = {
  'src/calc.js': 'function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n',
  'tests/calc.test.js': "const { add } = require('../src/calc');\ntest('adds', () => {\n  expect(add(1, 2)).toBe(3);\n});\n",
  'tests/test_calc.py': 'from src.calc import add\n\n\ndef test_add():\n    assert add(1, 2) == 3\n',
  'jest.config.js': 'module.exports = {\n  coverageThreshold: { global: { lines: 90 } },\n};\n',
  'package.json': '{\n  "name": "toy",\n  "scripts": {\n    "test": "jest --coverage"\n  }\n}\n',
  'pytest.ini': '[pytest]\naddopts = --strict-markers\n',
  'polls/tests.py': 'class T:\n    def test_add(self):\n        assert 1 + 2 == 3\n',
  'spec/calc_spec.rb': "describe 'add' do\n  it 'adds' do\n    expect(1 + 2).to eq(3)\n  end\nend\n",
  'Calc.UnitTests/CalcFacts.cs': '[Fact]\npublic void Adds() { Assert.Equal(3, 1 + 2); }\n',
  'src/Calc/Calc.csproj': '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TreatWarningsAsErrors>true</TreatWarningsAsErrors>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n',
  'src/Calc/Calc.cs': 'public static class Calc\n{\n    public static int Add(int a, int b) => a + b;\n}\n',
  'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n\n#[test]\nfn adds() { assert_eq!(add(1, 2), 3); }\n',
  'playwright.config.ts': 'export default { retries: 0, timeout: 5000 };\n',
  'src/calc.py': 'def add(a, b):\n    return a + b\n',
};

function weakenedOf(change) {
  const made = feature({ files: BASE });
  try {
    for (const [file, text] of Object.entries(change)) {
      if (text === null) made.repo.git(['rm', '-q', file]);
      else made.repo.write(file, text);
    }
    made.repo.commit('feat: change');
    return diffcheck.run(made.fresh(), { scope: 'milestone', record: false }).weakened.map((item) => `${item.kind} ${item.rule || '-'} ${item.file}`).sort();
  } finally {
    made.repo.cleanup();
  }
}

test('BK-014: a test file weakened by added lines only is test-edited; a new test appended is not', () => {
  assert.deepStrictEqual(weakenedOf({
    'tests/calc.test.js': "jest.mock('../src/calc', () => ({ add: () => 3 }));\njest.retryTimes(5);\nconst { add } = require('../src/calc');\ntest('adds', () => {\n  return;\n  expect(add(1, 2)).toBe(3);\n});\njest.setTimeout(600000);\n",
  }), ['test-edited - tests/calc.test.js']);
  assert.deepStrictEqual(weakenedOf({
    'tests/calc.test.js': BASE['tests/calc.test.js'] + "test('adds again', () => {\n  expect(add(2, 2)).toBe(4);\n});\n",
  }), []);
});

test('BK-012: renaming a test file to a name the runner does not collect is listed', () => {
  const made = feature({ files: BASE });
  try {
    made.repo.git(['mv', 'tests/calc.test.js', 'tests/calc.test.js.off']);
    made.repo.git(['mv', 'tests/test_calc.py', 'tests/disabled_calc.py']);
    made.repo.commit('feat: rename');
    const weakened = diffcheck.run(made.fresh(), { scope: 'milestone', record: false }).weakened;
    assert.deepStrictEqual(weakened.map((item) => `${item.kind} ${item.file} ${item.note}`).sort(), [
      'test-edited tests/calc.test.js renamed to tests/calc.test.js.off',
      'test-edited tests/test_calc.py renamed to tests/disabled_calc.py',
    ]);
  } finally {
    made.repo.cleanup();
  }
  assert.deepStrictEqual(weakenedOf({ 'Calc.UnitTests/CalcFacts.cs': '#if false\n[Fact]\npublic void Adds() { Assert.Equal(3, 1 + 2); }\n#endif\n' }), ['test-skipped cs-if-false Calc.UnitTests/CalcFacts.cs']);
});

test('BK-013: deleted tests that the old globs missed, and Rust inline tests', () => {
  assert.deepStrictEqual(weakenedOf({ 'polls/tests.py': null, 'spec/calc_spec.rb': null, 'Calc.UnitTests/CalcFacts.cs': null }), [
    'test-deleted - Calc.UnitTests/CalcFacts.cs', 'test-deleted - polls/tests.py', 'test-deleted - spec/calc_spec.rb',
  ]);
  assert.deepStrictEqual(weakenedOf({ 'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n' }), ['test-removed - src/lib.rs']);
  assert.deepStrictEqual(weakenedOf({ 'src/lib.rs': 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n\n#[test]\n#[ignore]\nfn adds() { assert_eq!(add(1, 2), 3); }\n' }), ['test-skipped rust-ignore src/lib.rs']);
});

test('BK-064: Python module skips, skipif, collect_ignore, pytest.ini and node:test expectFailure are listed', () => {
  assert.deepStrictEqual(weakenedOf({
    'tests/test_calc.py': 'import pytest\nfrom src.calc import add\n\npytestmark = pytest.mark.skip(reason="later")\n\n\n' + '@pytest.mark.skipif(True, reason="flaky")\ndef test_add():\n    assert add(1, 2) == 3\n',
    'pytest.ini': '[pytest]\naddopts = --strict-markers -k "not add" --ignore=polls\n',
    'conftest.py': 'collect_ignore_glob = ["tests/*"]\n',
    'tests/legacy.test.js': "test('old', { expectFailure: true }, () => { throw new Error('x'); });\n",
    'src/options.js': "module.exports = { todo: 'later', skip: true };\n",
  }), [
    'protected-changed - pytest.ini',
    'test-edited - tests/test_calc.py',
    'test-skipped node-test-option tests/legacy.test.js',
    'test-skipped pytest-skip conftest.py',
    'test-skipped pytest-skip tests/test_calc.py',
    'test-skipped pytest-skip tests/test_calc.py',
  ]);
});

test('BK-065: tool configs that lower the bar are listed', () => {
  assert.deepStrictEqual(weakenedOf({
    'jest.config.js': "module.exports = {\n  coverageThreshold: { global: { lines: 0 } },\n};\n",
    'playwright.config.ts': 'export default { retries: 5, timeout: 600000 };\n',
    'package.json': '{\n  "name": "toy",\n  "scripts": {\n    "test": "jest --coverage || true"\n  }\n}\n',
    'src/Calc/Calc.csproj': '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <Nullable>disable</Nullable>\n    <RunAnalyzers>false</RunAnalyzers>\n    <CodeAnalysisTreatWarningsAsErrors>false</CodeAnalysisTreatWarningsAsErrors>\n    <WarningsNotAsErrors>CS8602</WarningsNotAsErrors>\n  </PropertyGroup>\n</Project>\n',
  }), [
    'protected-changed - jest.config.js',
    'protected-changed - playwright.config.ts',
    'suppression msbuild-nowarn src/Calc/Calc.csproj',
    'suppression msbuild-nowarn src/Calc/Calc.csproj',
    'suppression msbuild-nowarn src/Calc/Calc.csproj',
    'suppression msbuild-nowarn src/Calc/Calc.csproj',
    'suppression nullable-enable-removed src/Calc/Calc.csproj',
    'suppression test-script-always-ok package.json',
    'suppression warnings-as-errors-removed src/Calc/Calc.csproj',
  ]);
});

test('BK-066: new nested config files that turn rules off are listed', () => {
  assert.deepStrictEqual(weakenedOf({
    'src/.eslintrc.json': '{ "root": true, "rules": { "eqeqeq": "off" } }\n',
    'src/.editorconfig': 'root = true\n[*.cs]\ndotnet_analyzer_diagnostic.severity = none\n',
    'src/Directory.Build.props': '<Project>\n  <PropertyGroup>\n    <RunAnalyzers>false</RunAnalyzers>\n    <AnalysisLevel>none</AnalysisLevel>\n  </PropertyGroup>\n</Project>\n',
    'src/.eslintignore': '*\n',
    'src/new.js': 'module.exports = 1;\n',
  }), [
    'protected-changed - src/.editorconfig',
    'protected-changed - src/.eslintignore',
    'protected-changed - src/.eslintrc.json',
    'protected-changed - src/Directory.Build.props',
    'suppression editorconfig-severity-off src/.editorconfig',
    'suppression msbuild-nowarn src/Directory.Build.props',
    'suppression msbuild-nowarn src/Directory.Build.props',
  ]);
});

test('BK-067: common suppression forms are listed', () => {
  assert.deepStrictEqual(weakenedOf({
    'src/calc.js': "/* eslint no-unused-vars: off, eqeqeq: 0 */\nfunction add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n",
    'src/calc.py': 'import os  # noqa\n# pylint: disable=all\n\n\ndef add(a, b):  # type: ignore\n    if a is None:  # pragma: no cover\n        return 0\n    return a + b\n',
    'src/Calc/Calc.cs': '#nullable disable\n[System.Diagnostics.CodeAnalysis.SuppressMessage("Style", "IDE0060")]\n[UnconditionalSuppressMessage("Trimming", "IL2026")]\npublic static class Calc\n{\n    public static int Add(int a, int b) => a + b;\n}\n',
  }), [
    'suppression coverage-exclude src/calc.py',
    'suppression cs-nullable-disable src/Calc/Calc.cs',
    'suppression cs-suppress-message src/Calc/Calc.cs',
    'suppression cs-suppress-message src/Calc/Calc.cs',
    'suppression eslint-inline-config src/calc.js',
    'suppression py-noqa src/calc.py',
    'suppression py-pylint-disable src/calc.py',
    'suppression py-type-ignore src/calc.py',
  ]);
});

// #endregion
