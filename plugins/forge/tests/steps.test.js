'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const steps = require('../scripts/lib/steps');

const PLUGIN = path.join(__dirname, '..');
const NONE = { launcher: null, canary: null };

function ctxOf(control) {
  return { pluginRoot: PLUGIN, repo: { top: PLUGIN }, feature: { control: Object.assign({ tier: 'M', depth: 'standard', ui: false }, control) } };
}

function contractOf(verify) {
  return { verify: Object.assign({ task: './dev check', milestone: ['./dev check', './dev up', './dev e2e', './dev down'], final: ['./dev verify'], attack: [], results: [] }, verify) };
}

function ids(list) {
  return list.map((step) => step.id);
}

test('steps: plan of a milestone, tier M: cheap steps first, the stack window after the e2e line and before down', () => {
  const plan = steps.plan(ctxOf(), 'milestone', { contract: contractOf(), modules: NONE });
  assert.deepStrictEqual(ids(plan), [
    'state', 'frozen', 'lessons', 'diffcheck', 'stacklint', 'check', 'up', 'e2e',
    'observe', 'rules-export', 'rules-routes', 'guide', 'drill', 'down', 'coverage', 'canary', 'trace',
  ]);
  assert.deepStrictEqual(plan.filter((step) => step.always).map((step) => step.id), ['down']);
  assert.deepStrictEqual(plan.filter((step) => step.needResults).map((step) => step.id), ['e2e']);
  assert.deepStrictEqual(plan.find((step) => step.id === 'e2e').argv, ['./dev', 'e2e']);
  assert.deepStrictEqual(plan.filter((step) => step.window).map((step) => step.id), ['observe', 'rules-export', 'rules-routes', 'guide', 'drill']);
  assert.deepStrictEqual(plan.find((step) => step.id === 'observe'), { id: 'observe', owner: '09a', kind: 'adapter', argv: null, window: true });
});

test('steps: plan with UI, attack lines, a canary that is not due and changed e2e files', () => {
  const modules = { canary: { due: () => ({ due: false }) }, launcher: { changedE2eFiles: () => ['e2e/a.spec.ts'] } };
  const contract = contractOf({ attack: ['./dev attack --local'] });
  const plan = steps.plan(ctxOf({ ui: true }), 'milestone', { contract, modules });
  assert.deepStrictEqual(ids(plan).slice(7), ['e2e', 'e2e-repeat', 'observe', 'attack', 'rules-export', 'rules-routes', 'ui', 'guide', 'drill', 'down', 'coverage', 'trace']);
  assert.deepStrictEqual(plan.find((step) => step.id === 'e2e-repeat').argv, ['./dev', 'e2e', '--repeat', '3', '--only', 'e2e/a.spec.ts']);
});

test('steps: plan of tier S, of the final scope and of deep depth', () => {
  const small = steps.plan(ctxOf({ tier: 'S' }), 'final', { contract: contractOf({ final: ['npm test'] }), modules: NONE });
  assert.deepStrictEqual(ids(small), ['state', 'frozen', 'lessons', 'diffcheck', 'stacklint', 'line1', 'observe', 'guide', 'coverage', 'trace']);
  const final = steps.plan(ctxOf({ tier: 'L' }), 'final', { contract: contractOf({ final: ['./dev check', './dev e2e', './dev down'] }), modules: NONE });
  assert.deepStrictEqual(ids(final).slice(-4), ['coverage', 'canary', 'trace', 'coldstart']);
  assert.deepStrictEqual(final.find((step) => step.id === 'e2e').argv, ['./dev', 'e2e']);
  const deep = steps.plan(ctxOf({ depth: 'deep' }), 'final', { contract: contractOf({ final: ['./dev e2e'] }), modules: NONE });
  assert.deepStrictEqual(deep.find((step) => step.id === 'e2e').argv, ['./dev', 'e2e', '--repeat', '3']);
  const noE2e = steps.plan(ctxOf(), 'milestone', { contract: contractOf({ milestone: ['./dev check', './dev check', './dev down'] }), modules: NONE });
  assert.deepStrictEqual(ids(noE2e).slice(5, 9), ['check', 'check-2', 'observe', 'rules-export']);
  assert.deepStrictEqual(ids(steps.plan(ctxOf(), 'task', { contract: contractOf() })), ['task']);
});

