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
  const ok = await steps.runStep(ctx, step, { stage: 2, scope: 'milestone', tier: 'S', modules: { stacklint: { run: (c, options) => { seen.push(options); return { ok: true, problems: [] }; } } } });
  assert.strictEqual(ok.status, 'green');
  assert.deepStrictEqual(seen, [{ scope: 'milestone', changed: true }]);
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
