'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { isolateGit, ctxFor } = require('./helpers/store');
const store = require('../scripts/lib/store');
const card = require('../scripts/lib/card');
const changeimpact = require('../scripts/lib/changeimpact');
const command = require('../scripts/commands/change');
const changeCard = require('../scripts/cards/change');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

const ROW = '- D-014 scope decided 2026-12-07 change\n  Q: What changes? A: The customer filter also takes a list.\n  picked: free; basis: none; check: n/a; carrier: AC-002.1\n';
const AC = '- AC-002.1: Given a customer filter, when the accountant exports, then the file holds only that customer.';
const AC_NEW = '- AC-002.1: Given a list of customers, when the accountant exports, then the file holds only these customers.';
const TEST_FILE = 'tests/Api.Tests/Ac_002_1_Tests.cs';
const USAGE = 'forgectl change: usage: forgectl change open <D-nnn> | impact | status | revert <spec.md|design.md|plan.md> | tier <M|L>';

/** A world whose ctx collects the printed lines: { ...world, lines, run(argv) -> { code, message, lines } }. */
function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const ctx = ctxFor(made.repo, { stream, origin: 'cli', command: 'change' });
  const run = (argv) => {
    lines.length = 0;
    ctx.reload();
    try {
      const code = command.run(ctx, argv);
      ctx.out.finish();
      return { code, message: null, lines: lines.slice() };
    } catch (err) {
      if (!Number.isInteger(err.exit)) throw err;
      return { code: err.exit, message: err.message, lines: lines.slice() };
    }
  };
  return Object.assign(made, { cli: ctx, run });
}

function approvedWorld() {
  const w = world();
  w.approve('spec', 'spec');
  w.approve('design', 'design');
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  w.write('decisions', w.read('decisions') + ROW);
  return w;
}

test('change: the module follows the command contract and a bad call is a usage refusal', () => {
  const w = approvedWorld();
  assert.deepStrictEqual([command.name, command.needs], ['change', { repo: true, feature: true, alive: 'armed' }]);
  for (const argv of [[], ['nosuch'], ['open'], ['open', 'D-014', 'x'], ['impact', 'x'], ['status', 'x'], ['revert'], ['tier']]) {
    assert.deepStrictEqual(w.run(argv), { code: 2, message: USAGE, lines: [] }, argv.join(' '));
  }
  assert.strictEqual(w.run(['open', 'export as XLSX']).code, 2);
  assert.strictEqual(w.run(['revert', 'decisions.md']).code, 2);
});

test('change open: prints the approved gates, the documents and the next command', () => {
  const w = approvedWorld();
  assert.deepStrictEqual(w.run(['open', 'D-014']), {
    code: 0,
    message: null,
    lines: [
      'change D-014: "Q: What changes? A: The customer filter also takes a list."',
      'approved gates: spec, design, plan',
      'you may edit now, from the top down: docs/inv-export/spec.md, docs/inv-export/design.md, docs/inv-export/plan.md',
      'Change only what the request needs. Edit the documents first: code locks as soon as an approved document differs from its approved text.',
      'next: forgectl change impact',
    ],
  });
  assert.deepStrictEqual(w.run(['open', 'D-014']), { code: 1, message: 'Change D-014 is still open. Finish it first: forgectl change status.', lines: [] });
});

test('change open: refusals for nothing approved and for a missing row', () => {
  const w = world();
  assert.deepStrictEqual(w.run(['open', 'D-014']), {
    code: 1, message: 'Nothing is approved yet. Edit the document and propose it. No change record is needed.', lines: [],
  });
  w.approve('spec', 'spec');
  assert.deepStrictEqual(w.run(['open', 'D-014']), {
    code: 1, message: 'D-014 is not a row of the decisions log with the origin "change". Add the row with the user\'s words first.', lines: [],
  });
  assert.strictEqual(w.run(['impact']).message, 'No change is open. The user starts one with /forge:change <text>.');
});

