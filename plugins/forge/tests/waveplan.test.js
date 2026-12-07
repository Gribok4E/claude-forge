'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { planWave, globsOverlap, widthFor, milestoneNumber, DEFAULT_RULES } = require('../scripts/lib/waveplan');

function card(id, extra) {
  return Object.assign({
    id, title: 'task ' + id, milestone: 'M2', covers: [], enabling: null, files: [`src/${id}/**`], size: 'M', risk: 'low', parallelSafe: true, kit: false,
  }, extra);
}

function input(tasks, extra) {
  const all = [card('T-001', { size: 'S', files: ['src/Contracts/**'] })].concat(tasks);
  return Object.assign({
    tier: 'M', milestone: 2, current: 2, tasks: all, states: { 'T-001': 'done' }, coverage: {}, rules: null, recipeHot: [], contractProtected: [],
    cpus: 10, history: { failedInMilestone: 0, lastGains: [] }, docsRel: 'docs/feat', gateOpen: false, openWave: null,
  }, extra);
}

function reasonOf(plan, id) {
  const hit = plan.main.concat(plan.later).find((item) => item.task === id);
  return hit ? hit.reason : null;
}

test('waveplan: two disjoint M tasks -> wave of 2', () => {
  const plan = planWave(input([card('T-002'), card('T-003', { size: 'L' })]));
  assert.strictEqual(plan.stop, null);
  assert.deepStrictEqual(plan.wave, ['T-002', 'T-003']);
  assert.strictEqual(plan.width, 2);
  assert.strictEqual(plan.milestone, 2);
  assert.deepStrictEqual(plan.cards.map((item) => item.files), [['src/T-002/**'], ['src/T-003/**']]);
  assert.deepStrictEqual(plan.main, []);
});

test('waveplan: size S, no files, parallel-safe no, kit, open dependency (enabling) -> dropped with the right code', () => {
  const tasks = [
    card('T-002'), card('T-003'),
    card('T-004', { size: 'S' }),
    card('T-005', { files: [] }),
    card('T-006', { parallelSafe: false }),
    card('T-007', { kit: true }),
    card('T-008', { enabling: 'T-009', size: 'S' }),
    card('T-009'),
    card('T-010', { milestone: 'M3' }),
  ];
  const plan = planWave(input(tasks, { cpus: 16 }));
  assert.deepStrictEqual(plan.wave, ['T-002', 'T-003']);
  assert.strictEqual(reasonOf(plan, 'T-004'), 'size-s');
  assert.strictEqual(reasonOf(plan, 'T-005'), 'no-files');
  assert.strictEqual(reasonOf(plan, 'T-006'), 'not-parallel-safe');
  assert.strictEqual(reasonOf(plan, 'T-007'), 'kit');
  assert.strictEqual(reasonOf(plan, 'T-009'), 'waits:T-008');
  assert.strictEqual(reasonOf(plan, 'T-010'), null);
  assert.ok(plan.later.some((item) => item.task === 'T-009'));
});

test('waveplan: a dependency that is done does not block; a started task goes to the main thread', () => {
  const tasks = [card('T-002', { enabling: 'T-003', size: 'S' }), card('T-003'), card('T-004'), card('T-005')];
  const plan = planWave(input(tasks, { states: { 'T-001': 'done', 'T-002': 'done', 'T-005': 'started' } }));
  assert.deepStrictEqual(plan.wave, ['T-003', 'T-004']);
  assert.strictEqual(reasonOf(plan, 'T-005'), 'state-started');
});

test('waveplan: hot pattern, protected path, docs path, AC with level e2e -> dropped', () => {
  const tasks = [
    card('T-002'), card('T-003'),
    card('T-004', { files: ['src/App/Program.cs', 'src/T-004/**'] }),
    card('T-005', { files: ['.husky/pre-commit'] }),
    card('T-006', { files: ['docs/feat/notes/**'] }),
    card('T-007', { covers: ['AC-004.1'] }),
    card('T-008', { files: ['src/App/App.csproj'] }),
    card('T-009', { files: ['build/special.lock'] }),
    card('T-010', { files: ['deploy/prod.yml'] }),
  ];
  const plan = planWave(input(tasks, {
    coverage: { 'AC-004.1': { milestone: 'M2', level: 'e2e' } }, recipeHot: ['build/*.lock'], contractProtected: ['deploy/**'],
  }));
  assert.deepStrictEqual(plan.wave, ['T-002', 'T-003']);
  assert.strictEqual(reasonOf(plan, 'T-004'), 'hot:src/App/Program.cs');
  assert.strictEqual(reasonOf(plan, 'T-005'), 'protected:.husky/pre-commit');
  assert.strictEqual(reasonOf(plan, 'T-006'), 'docs-path:docs/feat/notes/**');
  assert.strictEqual(reasonOf(plan, 'T-007'), 'needs-stack');
  assert.strictEqual(reasonOf(plan, 'T-008'), 'hot:src/App/App.csproj');
  assert.strictEqual(reasonOf(plan, 'T-009'), 'hot:build/special.lock');
  assert.strictEqual(reasonOf(plan, 'T-010'), 'hot:deploy/prod.yml');
  for (const id of ['T-004', 'T-005', 'T-006', 'T-007']) assert.ok(plan.main.some((item) => item.task === id), id);
});

