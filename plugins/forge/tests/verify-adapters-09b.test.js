'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { feature } = require('./fixtures/09b/g2-helper');
const steps = require('../scripts/lib/steps');
const diffcheck = require('../scripts/lib/diffcheck');
const coverage = require('../scripts/lib/coverage');
const rules = require('../scripts/lib/rules');
const canary = require('../scripts/lib/canary');
const quality = require('../scripts/lib/quality');
const findings = require('../scripts/lib/findings');

const BASE = { 'src/Orders/Price.cs': 'class Price\n{\n    int a;\n}\n', 'tests/OrderTests.cs': '[Fact]\npublic void A() {}\n' };

async function step(id, mod, ctx, env) {
  return steps.mapResult(id, await steps.ADAPTERS[id].call(mod, ctx, Object.assign({ scope: 'milestone', milestone: 1, tier: 'M', task: '' }, env)));
}

function world(t, options) {
  const made = feature(Object.assign({ files: BASE }, options));
  t.after(() => made.repo.cleanup());
  return made;
}

test('verify adapters: the real steps module names the functions that area 09b exports', () => {
  assert.deepStrictEqual(['diffcheck', 'coverage', 'rules-export', 'rules-routes', 'canary'].map((id) => [steps.ADAPTERS[id].owner, steps.ADAPTERS[id].lib]),
    [['09b', 'diffcheck'], ['09b', 'coverage'], ['09b', 'rules'], ['09b', 'rules'], ['09b', 'canary']]);
  for (const fn of [diffcheck.run, coverage.runFor, rules.exportCheck, rules.routesCheck, canary.run, canary.due, canary.lines, canary.protectedHash]) assert.strictEqual(typeof fn, 'function');
});

test('verify adapters: diffcheck is green on a clean milestone and red with a readable line', async (t) => {
  const { repo, fresh } = world(t);
  repo.write('src/Orders/Price.cs', 'class Price\n{\n    int a;\n    int b;\n}\n');
  repo.commit('feat: one more field');
  const green = await step('diffcheck', diffcheck, fresh(), {});
  assert.deepStrictEqual([green.status, green.reasons], ['green', []]);
  repo.write('src/Orders/Price.cs', '<<<<<<< HEAD\nclass Price\n=======\nclass Cost\n>>>>>>> other\n');
  repo.commit('feat: a broken merge');
  const red = await step('diffcheck', diffcheck, fresh(), {});
  assert.strictEqual(red.status, 'red');
  assert.match(red.reasons[0], /^conflict-marker src\/Orders\/Price\.cs:\d+$/);
  assert.ok(red.reasons.every((line) => !line.startsWith('{')), 'no raw JSON in a reason line');
  const raw = diffcheck.run(fresh(), { scope: 'milestone', task: 'M1', record: false });
  assert.strictEqual(raw.milestone, 1, 'the task "M1" names the milestone of the range');
  assert.match(diffcheck.itemLine(raw.red[0]), /^conflict-marker {2}src\/Orders\/Price\.cs:\d+$/);
  const final = await step('diffcheck', diffcheck, fresh(), { scope: 'final', milestone: null });
  assert.strictEqual(final.status, 'red');
});

test('verify adapters: coverage with no report is "skipped" with its line; a low report is red with the numbers', async (t) => {
  const { repo, fresh } = world(t);
  repo.write('src/Orders/Audit.cs', 'class Audit\n{\n    int a;\n    int b;\n}\n');
  repo.commit('feat: audit');
  const none = await step('coverage', coverage, fresh(), {});
  assert.strictEqual(none.status, 'skipped');
  assert.match(none.notVerified.join('\n'), /the step "coverage" did not measure: coverage: no report found for/);
  repo.write('coverage/lcov.info', `SF:${path.join(repo.top, 'src', 'Orders', 'Audit.cs')}\nDA:3,1\nDA:4,0\nend_of_record\n`);
  const red = await step('coverage', coverage, fresh(), {});
  assert.deepStrictEqual([red.status, red.reasons], ['red', ['coverage: 50% of 2 added lines (need 90%): RED']]);
  repo.write('coverage/lcov.info', `SF:${path.join(repo.top, 'src', 'Orders', 'Audit.cs')}\nDA:3,1\nDA:4,2\nend_of_record\n`);
  const green = await step('coverage', coverage, fresh(), {});
  assert.deepStrictEqual([green.status, green.reasons], ['green', []]);
});

test('verify adapters: rules-export and rules-routes of a feature with no rule table and no matrix', async (t) => {
  const { fresh } = world(t);
  const exported = await step('rules-export', rules, fresh(), {});
  assert.deepStrictEqual([exported.status, exported.reasons], ['green', []]);
  const routes = await step('rules-routes', rules, fresh(), {});
  assert.strictEqual(routes.status, 'skipped');
  assert.deepStrictEqual(routes.notVerified, ['the step "rules-routes" did not measure: the approved design has no authorization matrix']);
});

test('verify adapters: a canary result that is not ok gives the reason lines', async () => {
  const result = { ok: false, control: { state: 'green' }, mainUntouched: true, steps: [{ step: 'lint', file: 'x.cs', state: 'green', exit: 0 }, { step: 'test', file: 'y.cs', state: 'red', exit: 1 }] };
  const fake = { run: async () => result, lines: canary.lines };
  const mapped = await step('canary', fake, { feature: { control: { depth: 'standard' } } }, {});
  assert.strictEqual(mapped.status, 'red');
  assert.ok(mapped.reasons.includes('canary: step "lint" did not fail on a planted violation. The step proves nothing. Fix the pipeline.'));
});

test('quality.touchedPractices: every practice when the diff holds production code, none for tests and documents only', (t) => {
  const { repo, fresh } = world(t);
  const all = findings.practiceIds(fresh());
  assert.deepStrictEqual(all, quality.practices().map((item) => item.id), 'the real findings module reads the same ids');
  repo.write('tests/OrderTests.cs', '[Fact]\npublic void A() {}\n[Fact]\npublic void B() {}\n');
  repo.write('docs/feat/notes.cs', 'class Notes {}\n');
  repo.write('README.md', 'more\n');
  repo.commit('test: one more');
  assert.deepStrictEqual(quality.touchedPractices(fresh(), { scope: 'final' }), []);
  assert.deepStrictEqual(quality.touchedPractices(fresh(), { scope: 'milestone' }), []);
  repo.write('src/Orders/Price.cs', 'class Price\n{\n    int a;\n    int b;\n}\n');
  repo.commit('feat: one more field');
  assert.deepStrictEqual(quality.touchedPractices(fresh(), { scope: 'final' }), all);
  assert.deepStrictEqual(quality.touchedPractices(fresh()), all);
});