test('change impact: the list of documents, IDs, tasks, frozen tests, milestones and the order of the gates', () => {
  const w = approvedWorld();
  w.approve('m1', 'plan', w.rel('plan') + '#contract');
  w.run(['open', 'D-014']);
  store.append(w.ctx, 'task.red', { task: 'T-003', milestone: 2, tests: { [TEST_FILE]: 'sha256:' + 'a'.repeat(64) }, run: 'r1', failed: [], acs: ['AC-002.1'] });
  store.append(w.ctx, 'task.green', { task: 'T-003', verdict: 'pass', ok: true, tree: 'tree-1', run: 'r2' });
  store.append(w.ctx, 'task.committed', { task: 'T-003', commit: 'abc1234', tree: 'tree-1' });
  w.edit('spec', AC, AC_NEW + '\n- AC-002.3: Given two filters, when the accountant exports, then both count.');
  w.edit('plan', '| AC-002.1 | e2e | |', '| AC-002.1 | integration | |');
  assert.deepStrictEqual(w.run(['impact']).lines, [
    'change D-014: "Q: What changes? A: The customer filter also takes a list."',
    'documents changed: spec.md (gate spec), plan.md contract (gate plan)',
    'IDs changed: AC-002.1; added: AC-002.3; removed: none',
    'tasks affected: T-003 (done, evidence now out of date); new coverage row and task needed for AC-002.3',
    `test to rewrite: ${TEST_FILE}`,
    'milestones affected: M2 (open)',
    'rebuild after the approvals: verify.md, test-guide.md#M2, http/m2.http',
    'approve again, in this order: forgectl propose spec, then forgectl propose plan',
    'before forgectl propose plan: write the coverage row and the task of AC-002.3 in plan.md, commit it, run forgectl change impact again',
    'Each proposal shows only the delta. Stop after each one: the user types the line that propose prints.',
  ]);
  w.edit('plan', '| AC-001.1..2 | e2e | |', '| AC-001.1..2 | integration | |');
  const again = w.run(['impact']).lines;
  assert.ok(again.includes('milestones affected: M1 (approved: verify it again), M2 (open)'), again.join('\n'));
});

test('change impact: a test that is frozen now gets the reopen command; a reopened test is not listed', () => {
  const w = approvedWorld();
  w.approve('m1', 'plan', w.rel('plan') + '#contract');
  w.run(['open', 'D-014']);
  store.append(w.ctx, 'task.red', { task: 'T-003', milestone: 2, tests: { [TEST_FILE]: 'sha256:' + 'a'.repeat(64) }, run: 'r1', failed: [], acs: ['AC-002.1'] });
  w.edit('spec', AC, AC_NEW);
  const line = `test to rewrite (frozen): ${TEST_FILE}  -> forgectl task reopen-test ${TEST_FILE} --reason "change D-014"`;
  assert.ok(w.run(['impact']).lines.includes(line));
  assert.ok(/--reason "([^"]*)"/.exec(line)[1].length >= 10, 'task reopen-test refuses a reason under 10 characters');
  const guide = require('node:fs').readFileSync(path.join(__dirname, '..', 'guides', 'change.md'), 'utf8');
  assert.ok(guide.includes('forgectl task reopen-test <file> --reason "change D-nnn: <why>"'));
  assert.doesNotMatch(guide, /--reason "D-nnn"/);
  store.append(w.ctx, 'test.reopened', { task: 'T-003', file: TEST_FILE, reason: 'D-014 changes the filter' });
  assert.strictEqual(w.run(['impact']).lines.some((text) => text.startsWith('test to rewrite')), false);
});

test('change impact: an empty change is closed and says so', () => {
  const w = approvedWorld();
  w.run(['open', 'D-014']);
  assert.deepStrictEqual(w.run(['impact']).lines, ['Change D-014 is empty: all documents equal their approved text.', 'Task cards below the marker of plan.md need no change and no new approval: edit them and commit.', 'change: closed', 'next: forgectl next']);
  assert.deepStrictEqual(w.run(['status']).lines, ['change D-014: closed (empty)', 'next: forgectl next']);
});

test('change status: none, open with the closed gates, then closed after the approval', () => {
  const w = approvedWorld();
  assert.deepStrictEqual(w.run(['status']).lines, ['change: none', 'An approved document changes only with /forge:change <text>.']);
  w.run(['open', 'D-014']);
  w.edit('spec', AC, AC_NEW);
  assert.deepStrictEqual(w.run(['status']).lines, [
    'change D-014: "Q: What changes? A: The customer filter also takes a list."',
    `state: open since ${w.cli.now().toISOString().slice(0, 10)}`,
    'gates closed by a changed document: spec (changed after approval)',
    'Change D-014 is open and has no impact run. Run forgectl change impact.',
    'next: forgectl change impact',
  ]);
  w.run(['impact']);
  assert.strictEqual(w.run(['status']).lines.pop(), 'next: forgectl propose spec');
  w.approve('spec', 'spec');
  assert.deepStrictEqual(w.run(['status']).lines, ['change D-014: closed (every gate holds its approved text again)', 'next: forgectl next']);
  assert.deepStrictEqual(w.run(['status']).lines, ['change D-014: closed (approved)', 'next: forgectl next']);
});

test('change revert: restores the approved contract part and keeps the cards', () => {
  const w = approvedWorld();
  const before = w.read('plan');
  w.edit('plan', '| AC-002.1 | e2e | |', '| AC-002.1 | unit | |');
  w.edit('plan', '### T-003 Customer filter', '### T-003 Customer filter list');
  assert.deepStrictEqual(w.run(['revert', 'plan.md']).lines, [
    'reverted: docs/inv-export/plan.md holds the text approved at gate plan again: the contract part above the marker (the task cards stay)',
    'next: forgectl status',
  ]);
  assert.strictEqual(w.read('plan'), before.replace('### T-003 Customer filter', '### T-003 Customer filter list'));
  w.cli.reload();
  assert.strictEqual(w.cli.state().lock.code, 'open');
});