test('waveplan: globs src/A/** and src/A/B/**, and a case-only difference, overlap; src/A/** and src/B/** do not', () => {
  assert.strictEqual(globsOverlap('src/A/**', 'src/A/B/**'), true);
  assert.strictEqual(globsOverlap('src/A/B/**', 'src/A/**'), true);
  assert.strictEqual(globsOverlap('src/a/**', 'SRC/A/x.cs'), true);
  assert.strictEqual(globsOverlap('src\\A\\**', 'src/A/**'), true);
  assert.strictEqual(globsOverlap('src/A/**', 'src/B/**'), false);
  const tasks = [card('T-002', { files: ['src/A/**'] }), card('T-003', { files: ['src/a/B/**'] }), card('T-004', { files: ['src/B/**'] })];
  const plan = planWave(input(tasks));
  assert.deepStrictEqual(plan.wave, ['T-002', 'T-004']);
  assert.strictEqual(reasonOf(plan, 'T-003'), 'overlap:T-002:src/a/B/');
  assert.ok(plan.later.some((item) => item.task === 'T-003'));
});

test('waveplan: width for 4, 10, 16 cores = 2, 2, 4; the third task gets width', () => {
  assert.deepStrictEqual([4, 10, 16, 64, 1].map((cpus) => widthFor(cpus, null)), [2, 2, 4, 4, 2]);
  assert.strictEqual(widthFor(16, null, 3), 3);
  const tasks = [card('T-002'), card('T-003'), card('T-004')];
  const plan = planWave(input(tasks));
  assert.deepStrictEqual(plan.wave, ['T-002', 'T-003']);
  assert.strictEqual(reasonOf(plan, 'T-004'), 'width');
  assert.deepStrictEqual(planWave(input(tasks, { cpus: 16 })).wave, ['T-002', 'T-003', 'T-004']);
});

test('waveplan: tier S, 2 failed waves, two gains under 1.2, proposed milestone gate, open wave -> stop code', () => {
  const tasks = [card('T-002'), card('T-003')];
  const stopOf = (extra) => {
    const plan = planWave(input(tasks, extra));
    assert.deepStrictEqual(plan.wave, []);
    return plan.stop;
  };
  assert.strictEqual(stopOf({ tier: 'S' }), 'tier');
  assert.strictEqual(stopOf({ tier: 'quick' }), 'tier');
  assert.strictEqual(stopOf({ history: { failedInMilestone: 2, lastGains: [] } }), 'failed-waves');
  assert.strictEqual(stopOf({ history: { failedInMilestone: 0, lastGains: [1.1, 0.9] } }), 'gain');
  assert.strictEqual(stopOf({ gateOpen: true }), 'gate-open');
  assert.strictEqual(stopOf({ openWave: { id: 'w1' } }), 'open-wave');
  assert.strictEqual(stopOf({ current: 1 }), 'milestone');
  assert.strictEqual(stopOf({ states: {} }), 'contracts');
  assert.strictEqual(planWave(input(tasks, { history: { failedInMilestone: 1, lastGains: [1.1, 1.3] } })).stop, null);
  assert.strictEqual(planWave(input(tasks, { history: { failedInMilestone: 0, lastGains: [1.0] } })).stop, null);
});

test('waveplan: fewer than 2 kept tasks -> too-few, and the one task goes to the main thread', () => {
  const plan = planWave(input([card('T-002'), card('T-003', { size: 'S' })]));
  assert.strictEqual(plan.stop, 'too-few');
  assert.deepStrictEqual(plan.wave, []);
  assert.strictEqual(reasonOf(plan, 'T-002'), 'alone');
  assert.strictEqual(planWave(input([], { tasks: [] })).stop, 'too-few');
});

test('waveplan: milestone numbers and the default rules', () => {
  assert.deepStrictEqual(['M2', 'm10', 3, 'x', null].map(milestoneNumber), [2, 10, 3, null, null]);
  assert.ok(DEFAULT_RULES.hot.includes('**/Program.cs'));
  assert.ok(DEFAULT_RULES.protected.includes('.claude/**'));
  const custom = planWave(input([card('T-002', { files: ['src/App/Program.cs'] }), card('T-003')], { rules: { hot: [], protected: [] } }));
  assert.deepStrictEqual(custom.wave, ['T-002', 'T-003']);
});
