'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { isolateGit, SESSION } = require('./helpers/store');
const store = require('../scripts/lib/store');
const drafts = require('../scripts/lib/drafts');
const changeimpact = require('../scripts/lib/changeimpact');
const docs = require('./fixtures/04-design-plan-tiers/docs');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

const ROW = '- D-014 scope decided 2026-12-07 change\n  Q: What changes? A: The customer filter also takes a list.\n  picked: free; basis: none; check: n/a; carrier: AC-002.1\n';
const TEST_FILE = 'tests/Api.Tests/Ac_002_1_Tests.cs';
const AC = '- AC-002.1: Given a customer filter, when the accountant exports, then the file holds only that customer.';
const AC_NEW = '- AC-002.1: Given a list of customers, when the accountant exports, then the file holds only these customers.';

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

/** A tier M world with the three document gates approved. */
function approvedWorld(options) {
  const w = world(options);
  w.approve('spec', 'spec');
  w.approve('design', 'design');
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  return w;
}

function addRow(w, row) {
  w.write('decisions', w.read('decisions') + (row || ROW));
}

function opened(options) {
  const w = approvedWorld(options);
  addRow(w);
  changeimpact.open(w.ctx, 'D-014');
  return w;
}

function types(w, type) {
  return store.events(w.ctx, { type }).map((event) => event.data);
}

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return err.code;
  }
  return null;
}

/** Task T-003 of M2 with a frozen test, green evidence and a green milestone 2. */
function buildM2(w) {
  store.append(w.ctx, 'task.started', { task: 'T-003', milestone: 2 });
  store.append(w.ctx, 'task.red', { task: 'T-003', milestone: 2, tests: { [TEST_FILE]: 'sha256:' + 'a'.repeat(64) }, run: 'r1', failed: ['Ac_002_1'], acs: ['AC-002.1'] });
  store.append(w.ctx, 'task.green', { task: 'T-003', verdict: 'pass', ok: true, tree: 'tree-1', run: 'r2' });
  store.append(w.ctx, 'verify.recorded', { scope: 'milestone', milestone: 2, verdict: 'green', ok: true, tree: 'tree-1' });
  w.ctx.reload();
}

test('changeimpact: open refuses when nothing is approved, without a change row and while a change is open', () => {
  const w = world();
  addRow(w);
  assert.strictEqual(codeOf(() => changeimpact.open(w.ctx, 'D-014')), 'ECHANGE_NOTHING');
  w.approve('spec', 'spec');
  assert.strictEqual(codeOf(() => changeimpact.open(w.ctx, 'D-099')), 'ECHANGE_ROW');
  assert.strictEqual(codeOf(() => changeimpact.open(w.ctx, 'D-001')), 'ECHANGE_ROW', 'a row of another origin is no change request');
  assert.strictEqual(codeOf(() => changeimpact.open(w.ctx, 'export as XLSX')), 'ECHANGE_ID');
  assert.strictEqual(changeimpact.isOpen(w.ctx), false);
  assert.strictEqual(changeimpact.open(w.ctx, 'D-014').state, 'open');
  assert.throws(() => changeimpact.open(w.ctx, 'D-014'), { code: 'ECHANGE_OPEN', message: 'Change D-014 is still open. Finish it first: forgectl change status.' });
  assert.strictEqual(types(w, 'change.requested').length, 1);
});

test('changeimpact: open stores the record, the approved gates and the typed text of the draft', () => {
  const w = approvedWorld();
  addRow(w);
  drafts.save(w.ctx.personal, SESSION, { skill: 'change', text: 'export also for a list; it\'s "urgent" $(now)', cwd: w.repo.top });
  const record = changeimpact.open(w.ctx, 'D-014');
  assert.deepStrictEqual([record.v, record.id, record.state, record.approvedAtOpen], [1, 'D-014', 'open', ['spec', 'design', 'plan']]);
  assert.strictEqual(record.text, 'export also for a list; it\'s "urgent" $(now)');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(changeimpact.file(w.ctx), 'utf8')), record);
  assert.deepStrictEqual(types(w, 'change.requested'), [{ text: record.text, id: 'D-014', approved: ['spec', 'design', 'plan'] }]);
  assert.strictEqual(w.ctx.feature.control.change.id, 'D-014');
  assert.strictEqual(drafts.take(w.ctx.personal, SESSION, 'change'), null, 'the draft is used once');
});

