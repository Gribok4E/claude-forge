'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const { lib } = require('./fixtures/09b/g2-helper');

const canary = lib('canary');
const created = require('../scripts/lib/created');
const store = require('../scripts/lib/store');
const { makeWorld } = require('./fixtures/09b-g3/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((w) => w.cleanup()));

const CANARIES = [
  { step: 'format', file: 'src/ForgeCanaryFormat.js', content: '// FORMAT-VIOLATION\n' },
  { step: 'lint', file: 'src/ForgeCanaryLint.js', content: '// LINT-VIOLATION\n' },
  { step: 'test', file: 'src/ForgeCanaryTest.js', content: '// TEST-VIOLATION\n' },
  { step: 'audit', file: 'src/ForgeCanaryAudit.js', content: '// LINT-VIOLATION\n' },
];
const SKIPS = { skips: [{ id: 'js-skip', re: '\\b(it|test|describe)\\.skip\\(' }] };

function world(options) {
  const recipe = { steps: [], canaries: CANARIES, worktreeLinks: [], worktreePrepare: null };
  const made = makeWorld(Object.assign({ task: 'node check.js', recipe }, options));
  worlds.push(made);
  return made;
}

function setPipeline(w, value) {
  w.repo.write('pipeline.cfg', value + '\n');
  w.repo.commit('pipeline ' + value);
}

function states(result) {
  return Object.fromEntries(result.steps.map((s) => [s.step, s.state]));
}

test('canary: every step goes red on its planted file; a red exit with no name still passes', async () => {
  const w = world({ quality: SKIPS });
  const before = w.repo.git(['status', '--porcelain=v1', '-uall']);
  const result = await canary.run(w.ctx, { depth: 'standard' });
  assert.deepStrictEqual(states(result), { format: 'red-unnamed', lint: 'red', test: 'red', secret: 'red', skip: 'red' });
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.control.state, 'green');
  assert.deepStrictEqual(result.steps.slice(0, 3).map((s) => s.exit), [3, 2, 1]);
  assert.match(result.protectedHash, /^sha256:[0-9a-f]{64}$/);
  assert.strictEqual(w.repo.git(['status', '--porcelain=v1', '-uall']), before, 'no canary file reaches the main tree');
  assert.strictEqual(fs.existsSync(path.join(w.repo.top, 'src', 'ForgeCanaryLint.js')), false);
  assert.strictEqual(created.list(w.ctx).filter((item) => item.kind === 'worktree').length, 0);
  const event = store.lastEvent(w.ctx, 'canary.run').data;
  assert.deepStrictEqual([event.ok, event.protectedHash, event.steps], [true, result.protectedHash, states(result)]);
  assert.ok(typeof event.tree === 'string' && event.tree.length > 0);

  const lines = canary.lines(result);
  assert.strictEqual(lines[0], 'canary: control green. 5 canaries: 5 red as expected: PASS');
  assert.ok(lines.some((line) => /^ {2}lint {4}ForgeCanaryLint\.js +red \(exit 2, named in output\)$/.test(line)));
  assert.ok(lines.some((line) => /^ {2}format .*red \(exit 3, step not identified\)$/.test(line)));
  assert.ok(lines.some((line) => /^ {2}secret .*red \(diffcheck: secret\)$/.test(line)));
});

test('canary: the recipe step name unit-tests is planted at standard depth', async () => {
  const canaries = CANARIES.map((c) => (c.step === 'test' ? Object.assign({}, c, { step: 'unit-tests' }) : c));
  const w = world({ recipe: { steps: [], canaries, worktreeLinks: [], worktreePrepare: [] } });
  const result = await canary.run(w.ctx, { depth: 'standard' });
  assert.deepStrictEqual(states(result), { format: 'red-unnamed', lint: 'red', 'unit-tests': 'red', secret: 'red' });
  assert.strictEqual(result.ok, true);
});

test('canary: the real recipes name only steps that the standard run plants', () => {
  const root = path.join(__dirname, '..', 'recipes');
  for (const stack of ['dotnet-sqlserver', 'ts-node-react']) {
    const steps = JSON.parse(fs.readFileSync(path.join(root, stack, 'quality.json'), 'utf8')).canaries.map((c) => c.step);
    assert.deepStrictEqual(steps, ['format', 'lint', 'unit-tests'], stack);
  }
  assert.deepStrictEqual(canary.STANDARD_STEPS, ['format', 'lint', 'test']);
});

