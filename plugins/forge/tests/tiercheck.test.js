'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const tiercheck = require('../scripts/lib/tiercheck');
const docs = require('./fixtures/04-design-plan-tiers/docs');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

function small(edit) {
  const w = world({ tier: 'S' });
  if (edit) edit(w);
  return w;
}

const TASK = '- [ ] T-001 Round per line (files: src/Reports/**, tests/Reports.Tests/**)';

test('tiercheck: a small change in one component keeps tier S', () => {
  const w = small();
  assert.deepStrictEqual(tiercheck.recheck(w.ctx), { tier: 'S', ok: true, reasons: [], suggest: null, message: 'tier S is right' });
  w.repo.write('src/Reports/ReportBuilder.cs', 'class ReportBuilder {}\n');
  w.repo.write('docs/inv-export/notes.sql.md', 'a document of the feature\n');
  assert.strictEqual(tiercheck.recheck(w.ctx).ok, true);
  assert.deepStrictEqual(tiercheck.changedFiles(w.ctx), ['src/Reports/ReportBuilder.cs'], 'the documents of the feature are not counted');
});

test('tiercheck: a migration glob in the plan part makes S red', () => {
  const w = small((s) => s.edit('spec', TASK, '- [ ] T-001 Round per line (files: src/Reports/**, src/Reports/Migrations/**)'));
  const result = tiercheck.recheck(w.ctx);
  assert.deepStrictEqual([result.ok, result.suggest, result.reasons], [false, 'M', [{ rule: 'migration', evidence: 'the plan part names src/Reports/Migrations/** (migration file)' }]]);
  assert.strictEqual(result.message, 'Tier S does not fit: the plan part names src/Reports/Migrations/** (migration file). Ask the user, then run forgectl change tier M.');
});

test('tiercheck: a changed manifest, migration or contract file makes S red, also when the plan part does not name it', () => {
  const w = small();
  w.repo.write('src/Reports/Reports.csproj', '<Project />\n');
  assert.deepStrictEqual(tiercheck.recheck(w.ctx).reasons, [{ rule: 'manifest', evidence: 'src/Reports/Reports.csproj changed (manifest file)' }]);
  w.repo.commit('manifest');
  assert.strictEqual(tiercheck.recheck(w.ctx).ok, false, 'a committed change since the base still counts');
  const given = tiercheck.recheck(w.ctx, { changedFiles: ['api/openapi.yaml', 'db/schema.sql', 'README.md'] });
  assert.deepStrictEqual(given.reasons.map((item) => item.rule), ['migration', 'contract']);
  assert.deepStrictEqual(tiercheck.recheck(w.ctx, { changedFiles: ['a.sql'], rules: {} }).reasons, [], 'no rule list: no rule fires');
});

test('tiercheck: a touched rule with the tag permissions makes S red', () => {
  const w = small((s) => s.edit('spec', '- BR-001 relied on', '- BR-001 relied on\n- BR-002 changed'));
  assert.deepStrictEqual(tiercheck.recheck(w.ctx).reasons, [{ rule: 'permissions', evidence: 'BR-002 has the tag permissions' }]);
});

test('tiercheck: 13 acceptance criteria make S red, 12 do not', () => {
  const acs = (n) => Array.from({ length: n }, (_, i) => `- AC-001.${i + 3}: Given a, when b, then c${i}.`).join('\n');
  const twelve = small((s) => s.edit('spec', '\n## Rule changes', acs(10) + '\n\n## Rule changes'));
  assert.strictEqual(tiercheck.recheck(twelve.ctx).ok, true);
  const thirteen = small((s) => s.edit('spec', '\n## Rule changes', acs(11) + '\n\n## Rule changes'));
  assert.deepStrictEqual(tiercheck.recheck(thirteen.ctx).reasons, [{ rule: 'size', evidence: '13 acceptance criteria (at most 12)' }]);
});