test('changeimpact: without a draft the text is the question line of the row', () => {
  const w = opened();
  assert.strictEqual(changeimpact.current(w.ctx).text, 'Q: What changes? A: The customer filter also takes a list.');
});

test('changeimpact: an AC change marks its task and milestone stale and names the frozen test', () => {
  const w = opened();
  buildM2(w);
  w.edit('spec', AC, AC_NEW);
  const result = changeimpact.assess(w.ctx);
  assert.deepStrictEqual(result.impact, {
    docs: ['spec.md'], gates: ['spec'], changed: ['AC-002.1'], added: [], removed: [], editorial: 0, cards: [],
    tasks: [{ id: 'T-003', state: 'green', stale: true }], uncovered: [], unplanned: [], contract: false, frozenTests: [TEST_FILE], milestones: ['M2'],
    rebuild: ['verify.md', 'test-guide.md#M2', 'http/m2.http'],
  });
  assert.deepStrictEqual(result.staled, { tasks: ['T-003'], milestones: [2], final: false });
  assert.deepStrictEqual(types(w, 'evidence.staled'), [{ tasks: ['T-003'], milestones: [2], reason: 'change D-014' }]);
  assert.deepStrictEqual(types(w, 'change.assessed'), [{
    id: 'D-014', gates: ['spec'], changed: ['AC-002.1'], added: [], removed: [], staleTasks: ['T-003'], staleMilestones: ['M2'], redTasks: [],
  }]);
  const control = store.control(w.ctx);
  assert.deepStrictEqual([control.evidence.task['T-003'], control.evidence.milestone['2']], [undefined, undefined]);
  const stored = changeimpact.current(w.ctx);
  assert.deepStrictEqual(stored.impact, result.impact);
  assert.deepStrictEqual(Object.keys(stored.docHashes).sort(), [w.rel('design'), w.rel('plan') + '#contract', w.rel('spec')].sort());
  changeimpact.assess(w.ctx);
  assert.strictEqual(types(w, 'evidence.staled').length, 1, 'evidence is marked stale once');
  assert.deepStrictEqual(changeimpact.current(w.ctx).impact.tasks, [{ id: 'T-003', state: 'green', stale: false }]);
});

test('changeimpact: a new AC without a coverage row is uncovered; a contract edit closes the gate plan too', () => {
  const w = opened();
  w.edit('spec', AC, AC + '\n- AC-002.3: Given two filters, when the accountant exports, then both count.');
  assert.deepStrictEqual(changeimpact.compute(w.ctx).uncovered, ['AC-002.3']);
  w.edit('plan', '| AC-002.1 | e2e | |', '| AC-002.1 | e2e | |\n| AC-002.3 | integration | |');
  w.edit('plan', '### T-003 Customer filter', '### T-003 Customer filter list');
  const impact = changeimpact.compute(w.ctx);
  assert.deepStrictEqual([impact.docs, impact.gates, impact.added, impact.uncovered], [['spec.md', 'plan.md'], ['spec', 'plan'], ['AC-002.3'], []]);
  assert.deepStrictEqual(impact.cards, ['T-003']);
  assert.deepStrictEqual(impact.milestones, [], 'an added row is no change of a proven ID');
});

test('changeimpact: a changed requirement reaches the tasks of its criteria; a changed design section reaches its task', () => {
  const w = opened();
  w.edit('spec', '### R-002 Filter by customer', '### R-002 Filter by customers');
  assert.deepStrictEqual(changeimpact.compute(w.ctx).tasks.map((task) => task.id), ['T-003']);
  w.edit('spec', '### R-002 Filter by customers', '### R-002 Filter by customer');
  w.edit('design', 'Deploy order: schema first, then the app.', 'Deploy order: the app first.');
  const impact = changeimpact.compute(w.ctx);
  assert.deepStrictEqual([impact.gates, impact.changed, impact.tasks], [['design'], ['DS-12'], [{ id: 'T-001', state: 'open', stale: false }]]);
  assert.deepStrictEqual(impact.milestones, ['M1']);
});