test('canary: nodeTestFolder reads the folder of a "node --test" line; another runner gives null', () => {
  const f = canary.nodeTestFolder;
  assert.strictEqual(f(['node', '--test', 'test/'], ''), 'test');
  assert.strictEqual(f(['node', '--test', '--test-reporter', 'junit', '--test-reporter-destination', 'out/j.xml', 'spec/unit'], ''), 'spec/unit');
  assert.strictEqual(f(['node', '--test', '--test-reporter=junit', 'test/**/*.test.js'], 'pkg'), 'pkg/test');
  assert.strictEqual(f(['node', '--test', 'test/a.test.js'], ''), 'test');
  assert.strictEqual(f(['node', '--test'], ''), 'test');
  assert.strictEqual(f(['npx', 'vitest', 'run'], ''), null);
  assert.strictEqual(f(['node', 'run-tests.js'], ''), null);
  const vitest = { step: 'unit-tests', file: 'src/forge-canary.test.ts', content: "import { test } from 'vitest';\n" };
  const info = { fast: ['node', '--test', 'test/'], cwd: '' };
  assert.deepStrictEqual(canary.canariesFor([CANARIES[0], vitest], info).map((c) => [c.step, c.file]), [['format', 'src/ForgeCanaryFormat.js'], ['unit-tests', 'test/forge-canary.test.js']]);
  assert.deepStrictEqual(canary.canariesFor([CANARIES[0]], info).map((c) => c.step), ['format', 'unit-tests'], 'a recipe without a test canary gets one');
  assert.deepStrictEqual(canary.canariesFor([vitest], { fast: ['npx', 'vitest'], cwd: '' }), [vitest]);
});

test('canary: a "node --test" line with a junit file in an ignored folder: the control run is green and the node:test canary goes red', async () => {
  const vitest = { step: 'unit-tests', file: 'src/forge-canary.test.ts', content: "import { expect, test } from 'vitest';\n\ntest('canary must fail', () => {\n  expect(true).toBe(false);\n});\n" };
  const task = 'node --test --test-reporter=junit --test-reporter-destination=results/junit.xml test/*.test.js';
  const w = world({ task, recipe: { steps: [], canaries: [vitest], worktreeLinks: [], worktreePrepare: [] } });
  w.repo.write('test/sum.test.js', "'use strict';\nconst test = require('node:test');\nconst assert = require('node:assert');\ntest('sum', () => assert.strictEqual(1 + 1, 2));\n");
  w.repo.commit('a node test');
  const result = await canary.run(w.ctx, { depth: 'standard' });
  assert.strictEqual(result.control.state, 'green', 'the results folder is made before the control run');
  const step = result.steps.find((s) => s.step === 'unit-tests');
  assert.deepStrictEqual([step.file, step.state], ['test/forge-canary.test.js', 'red-unnamed'], 'red: the junit reporter writes to a file, so the output does not name it');
  assert.strictEqual(result.ok, true);
  assert.strictEqual(fs.existsSync(path.join(w.repo.top, 'test', 'forge-canary.test.js')), false);
});

test('canary: deep depth plants a canary for every step', async () => {
  const w = world();
  const result = await canary.run(w.ctx, { depth: 'deep' });
  assert.deepStrictEqual(Object.keys(states(result)), ['format', 'lint', 'test', 'audit', 'secret'], 'no skip step while rules/quality.json has no skip patterns');
  assert.strictEqual(result.ok, true);
});

test('canary: a pipeline that ignores a step is caught', async () => {
  const w = world();
  setPipeline(w, 'lint');
  const result = await canary.run(w.ctx, {});
  assert.strictEqual(states(result).lint, 'green');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(store.lastEvent(w.ctx, 'canary.run').data.ok, false);
  const lines = canary.lines(result);
  assert.match(lines[0], /4 canaries: 3 red as expected: RED$/);
  assert.ok(lines.includes('canary: step "lint" did not fail on a planted violation. The step proves nothing. Fix the pipeline.'));
});

function approveProfile(w, rows) {
  const table = ['# Design', '', '## Quality profile', '', '| check | mode | source | command | threshold | report |', '|---|---|---|---|---|---|']
    .concat(rows.map(([check, mode]) => `| ${check} | ${mode} | repo | node check.js | - | - |`)).join('\n') + '\n';
  const copy = path.join(w.ctx.feature.paths.approved, 'design', 'docs', 'feat', 'design.md');
  fs.mkdirSync(path.dirname(copy), { recursive: true });
  fs.writeFileSync(copy, table);
  require('./helpers/store').approveFixture(w.ctx, 'design', { 'docs/feat/design.md': require('../scripts/lib/hash').docHash(table) });
  w.ctx.reload();
}