test('change revert: a file without an approved copy is refused', () => {
  const w = world();
  w.approve('spec', 'spec');
  assert.deepStrictEqual(w.run(['revert', 'design.md']), { code: 1, message: 'No approved copy of design.md.', lines: [] });
});

test('change: tier M from S keeps the spec approval and locks code (computed state)', () => {
  const w = world({ tier: 'S' });
  w.approve('spec', 'spec');
  w.cli.reload();
  assert.strictEqual(w.cli.state().lock.code, 'open');
  const result = w.run(['tier', 'm']);
  assert.deepStrictEqual([result.code, result.lines.length], [0, 1]);
  assert.match(result.lines[0], /^Tier M now \(from S\)\. The gates design and plan are required and not approved: code is locked\./);
  w.cli.reload();
  const control = w.cli.feature.control;
  assert.deepStrictEqual([control.tier, control.extra.movedFrom, Boolean(control.gates.spec.approved)], ['M', 'S', true]);
  const lock = w.cli.state().lock;
  assert.deepStrictEqual([lock.code, lock.gate], ['locked', 'design']);
  assert.deepStrictEqual(store.events(w.cli, { type: 'feature.raised' }).map((event) => [event.data.tier, event.data.from]), [['M', 'S']]);
});

test('change: tier S from M is refused, tier L too', () => {
  const w = world();
  assert.deepStrictEqual(w.run(['tier', 'S']), {
    code: 1, message: 'A lower tier is not possible in a running feature. Approve the open gates, or pause and start again.', lines: [],
  });
  assert.deepStrictEqual(w.run(['tier', 'L']), {
    code: 1, message: 'tier L for a running feature is later than 1.0. Split the plan: see forgectl guide plan, step 9.', lines: [],
  });
  w.cli.reload();
  assert.strictEqual(w.cli.feature.control.tier, 'M');
  assert.deepStrictEqual(store.events(w.cli, { type: 'feature.raised' }), []);
});

test('cards/change: no line without an open change; the status and next lines name the next command', () => {
  const w = approvedWorld();
  assert.deepStrictEqual([changeCard.name, changeCard.status(w.cli), changeCard.next(w.cli), changeCard.status({ feature: null })], ['change', [], [], []]);
  w.run(['open', 'D-014']);
  assert.deepStrictEqual(changeCard.status(w.cli), ['change: D-014 open -> forgectl change impact']);
  w.edit('spec', AC, AC_NEW);
  w.run(['impact']);
  assert.deepStrictEqual(changeCard.status(w.cli), ['change: D-014 open -> forgectl change status']);
  assert.deepStrictEqual(changeCard.next(w.cli), [
    'Change D-014 is open: "Q: What changes? A: The customer filter also takes a list."',
    'Finish it first: forgectl change status. Guide: forgectl guide change',
  ]);
  assert.ok(card.extraLines(w.cli, 'status').includes('change: D-014 open -> forgectl change status'), 'card.js loads the module');
  assert.ok(card.statusLines(w.cli).some((line) => line.startsWith('change: D-014 open')), 'forgectl status shows the open change');
  assert.strictEqual(path.basename(changeimpact.file(w.cli)), 'change.json');
  w.approve('spec', 'spec');
  w.run(['status']);
  assert.deepStrictEqual([changeCard.status(w.cli), changeCard.next(w.cli)], [[], []], 'a closed change gives no line');
});

test('guides/small.md: the docs and the domain file are committed with one docs commit before propose spec', () => {
  const guide = require('node:fs').readFileSync(path.join(__dirname, '..', 'guides', 'small.md'), 'utf8');
  const step = guide.split('\n').find((line) => line.startsWith('4. Commit `spec.md` and the domain file'));
  assert.ok(step && step.includes('one docs commit'), step);
  assert.ok(step.indexOf('one docs commit') < step.indexOf('forgectl propose spec'));
  assert.ok(step.indexOf('forgectl propose spec') < step.indexOf('/forge:approve spec'));
});

test('guides/small.md: the finish step names test-guide.md and its section Final', () => {
  const guide = require('node:fs').readFileSync(path.join(__dirname, '..', 'guides', 'small.md'), 'utf8');
  const step = guide.split('\n').find((line) => line.startsWith('7. After the last task: finish'));
  assert.ok(step.includes('`test-guide.md` from `templates/test-guide.md` (section `## Final`)'), step);
  assert.ok(step.indexOf('test-guide.md') < step.indexOf('forgectl propose finish'));
});