test('changeimpact: a new criterion under a requirement with only a new source does not reopen the tasks of its sibling criteria', () => {
  const w = opened();
  w.edit('spec', '### R-002 Filter by customer\nsource: D-001', '### R-002 Filter by customer\nsource: D-001, D-014');
  w.edit('spec', AC, AC + '\n- AC-002.3: Given two filters, when the accountant exports, then both count.');
  const impact = changeimpact.compute(w.ctx);
  assert.deepStrictEqual([impact.changed, impact.added, impact.tasks], [['R-002'], ['AC-002.3'], []]);
  w.edit('spec', '### R-002 Filter by customer\n', '### R-002 Filter by customers\n');
  assert.deepStrictEqual(changeimpact.compute(w.ctx).tasks.map((task) => task.id), ['T-003'], 'a changed title still reaches the criteria');
});

test('changeimpact: a change of the task cards only is empty and is closed', () => {
  const w = opened();
  w.edit('plan', '### T-003 Customer filter', '### T-003 Customer filter list');
  const result = changeimpact.assess(w.ctx);
  assert.deepStrictEqual([result.empty, result.impact.docs, result.impact.cards], [true, [], ['T-003']]);
  assert.deepStrictEqual([result.change.state, result.change.reason], ['closed', 'empty']);
  assert.deepStrictEqual(types(w, 'change.closed'), [{ id: 'D-014', reason: 'empty' }]);
  assert.strictEqual(changeimpact.isOpen(w.ctx), false);
  assert.strictEqual(codeOf(() => changeimpact.assess(w.ctx)), 'ECHANGE_NONE');
});

test('changeimpact: the gate lint is red when documents changed after the last impact run', () => {
  const w = approvedWorld();
  assert.deepStrictEqual(changeimpact.isFresh(w.ctx), { ok: true, msg: null }, 'no change: nothing to check');
  addRow(w);
  changeimpact.open(w.ctx, 'D-014');
  assert.deepStrictEqual(changeimpact.isFresh(w.ctx), { ok: false, msg: 'Change D-014 is open and has no impact run. Run forgectl change impact.' });
  w.edit('spec', AC, AC_NEW);
  changeimpact.assess(w.ctx);
  assert.deepStrictEqual(changeimpact.isFresh(w.ctx), { ok: true, msg: null });
  w.edit('design', 'Deploy order: schema first, then the app.', 'Deploy order: the app first.');
  assert.deepStrictEqual(changeimpact.isFresh(w.ctx), {
    ok: false, msg: 'Change D-014 is open and documents changed after the last impact run. Run forgectl change impact.',
  });
  changeimpact.assess(w.ctx);
  assert.strictEqual(changeimpact.isFresh(w.ctx).ok, true);
});

test('changeimpact: status closes the change once, when every gate holds its approved text again', () => {
  const w = opened();
  w.edit('spec', AC, AC_NEW);
  let info = changeimpact.status(w.ctx);
  assert.deepStrictEqual([info.open, info.closedNow, info.fresh.ok, info.waiting], [true, false, false, [{ gate: 'spec', own: 'stale' }]]);
  changeimpact.assess(w.ctx);
  info = changeimpact.status(w.ctx);
  assert.deepStrictEqual([info.open, info.closedNow, info.fresh.ok], [true, false, true], 'not approved again: still open');
  w.approve('spec', 'spec');
  info = changeimpact.status(w.ctx);
  assert.deepStrictEqual([info.open, info.closedNow, info.change.state, info.change.reason], [false, true, 'closed', 'approved']);
  assert.strictEqual(changeimpact.status(w.ctx).closedNow, false);
  assert.deepStrictEqual(types(w, 'change.closed'), [{ id: 'D-014', reason: 'approved' }]);
});