test('canary: a check that the approved profile does not gate gets no canary and is listed as not verified', async () => {
  const w = world();
  approveProfile(w, [['format', 'none (no tool in this repo)'], ['lint', 'report'], ['unit-tests', 'gate'], ['audit', 'gate']]);
  setPipeline(w, 'format,lint');
  const result = await canary.run(w.ctx, { depth: 'standard' });
  assert.deepStrictEqual(states(result), { test: 'red', secret: 'red' });
  assert.strictEqual(result.ok, true);
  assert.deepStrictEqual(result.skipped, [{ step: 'format', mode: 'none', reason: 'no tool in this repo' }, { step: 'lint', mode: 'report', reason: '' }]);
  assert.deepStrictEqual(result.notVerified, [
    'canary: the check "format" is not a gate in the quality profile (none: no tool in this repo). No canary was planted for it.',
    'canary: the check "lint" is not a gate in the quality profile (report). No canary was planted for it.',
  ]);
  const lines = canary.lines(result);
  assert.strictEqual(lines[0], 'canary: control green. 2 canaries: 2 red as expected: PASS');
  assert.ok(lines.some((line) => /^ {2}format .*not planted \(profile mode none\)/.test(line)));

  const deep = await canary.run(w.ctx, { depth: 'deep' });
  assert.deepStrictEqual(Object.keys(states(deep)), ['test', 'audit', 'secret'], 'deep: the gate rows only');

  approveProfile(w, [['format', 'gate'], ['lint', 'gate'], ['unit-tests', 'gate']]);
  const strict = await canary.run(w.ctx, { depth: 'standard' });
  assert.deepStrictEqual([states(strict).format, states(strict).lint, strict.ok, strict.notVerified], ['green', 'green', false, []], 'a gate row is still planted');
});

test('canary: a failed prepare command is named with its last output', async () => {
  const prepare = [process.execPath, '-e', "console.error('npm error: no lock file'); process.exit(7)"];
  const w = world({ recipe: { steps: [], canaries: CANARIES, worktreeLinks: [], worktreePrepare: prepare } });
  await assert.rejects(canary.run(w.ctx, {}), (err) => err.code === 'ECONTROL' && err.state === 'prepare-failed'
    && /^canary: the control run is not green \(prepare-failed\)\. The prepare command of the recipe failed in the throwaway copy: ".+ -e .+" \(exit 7\)\. Last output: npm error: no lock file\. Fix the pipeline first\./.test(err.message)
    && err.tail === 'npm error: no lock file');
});

test('canary: a red control run plants nothing', async () => {
  const w = world();
  setPipeline(w, 'red');
  await assert.rejects(canary.run(w.ctx, {}), (err) => err.code === 'ECONTROL' && err.state === 'red' && /^canary: the control run is not green \(red\)\. The task line "node check\.js" failed in a clean copy of HEAD \(exit 4\)\./.test(err.message));
  assert.strictEqual(store.lastEvent(w.ctx, 'canary.run').data.ok, false);
  assert.strictEqual(created.list(w.ctx).filter((item) => item.kind === 'worktree').length, 0);
});

test('canary: a canary file that already exists in the repository counts as not proven', async () => {
  const w = world();
  w.repo.write('src/ForgeCanaryTest.js', '// kept by mistake\n');
  w.repo.commit('a leftover');
  const result = await canary.run(w.ctx, {});
  assert.strictEqual(states(result).test, 'green');
  assert.strictEqual(result.ok, false);
  assert.strictEqual(w.repo.read('src/ForgeCanaryTest.js'), '// kept by mistake\n');
});

test('canary: due at the first run and again when a protected file changes', async () => {
  const w = world();
  assert.deepStrictEqual(canary.due(w.ctx), { due: true, reason: 'the pipeline has no green canary run yet' });
  await canary.run(w.ctx, {});
  assert.strictEqual(canary.due(w.ctx).due, false);
  w.repo.write('src/more.js', "'use strict';\n");
  w.repo.commit('product code only');
  assert.strictEqual(canary.due(w.ctx).due, false, 'product code does not make the canary due');
  setPipeline(w, 'lint');
  assert.deepStrictEqual(canary.due(w.ctx), { due: true, reason: 'the protected files changed since the last green canary run' });
  await canary.run(w.ctx, {});
  assert.strictEqual(canary.due(w.ctx).due, true, 'a red canary run does not close the due state');
});

test('canary: never due in tier S', () => {
  const w = world({ tier: 'S' });
  assert.strictEqual(canary.due(w.ctx).due, false);
});

test('canary: no run when a data target is not local', async () => {
  const w = world();
  w.repo.write('appsettings.json', JSON.stringify({ ConnectionStrings: { Main: 'Server=db.prod.example.com;Database=shop;Integrated Security=true' } }));
  w.repo.commit('a remote database');
  await assert.rejects(canary.run(w.ctx, {}), (err) => err.code === 'ETARGETS' && /^canary: data targets are not all local/.test(err.message));
});