test('tiercheck: two component folders in the plan part make S red; test folders do not count', () => {
  const w = small((s) => s.edit('spec', TASK, '- [ ] T-001 Round per line (files: src/Reports/**, src/Billing/Rounding.cs, tests/Reports.Tests/**)'));
  assert.deepStrictEqual(tiercheck.recheck(w.ctx).reasons, [{ rule: 'components', evidence: 'the plan part names 2 component folders (src/Reports, src/Billing)' }]);
  assert.deepStrictEqual(['src/Api/**', 'src/Api/Handlers/X.cs', 'tests/Api.Tests/**', 'src/Api.Tests/**', 'lib/**', 'README.md', '**/*.cs', 'docs/a.md', 'web/app/x.ts']
    .map(tiercheck.componentOf), ['src/Api', 'src/Api', null, null, null, null, null, null, 'web']);
});

test('tiercheck: tier M is too big when the size rule of the plan fires; it suggests a split', () => {
  const w = world();
  assert.deepStrictEqual(tiercheck.recheck(w.ctx), { tier: 'M', ok: true, reasons: [], suggest: null, message: 'tier M is right' });
  const cards = Array.from({ length: 13 }, (_, i) => `### T-1${String(i).padStart(2, '0')} Extra\n- milestone: M2\n- enabling: T-003\n`).join('\n');
  w.write('plan', w.read('plan') + '\n' + cards);
  const big = tiercheck.recheck(w.ctx);
  assert.deepStrictEqual([big.ok, big.suggest, big.reasons[0].rule], [false, 'split', 'size']);
  assert.match(big.message, /^Tier M is too big: the plan has 2 milestones and 16 tasks \(limits: 4 and 15\)/);
  w.edit('plan', 'verify-minutes: 20', 'verify-minutes: 20\nsize-accepted: D-006');
  assert.match(tiercheck.recheck(w.ctx).message, /D-006 is not recorded by the user/);
  require('./helpers/store').recordDecision(w.ctx, 'D-006');
  assert.strictEqual(tiercheck.recheck(w.ctx).ok, true, 'a recorded decision accepts the size');
  const noPlan = world({ texts: { plan: null } });
  assert.strictEqual(tiercheck.recheck(noPlan.ctx).ok, true, 'no plan yet: nothing to judge');
  assert.throws(() => tiercheck.recheck({}), (err) => err.code === 'ENOFEATURE');
});

test('tiercheck: move S to M keeps the spec approval and locks code by the new gates', () => {
  const w = small();
  w.approve('spec', 'spec');
  assert.strictEqual(store.lockState(w.ctx).code, 'open', 'tier S with an approved spec: code is open');
  const moved = tiercheck.move(w.ctx, 'm');
  assert.deepStrictEqual([moved.ok, moved.msg], [true, 'Tier M now (from S). The gates design and plan are required and not approved: code is locked. Next: forgectl guide design.']);
  const control = store.control(w.ctx);
  assert.deepStrictEqual([control.tier, control.extra.movedFrom, Boolean(control.gates.spec.approved)], ['M', 'S', true]);
  assert.deepStrictEqual([store.lockState(w.ctx).code, store.lockState(w.ctx).gate], ['locked', 'design']);
  const raised = store.lastEvent(w.ctx, 'feature.raised');
  assert.deepStrictEqual(raised.data, { tier: 'M', from: 'S', reasons: [] });
  assert.strictEqual(w.ctx.feature.control.tier, 'M', 'the ctx is reloaded');
});

test('tiercheck: move refuses a lower tier, the same tier, tier L and an unknown tier; nothing is appended', () => {
  const w = world();
  const before = store.events(w.ctx, {}).length;
  assert.deepStrictEqual(tiercheck.move(w.ctx, 'S'), { ok: false, msg: 'A lower tier is not possible in a running feature. Approve the open gates, or pause and start again.' });
  assert.deepStrictEqual(tiercheck.move(w.ctx, 'M'), { ok: false, msg: 'The feature is tier M already.' });
  assert.deepStrictEqual(tiercheck.move(w.ctx, 'L'), { ok: false, msg: 'tier L for a running feature is later than 1.0. Split the plan: see forgectl guide plan, step 9.' });
  assert.deepStrictEqual(tiercheck.move(w.ctx, 'XL'), { ok: false, msg: 'Unknown tier "XL". Use: forgectl change tier M.' });
  assert.strictEqual(tiercheck.move(small().ctx, 'L').ok, false);
  assert.strictEqual(store.events(w.ctx, {}).length, before);
  assert.strictEqual(store.control(w.ctx).tier, 'M');
  assert.ok(docs.SPEC_S.includes('T-001'));
});