test('changeimpact: revert restores the approved contract part and keeps the cards', () => {
  const w = approvedWorld();
  const before = w.read('plan');
  w.edit('plan', '| AC-002.1 | e2e | |', '| AC-002.1 | unit | |');
  w.edit('plan', '### T-003 Customer filter', '### T-003 Customer filter list');
  assert.deepStrictEqual(changeimpact.gateStates(w.ctx).find((item) => item.gate === 'plan'), { gate: 'plan', own: 'stale' });
  assert.deepStrictEqual(changeimpact.revert(w.ctx, 'plan.md'), { file: 'plan.md', gate: 'plan', part: 'contract' });
  assert.strictEqual(w.read('plan'), before.replace('### T-003 Customer filter', '### T-003 Customer filter list'));
  assert.strictEqual(changeimpact.gateStates(w.ctx).find((item) => item.gate === 'plan').own, 'approved');
  assert.deepStrictEqual(types(w, 'change.reverted'), [{ file: 'plan.md' }]);
});

test('changeimpact: revert keeps CRLF line ends of the cards and restores a whole spec.md', () => {
  const w = approvedWorld();
  const spec = w.read('spec');
  w.write('plan', w.read('plan').replace('| AC-002.1 | e2e | |', '| AC-002.1 | unit | |').replace(/\n/g, '\r\n'));
  changeimpact.revert(w.ctx, 'plan.md');
  assert.ok(w.read('plan').includes('\r\n### T-003 Customer filter\r\n'));
  assert.strictEqual(changeimpact.gateStates(w.ctx).find((item) => item.gate === 'plan').own, 'approved');
  w.edit('spec', AC, AC_NEW);
  assert.deepStrictEqual(changeimpact.revert(w.ctx, w.rel('spec')), { file: 'spec.md', gate: 'spec', part: 'whole' });
  assert.strictEqual(w.read('spec'), spec);
});

test('changeimpact: revert refuses a file without an approved copy and any other file', () => {
  const w = world();
  w.approve('spec', 'spec');
  assert.throws(() => changeimpact.revert(w.ctx, 'design.md'), { code: 'ECHANGE_NOCOPY', message: 'No approved copy of design.md.' });
  assert.strictEqual(codeOf(() => changeimpact.revert(w.ctx, 'decisions.md')), 'ECHANGE_FILE');
  assert.strictEqual(codeOf(() => changeimpact.revert(w.ctx, '../../README.md')), 'ECHANGE_FILE');
  assert.deepStrictEqual(types(w, 'change.reverted'), []);
});

test('changeimpact: tier S: one changed ID reaches every task of the plan part', () => {
  const w = world({ tier: 'S' });
  w.approve('spec', 'spec');
  w.edit('spec', '### Log\n', '### Log\n\n- D-014 rule decided 2026-12-07 change\n  Q: What changes? A: Round half even.\n  picked: free; basis: none; check: n/a; carrier: AC-001.1\n');
  changeimpact.open(w.ctx, 'D-014');
  w.edit('spec', 'then the VAT is 0.13.', 'then the VAT is 0.12.');
  const impact = changeimpact.assess(w.ctx).impact;
  assert.deepStrictEqual([impact.docs, impact.gates, impact.tasks, impact.milestones], [['spec.md'], ['spec'], [{ id: 'T-001', state: 'open', stale: false }], []]);
  assert.ok(impact.changed.includes('AC-001.1'));
});

test('changeimpact: a ctx without a feature has no change', () => {
  assert.strictEqual(changeimpact.current({ feature: null }), null);
  assert.strictEqual(changeimpact.isOpen(null), false);
  assert.strictEqual(codeOf(() => changeimpact.compute({ feature: null })), 'ENOFEATURE');
  assert.ok(docs.FEATURE);
});

test('changeimpact: a split coverage row with the same milestone and level changes no ID; a moved or re-levelled row does', () => {
  const w = opened();
  w.edit('plan', '| AC-001.1..2 | e2e | |', '| AC-001.1 | e2e | |\n| AC-001.2 | e2e | the tenant check |');
  let impact = changeimpact.compute(w.ctx);
  assert.deepStrictEqual([impact.changed, impact.tasks, impact.milestones], [[], [], []], 'splitting AC-001.1..2 marks no AC as changed');
  w.edit('plan', '| AC-001.2 | e2e | the tenant check |', '| AC-001.2 | unit | the tenant check |');
  impact = changeimpact.compute(w.ctx);
  assert.deepStrictEqual(impact.changed, ['AC-001.2'], 'a new level is a change');
});