test('steps: plan refuses a scope with no line and a broken line', () => {
  assert.throws(() => steps.plan(ctxOf(), 'milestone', { contract: contractOf({ milestone: [] }), modules: NONE }), (err) => err.code === 'EREFUSED' && err.message === 'the plan has no verify line for "milestone"');
  assert.throws(() => steps.plan(ctxOf(), 'final', { contract: contractOf({ final: undefined }), modules: NONE }), /no verify line for "final"/);
  assert.throws(() => steps.plan(ctxOf(), 'milestone', { contract: contractOf({ milestone: ['./dev "check'] }), modules: NONE }), (err) => err.code === 'EREFUSED' && /^verify line "\.\/dev "check": /.test(err.message));
});

test('steps: mapResult reads the result shapes of the other areas', () => {
  assert.strictEqual(steps.mapResult('x', { ok: true }).status, 'green');
  assert.strictEqual(steps.mapResult('x', { red: [], weakened: [] }).status, 'green');
  assert.strictEqual(steps.mapResult('x', { result: 'green' }).status, 'green');
  assert.strictEqual(steps.mapResult('x', { blocked: false }).status, 'green');
  const red = steps.mapResult('x', { ok: false, problems: ['a', 'b', 'c', 'd', 'e', 'f'] });
  assert.deepStrictEqual([red.status, red.reasons], ['red', ['a', 'b', 'c', 'd', 'e']]);
  assert.deepStrictEqual(steps.mapResult('x', { red: [{ rule: 'test-deleted' }] }).reasons, ['test-deleted']);
  assert.strictEqual(steps.mapResult('x', { result: 'red', problems: ['2 signals not seen'] }).status, 'red');
  const skipped = steps.mapResult('guide', { ok: true, status: 'skipped', lines: ['no request file in http/'], manual: ['m1.http: look at the page'] });
  assert.strictEqual(skipped.status, 'skipped');
  assert.deepStrictEqual(skipped.notVerified, ['manual request: m1.http: look at the page', 'the step "guide" did not measure']);
  assert.strictEqual(steps.mapResult('x', { ok: true, skipped: true }).status, 'skipped');
  assert.strictEqual(steps.mapResult('x', undefined).status, 'red');
  assert.strictEqual(steps.mapResult('x', {}).status, 'red');
});

test('steps: runStep of an adapter: stage, missing module, throw, skipped error', async () => {
  const ctx = ctxOf();
  const step = { id: 'stacklint', owner: '09a', kind: 'adapter' };
  const later = await steps.runStep(ctx, step, { stage: 1, modules: { stacklint: { run: () => ({ ok: true }) } } });
  assert.deepStrictEqual([later.status, later.notVerified], ['skipped', ['stacklint: not verified (forge stage 2)']]);
  const missing = await steps.runStep(ctx, step, { stage: 2, modules: { stacklint: null } });
  assert.deepStrictEqual([missing.status, missing.notVerified], ['skipped', ['stacklint is not installed']]);
  const seen = [];
  const lint = { run: (c, options) => { seen.push(options); return { ok: true, problems: [], result: 'skipped', files: 0 }; } };
  const ok = await steps.runStep(ctx, step, { stage: 2, scope: 'final', tier: 'S', range: { from: 'abc1234' }, modules: { stacklint: lint } });
  assert.deepStrictEqual([ok.status, ok.notVerified], ['green', []], 'no stack file to check is not a skipped step');
  await steps.runStep(ctx, step, { stage: 2, scope: 'milestone', tier: 'M', range: { from: 'abc1234' }, modules: { stacklint: lint } });
  assert.deepStrictEqual(seen, [{ scope: 'final', changed: 'abc1234' }, { scope: 'milestone', changed: null }], 'changed is the base commit, and only for tier S');
  const thrown = await steps.runStep(ctx, step, { stage: 2, modules: { stacklint: { run: () => { throw new Error('boom'); } } } });
  assert.deepStrictEqual([thrown.status, thrown.reasons], ['error', ['boom']]);
  const drill = { id: 'drill', owner: '09a', kind: 'adapter' };
  const refused = await steps.runStep(ctx, drill, { stage: 2, modules: { signals: { drill: async () => { throw Object.assign(new Error('the stack is not up'), { code: 'EDRILLREFUSED', skipped: true }); } } } });
  assert.deepStrictEqual([refused.status, refused.notVerified], ['skipped', ['drill: the stack is not up']]);
  const small = await steps.runStep(ctxOf({ tier: 'S' }), { id: 'coverage', owner: '09b', kind: 'adapter' }, { stage: 2, tier: 'S', scope: 'final', modules: { coverage: { runFor: () => ({ ok: false, pass: false }) } } });
  assert.strictEqual(small.status, 'green');
  assert.strictEqual(steps.runsRepoCode({ kind: 'line' }), true);
  assert.strictEqual(steps.runsRepoCode({ kind: 'adapter', id: 'diffcheck' }), false);
  assert.strictEqual(steps.runsRepoCode({ kind: 'own', id: 'trace' }), false);
});

test('steps: the adapters give the argument shapes and read the result shapes of the real modules', async () => {
  const ctx = ctxOf();
  const env = { stage: 4, scope: 'milestone', milestone: 2, tier: 'M', startedMs: 5, range: { from: 'abc1234' } };
  const run = (id, modules, more) => steps.runStep(ctx, { id, kind: 'adapter' }, Object.assign({}, env, more, { modules }));
  const seen = {};

  const diff = await run('diffcheck', { diffcheck: { run: (c, o) => { seen.diff = o; return { ok: false, red: [{ kind: 'secret', rule: 'aws-key', file: 'src/a.js', line: 4 }, { kind: 'build-output', file: 'bin/x.dll' }], weakened: [{ key: 'w1' }], warn: [] }; } } });
  assert.deepStrictEqual(seen.diff, { scope: 'milestone', task: 'M2' });
  assert.deepStrictEqual([diff.status, diff.reasons, diff.data.weakened], ['red', ['secret aws-key src/a.js:4', 'build-output bin/x.dll'], 1]);
  await run('diffcheck', { diffcheck: { run: (c, o) => { seen.final = o; return { ok: true, red: [] }; } } }, { scope: 'final', milestone: null });
  assert.deepStrictEqual(seen.final, { scope: 'final', task: undefined });
  const itemLine = (item) => `${item.kind} ${item.rule}  ${item.file}  must hold the line: ${item.want}`;
  const ci = await run('diffcheck', { diffcheck: { itemLine, run: () => ({ ok: false, red: [{ kind: 'readme', rule: 'ci-line-mismatch', file: 'README.md', want: 'dotnet test' }], weakened: [], warn: [] }) } });
  assert.deepStrictEqual(ci.reasons, ['readme ci-line-mismatch README.md must hold the line: dotnet test']);

  const cover = await run('coverage', { coverage: { runFor: (c, o) => { seen.cover = o; return { ok: false, pass: false, measured: true, notVerified: null, pct: 50, total: 10, min: 90, mode: 'gate' }; }, headLine: () => '50% of 10 added lines (need 90%): RED' } });
  assert.deepStrictEqual(seen.cover, { scope: 'milestone', task: 'M2', verifyRun: true });
  await run('coverage', { coverage: { runFor: (c, o) => { seen.finalCover = o; return { ok: true, measured: true }; } } }, { scope: 'final', milestone: null, top: '/tmp/clean-checkout', lineState: { firstStartedMs: 123 } });
  assert.deepStrictEqual(seen.finalCover, { scope: 'final', task: undefined, verifyRun: true, reportTop: '/tmp/clean-checkout', sinceMs: 123 }, 'verify --final searches the reports in the clean checkout, newer than its check line');
  assert.deepStrictEqual([cover.status, cover.reasons], ['red', ['coverage: 50% of 10 added lines (need 90%): RED']]);
  const noReport = await run('coverage', { coverage: { runFor: () => ({ ok: false, measured: false, notVerified: 'no-result-files', line: 'coverage: no report found for coverage/*.xml.' }) } });
  assert.deepStrictEqual([noReport.status, noReport.notVerified], ['skipped', ['the step "coverage" did not measure: coverage: no report found for coverage/*.xml.']]);

  const lessons = await run('lessons', { 'lesson-checks': { run: (c, o) => { seen.lessons = o; return { ran: 2, blocked: true, broken: [], hits: [{ id: 'L-003', level: 'block', file: 'src/a.js', line: 7, text: 'no raw sql' }, { id: 'L-004', level: 'warn', file: 'src/b.js', line: 1, text: 'name it' }] }; } } });
  assert.deepStrictEqual(seen.lessons, {});
  assert.deepStrictEqual([lessons.status, lessons.reasons, lessons.hitLines, lessons.data.hits], ['red', ['L-003 src/a.js:7 no raw sql'], ['block L-003 src/a.js:7 no raw sql', 'warn L-004 src/b.js:1 name it'], 2]);
  const range = await run('lessons', { 'lesson-checks': { run: () => { throw Object.assign(new Error('lessons check: git does not know the range'), { code: 'ECHECKRANGE', exit: 2 }); } } });
  assert.deepStrictEqual([range.status, range.reasons], ['error', ['lessons check: git does not know the range']]);

  const observe = await run('observe', { signals: { observe: async (c, o) => { seen.observe = o; return { kind: 'signals-observe', result: 'green', problems: [], notVerified: ['R-002', 'R-005', 'alert rule tests'] }; } } });
  assert.deepStrictEqual(seen.observe, { milestone: 2, since: 5 });
  assert.deepStrictEqual([observe.status, observe.notVerified], ['green', ['alert rule tests', 'requirements without an executed e2e path: R-002, R-005']]);
  const noTap = await run('observe', { signals: { observe: async () => ({ result: 'skipped', reason: 'signals observe: no tap in .dev/run.json. Not verified.', problems: [], notVerified: [] }) } });
  assert.strictEqual(noTap.status, 'skipped');

  const drillLines = (r) => ['signals drill red', ' ok db: ready 503 after 2 s, live 200, back after 3 s', ' red cache: ready did not turn 503 with live 200, not back', ' red: could not start again: cache. Run ./dev up.'];
  const drill = await run('drill', { signals: { drill: async () => ({ kind: 'signals-drill', result: 'red', dependencies: [], notRestored: ['cache'] }), drillLines } });
  assert.deepStrictEqual([drill.status, drill.reasons], ['red', ['red cache: ready did not turn 503 with live 200, not back', 'red: could not start again: cache. Run ./dev up.']]);

  const canary = await run('canary', { canary: { run: async (c, o) => { seen.canary = o; return { ok: false, steps: [{ step: 'lint', state: 'green' }], mainUntouched: true }; }, lines: () => ['canary: control green. 1 canaries: 0 red as expected: RED', '  lint    a.cs    GREEN (exit 0)', 'canary: step "lint" did not fail on a planted violation. The step proves nothing. Fix the pipeline.'] } });
  assert.deepStrictEqual(seen.canary, { depth: 'standard' });
  assert.deepStrictEqual([canary.status, canary.reasons.length, canary.reasons[1]], ['red', 2, 'canary: step "lint" did not fail on a planted violation. The step proves nothing. Fix the pipeline.']);

  const cold = await run('coldstart', { coldstart: { runColdstart: async (c, o) => { seen.cold = o; return { kind: 'coldstart', result: 'red', steps: [{ name: 'clone', ok: true }, { name: 'up', ok: false, exit: 1 }, { name: 'stack-rules', ok: false, levelOnly: true }], outsideHome: [], notVerified: ['a machine with no Docker cache'] }; } } }, { scope: 'final', milestone: null });
  assert.deepStrictEqual(seen.cold, { mode: 'full' });
  assert.deepStrictEqual([cold.status, cold.reasons, cold.notVerified], ['red', ['cold start step "up" is red (exit 1)'], ['a machine with no Docker cache']]);

  const rules = await run('rules-export', { rules: { exportCheck: () => ({ ok: false, problems: ['rules/BR-001.json differs from the approved spec'], lines: [] }) } });
  assert.deepStrictEqual([rules.status, rules.reasons], ['red', ['rules/BR-001.json differs from the approved spec']]);
  const ui = await run('ui', { 'ui-compare': { milestoneLint: () => ({ ok: false, lines: ['ui parity: no record for this code'] }) } });
  assert.deepStrictEqual([ui.status, ui.reasons], ['red', ['ui parity: no record for this code']]);
});

test('steps: the ui step gives the scope to the parity check', async () => {
  const ctx = ctxOf({ ui: true });
  const seen = [];
  const record = { milestone: 1, all: false };
  const lint = (c, options) => {
    seen.push(options);
    if (options && options.finish) return record.all ? { ok: true, lines: [] } : { ok: false, lines: ['ui parity: the last record does not cover all cells'] };
    if (options && options.milestone !== null && options.milestone !== record.milestone) return { ok: false, lines: ['ui parity: no record for this milestone'] };
    return { ok: true, lines: [] };
  };
  const run = (env) => steps.runStep(ctx, { id: 'ui', kind: 'adapter' }, Object.assign({ stage: 4, tier: 'M', modules: { 'ui-compare': { milestoneLint: lint } } }, env));
  const final = await run({ scope: 'final', milestone: null });
  assert.deepStrictEqual([final.status, final.reasons], ['red', ['ui parity: the last record does not cover all cells']]);
  const second = await run({ scope: 'milestone', milestone: 2 });
  assert.deepStrictEqual([second.status, second.reasons], ['red', ['ui parity: no record for this milestone']]);
  assert.strictEqual((await run({ scope: 'milestone', milestone: 1 })).status, 'green');
  assert.deepStrictEqual(seen, [{ milestone: null, finish: true }, { milestone: 2, finish: false }, { milestone: 1, finish: false }]);
});

test('steps: the cold start of an existing repo without a launcher is skipped and listed, not refused', async () => {
  const seen = [];
  const coldstart = { runColdstart: async (c, o) => { seen.push(o); return o.ifNeeded ? { kind: 'coldstart', result: 'skipped', reason: 'no launcher', steps: [], notVerified: [] } : { kind: 'coldstart', result: 'green', ok: true, steps: [] }; } };
  const run = (control, inCommit) => steps.runStep(ctxOf(control), { id: 'coldstart', kind: 'adapter' }, {
    stage: 4, scope: 'final', milestone: null, tier: 'M', modules: { coldstart, launcher: { launcherInCommit: () => inCommit } },
  });
  const none = await run({ repoType: 'existing' }, false);
  assert.deepStrictEqual([none.status, none.notVerified], ['skipped', ['the step "coldstart" did not measure: no launcher']]);
  assert.strictEqual((await run({ repoType: 'existing' }, true)).status, 'green');
  assert.strictEqual((await run({ repoType: 'new' }, false)).status, 'green');
  assert.deepStrictEqual(seen, [{ mode: 'full', ifNeeded: true }, { mode: 'full' }, { mode: 'full' }]);
});

test('steps: an attack line gets the variables of attack.runEnv, and does not run without them', async () => {
  const plan = steps.plan(ctxOf(), 'milestone', { contract: contractOf({ attack: [process.execPath + ' -e 0'] }), modules: NONE });
  const step = plan.find((item) => item.id === 'attack');
  assert.strictEqual(step.attack, true);
  assert.strictEqual(plan.find((item) => item.id === 'e2e').attack, undefined);
  const ctx = ctxOf();
  const tops = [];
  const bad = { runEnv: (view) => { tops.push(view.repo.top); return { ok: false, env: {}, problems: ['the stack is not up: .dev/run.json is missing'] }; } };
  const refused = await steps.runStep(ctx, step, { top: '/room', modules: { attack: bad }, run: { resultsDir: () => { throw new Error('the line must not run'); } } });
  assert.deepStrictEqual([refused.status, refused.reasons], ['red', ['attack run refused: the stack is not up: .dev/run.json is missing']]);
  assert.deepStrictEqual(tops, ['/room'], 'the run file is read in the checkout that runs the code');
  assert.strictEqual(ctx.repo.top, PLUGIN);
});
