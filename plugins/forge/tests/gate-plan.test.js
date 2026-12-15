'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit, ctxFor } = require('./helpers/store');
const store = require('../scripts/lib/store');
const baseline = require('../scripts/lib/baseline');
const changeimpact = require('../scripts/lib/changeimpact');
const plandoc = require('../scripts/lib/plandoc');
const propose = require('../scripts/commands/propose');
const gate = require('../scripts/gates/plan');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

const NEEDS_BASELINE = 'Gate plan needs a baseline for this verify block. Run forgectl baseline run.';
const ROW = '- D-014 scope decided 2026-12-07 change\n  Q: What changes? A: The filter takes a list.\n  picked: free; basis: none; check: n/a; carrier: AC-002.1\n';

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

/** Store a baseline record that fits the verify block of the plan now. */
function writeBaseline(w, fields) {
  baseline.write(w.ctx, Object.assign({
    kind: 'run', status: 'ok', baseSha: w.ctx.feature.control.base.sha, commands: ['./dev test'],
    verifyHash: baseline.verifyHash(plandoc.verifyBlock(w.read('plan'))), runs: 2, total: 412, passed: 411,
    failed: ['OrderTests.Rounds_half_up'], skipped: [], flaky: [], mutates: [], level: 'partial', cannotRun: ['Legacy.Web.Tests'],
    durationMs: [10, 10], warnings: 0, reason: null,
  }, fields));
}

/** A world with spec and design approved and a good baseline. */
function ready(options) {
  const w = world(options);
  w.approve('spec', 'spec');
  w.approve('design', 'design');
  writeBaseline(w);
  return w;
}

async function runLints(ctx) {
  const out = {};
  for (const lint of gate.lints(ctx)) out[lint.name] = await lint.run();
  return out;
}

test('gate plan: the module has the gate shape and names the contract part of plan.md', () => {
  const w = world();
  for (const key of ['documents', 'lints', 'summary', 'canApprove']) assert.strictEqual(typeof gate[key], 'function', key);
  assert.deepStrictEqual(gate.documents(w.ctx), [{ path: 'docs/inv-export/plan.md', part: 'contract' }]);
  assert.deepStrictEqual(gate.lints(w.ctx).map((lint) => lint.name), ['change', 'committed', 'plan', 'tier', 'baseline', 'signals']);
});

test('gate plan: the good documents with a baseline pass every lint', async () => {
  const w = ready();
  const ok = { ok: true, lines: [] };
  assert.deepStrictEqual(await runLints(w.ctx), { change: ok, committed: ok, plan: ok, tier: ok, baseline: ok, signals: ok });
});

test('gate plan: a missing AC row is red with the rule ID; a missing plan.md too', async () => {
  const w = ready();
  w.edit('plan', '| AC-002.1 | e2e | |\n', '');
  const result = (await runLints(w.ctx)).plan;
  assert.strictEqual(result.ok, false);
  assert.ok(result.lines.includes('plan lint P4: AC-002.1 has no coverage row'), result.lines.join('\n'));
  fs.rmSync(path.join(w.repo.top, ...w.rel('plan').split('/')));
  const missing = (await runLints(w.ctx)).plan;
  assert.strictEqual(missing.ok, false);
  assert.match(missing.lines[0], /^plan lint P1: docs\/inv-export\/plan\.md does not exist/);
});

test('gate plan: the lint committed is red for an edited plan.md, cards included', async () => {
  const w = ready();
  w.edit('plan', '### T-003 Customer filter', '### T-003 Customer filter list');
  assert.strictEqual((await runLints(w.ctx)).committed.ok, false);
  w.repo.commit('docs: plan');
  assert.strictEqual((await runLints(w.ctx)).committed.ok, true);
});

test('gate plan: the lint baseline is red without a baseline, after a changed verify block and for a red baseline', async () => {
  const w = world();
  assert.deepStrictEqual((await runLints(w.ctx)).baseline, { ok: false, lines: [`${NEEDS_BASELINE} (no baseline is recorded)`] });
  writeBaseline(w);
  assert.strictEqual((await runLints(w.ctx)).baseline.ok, true);
  w.edit('plan', 'task: ./dev test', 'task: ./dev test --fast');
  assert.deepStrictEqual((await runLints(w.ctx)).baseline, { ok: false, lines: [`${NEEDS_BASELINE} (the verify block changed after the baseline run)`] });
  writeBaseline(w, { status: 'red', reason: 'no tests ran' });
  assert.deepStrictEqual((await runLints(w.ctx)).baseline, {
    ok: false, lines: ['The baseline is red: no tests ran. Fix the verify block and run it again.'],
  });
});

test('gate plan: the lint tier is red for a plan that is too big', async () => {
  const w = ready();
  const more = [3, 4, 5].map((n) => `### M${n} Slice ${n}\n- demo: via http: GET /x${n} returns a file (http/m${n}.http)\n\n| Covers | Level | Note |\n|---|---|---|\n`).join('\n');
  w.edit('plan', '## Gap table', more + '\n## Gap table');
  const result = (await runLints(w.ctx)).tier;
  assert.strictEqual(result.ok, false);
  assert.match(result.lines[0], /^Tier M is too big: the plan has 5 milestones/);
});

test('gate plan: the lint change is red while an open change has no fresh impact run', async () => {
  const w = ready();
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  w.write('decisions', w.read('decisions') + ROW);
  changeimpact.open(w.ctx, 'D-014');
  assert.strictEqual((await runLints(w.ctx)).change.ok, false);
  w.edit('plan', '| AC-002.1 | e2e | |', '| AC-002.1 | integration | |');
  changeimpact.assess(w.ctx);
  assert.strictEqual((await runLints(w.ctx)).change.ok, true);
});

test('gate plan: canApprove refuses on a missing design approval and on a missing, stale or red baseline', () => {
  const w = world();
  w.approve('spec', 'spec');
  writeBaseline(w);
  assert.deepStrictEqual(gate.canApprove(w.ctx), { ok: false, reason: 'Gate plan needs the approved gate design first.' });
  w.approve('design', 'design');
  assert.deepStrictEqual(gate.canApprove(w.ctx), { ok: true, reason: '', extras: { milestones: 2 } });
  fs.rmSync(baseline.file(w.ctx));
  assert.deepStrictEqual(gate.canApprove(w.ctx), { ok: false, reason: `${NEEDS_BASELINE} (no baseline is recorded)` });
  writeBaseline(w, { baseSha: '0'.repeat(40) });
  assert.deepStrictEqual(gate.canApprove(w.ctx), { ok: false, reason: `${NEEDS_BASELINE} (the base commit changed after the baseline run)` });
  writeBaseline(w);
  w.edit('plan', 'final: ./dev verify', 'final: ./dev verify --all');
  assert.deepStrictEqual(gate.canApprove(w.ctx), { ok: false, reason: `${NEEDS_BASELINE} (the verify block changed after the baseline run)` });
  writeBaseline(w, { status: 'red', reason: 'command changes tracked files: use its check form' });
  assert.deepStrictEqual(gate.canApprove(w.ctx), {
    ok: false, reason: 'The baseline is red: command changes tracked files: use its check form. Fix the verify block and run it again.',
  });
});

test('note 45: canApprove runs the lints of the gate again; a red plan lint after the proposal refuses', () => {
  const w = ready();
  assert.strictEqual(gate.canApprove(w.ctx).ok, true);
  w.edit('plan', '| AC-002.1 | e2e | |', '');
  writeBaseline(w);
  const can = gate.canApprove(w.ctx);
  assert.strictEqual(can.ok, false);
  assert.match(can.reason, /plan lint P4: AC-002.1 has no coverage row/);
});

test('gate plan: an empty baseline of a new product is accepted', () => {
  const w = world();
  w.approve('spec', 'spec');
  w.approve('design', 'design');
  baseline.write(w.ctx, baseline.emptyRecord(w.ctx.feature.control.base.sha));
  assert.strictEqual(gate.canApprove(w.ctx).ok, true);
  assert.ok(gate.summary(w.ctx).extra.includes('baseline: empty (new product, nothing to run yet)'));
  assert.deepStrictEqual(gate.summary(w.ctx).notVerified, []);
});

test('gate plan: the summary shows milestones, coverage, verify, baseline, plan check and what is weakened', () => {
  const w = ready();
  store.append(w.ctx, 'note.added', { text: 'plan-check: 5 findings, 4 fixed, 1 asked (D-012)' });
  const s = gate.summary(w.ctx);
  assert.deepStrictEqual(s.what, [
    'plan.md contract part: marker at line 55',
    'milestones: M1 Export CSV (2), M2 Customer filter (1). 3 tasks, 2 full cards',
    'coverage: 4 AC, 1 AB, 0 FL, 1 S. manual: AC-002.2 (needs a real printer). nv: none',
  ]);
  assert.deepStrictEqual(s.extra, [
    'verify: task "./dev test", milestone "./dev verify", final "./dev verify"; results TestResults/**/*.trx',
    'protected files: 2 globs.  budgets: 6 tasks and 1500 lines per milestone',
    'gap table: launcher -> touched parts only; old routes -> not verified',
    'baseline: 412 tests, 1 failed at baseline (OrderTests.Rounds_half_up), level partial',
    'plan check: 5 findings, 4 fixed, 1 asked (D-012).  tier check: M is right',
  ]);
  assert.deepStrictEqual(s.weakened, ['gap old routes: not verified', 'AC-002.2: manual (needs a real printer)']);
  assert.deepStrictEqual(s.notVerified, [
    'baseline level partial: cannot run Legacy.Web.Tests',
    '1 test failed at the baseline and stays excluded: OrderTests.Rounds_half_up',
  ]);
  assert.deepStrictEqual([s.veto, s.sourcesNotChecked], [[], []]);
  assert.ok(s.what.length + s.extra.length <= 23);
});

test('gate plan: after an approval the summary lists the changed cards', () => {
  const w = ready();
  assert.ok(!gate.summary(w.ctx).extra.some((line) => line.startsWith('cards changed')));
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  assert.strictEqual(gate.summary(w.ctx).extra.pop(), 'cards changed: none');
  w.edit('plan', '### T-003 Customer filter', '### T-003 Customer filter list');
  assert.strictEqual(gate.summary(w.ctx).extra.pop(), 'cards changed: T-003');
  assert.strictEqual(gate.summary(w.ctx).extra.some((line) => line === 'plan check: no note recorded.  tier check: M is right'), true);
});

test('gate plan: a re-proposal says that the baseline is from the first plan approval; a newer run has no label', () => {
  const w = ready();
  writeBaseline(w, { total: 0, passed: 0, failed: [], level: 'full', cannotRun: [] });
  const counts = 'baseline: 0 tests, 0 failed, level full';
  assert.ok(gate.summary(w.ctx).extra.includes(counts), 'first proposal: no label');
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  const label = 'baseline at first plan approval (not run again): 0 tests, 0 failed, level full';
  assert.ok(gate.summary(w.ctx).extra.includes(label), gate.summary(w.ctx).extra.join('\n'));
  w.approve('plan', 'plan', w.rel('plan') + '#contract');
  assert.ok(gate.summary(w.ctx).extra.includes(label), 'still the run of the first approval');
  const record = baseline.read(w.ctx);
  fs.writeFileSync(baseline.file(w.ctx), JSON.stringify(Object.assign(record, { total: 72, passed: 72, at: new Date(Date.now() + 60000).toISOString() })));
  assert.ok(gate.summary(w.ctx).extra.includes('baseline: 72 tests, 0 failed, level full'), 'a run after the last approval');
});

test('gate plan: with UI the lint ui runs the plan check of the handoff; a CLI product needs no tap line', async () => {
  const w = ready();
  assert.strictEqual(gate.lints(w.ctx).some((lint) => lint.name === 'ui'), false);
  store.append(w.ctx, 'gate.approved', { gate: 'spec', hashes: w.ctx.feature.control.gates.spec.approved.hashes, tree: null, ui: true });
  w.ctx.reload();
  const lint = gate.lints(w.ctx).find((item) => item.name === 'ui');
  assert.ok(lint, 'the lint ui is in the list');
  const result = await lint.run();
  assert.strictEqual(result.ok, false, 'no ui map: the check is red, it does not throw');
  assert.match(result.lines[0], /^ui lint: /);
  const service = ready();
  service.edit('plan', 'tap: http://localhost:4318\nmonitor-ui: http://localhost:18888\n', '');
  assert.deepStrictEqual((await runLints(service.ctx)).signals, { ok: false, lines: ['signals lint: the verify block has no "tap:" line', 'signals lint: the verify block has no "monitor-ui:" line'] });
  const cli = ready({ extra: { productKind: 'cli' } });
  cli.edit('plan', 'tap: http://localhost:4318\nmonitor-ui: http://localhost:18888\n', '');
  assert.deepStrictEqual((await runLints(cli.ctx)).signals, { ok: true, lines: [] });
});

test('gate plan: forgectl propose plan prints the proposal and says that it unlocks code', async () => {
  const w = ready();
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const ctx = ctxFor(w.repo, { stream, origin: 'cli', command: 'propose' });
  assert.strictEqual(await propose.runWith(ctx, ['plan'], { load: () => gate }), 0);
  ctx.out.finish();
  assert.match(lines[0], /^PROPOSAL plan {2}feature inv-export {2}tier M/);
  for (const wanted of [
    'What it is: plan.md contract part: marker at line 55',
    '  milestones: M1 Export CSV (2), M2 Customer filter (1). 3 tasks, 2 full cards',
    'baseline: 412 tests, 1 failed at baseline (OrderTests.Rounds_half_up), level partial',
    'Weakened: gap old routes: not verified; AC-002.2: manual (needs a real printer)',
    'Changed outside docs: none',
    lines.find((line) => /^To approve, the user types alone on one line: {2}\/forge:approve plan [0-9a-f]{6}$/.test(line)),
  ]) assert.ok(lines.includes(wanted), wanted + '\n' + lines.join('\n'));
  assert.ok(lines.length <= 40);
  const proposed = store.lastEvent(ctx, 'gate.proposed').data;
  assert.deepStrictEqual(Object.keys(proposed.hashes), ['docs/inv-export/plan.md#contract']);
  assert.strictEqual(proposed.hashes['docs/inv-export/plan.md#contract'], plandoc.contractHash(w.read('plan')));
});

test('gate plan: forgectl propose plan is refused without a baseline', async () => {
  const w = world();
  w.approve('spec', 'spec');
  w.approve('design', 'design');
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const ctx = ctxFor(w.repo, { stream, origin: 'cli', command: 'propose' });
  assert.strictEqual(await propose.runWith(ctx, ['plan'], { load: () => gate }), 1);
  ctx.out.finish();
  assert.match(lines.join('\n'), /REFUSED P06: lint failed: baseline\./);
  assert.strictEqual(store.lastEvent(ctx, 'gate.proposed', (event) => event.data.gate === 'plan'), null);
});

test('gate plan: ui/product.json is a document of the gate; an edit after the approval makes the plan stale and locks code', async () => {
  const w = ready();
  const product = 'docs/inv-export/ui/product.json';
  w.repo.write(product, JSON.stringify({ v: 1, tokens: 'src/web/forge-tokens.css', copy: null, roots: ['src/web'] }));
  assert.deepStrictEqual(gate.documents(w.ctx), [{ path: 'docs/inv-export/plan.md', part: 'contract' }, { path: product }]);
  assert.match((await runLints(w.ctx)).committed.lines.join('\n'), /product\.json/, 'an uncommitted product.json is red');
  w.repo.commit('docs');
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const ctx = ctxFor(w.repo, { stream, origin: 'cli', command: 'propose' });
  assert.strictEqual(await propose.runWith(ctx, ['plan'], { load: () => gate }), 0, lines.join('\n'));
  ctx.out.finish();
  const proposed = store.lastEvent(ctx, 'gate.proposed').data;
  assert.deepStrictEqual(Object.keys(proposed.hashes), ['docs/inv-export/plan.md#contract', product]);
  require('./helpers/store').approveFixture(w.ctx, 'plan', Object.keys(proposed.hashes));
  w.ctx.reload();
  const lock = () => require('../scripts/lib/state').lock(w.ctx.feature.control, require('../scripts/lib/live').hashesFor(w.repo.top, w.ctx.feature.control)).code;
  assert.strictEqual(lock(), 'open');
  w.repo.write(product, JSON.stringify({ v: 1, tokens: 'src/web/forge-tokens.css', copy: null, roots: ['nowhere'] }));
  assert.strictEqual(lock(), 'locked', 'a changed product.json locks code');
});

test('gate plan: the summary warns when cards of two milestones name one rule', () => {
  const w = ready();
  assert.ok(!gate.summary(w.ctx).extra.some((line) => line.startsWith('rule ')), 'both cards of BR-001 are in M1');
  w.edit('plan', '### T-003 Customer filter\n- milestone: M2\n', '### T-003 Customer filter\n- milestone: M2\n- rules: BR-001\n');
  assert.ok(gate.summary(w.ctx).extra.includes('rule BR-001 is named by cards of M1 to M2: at M1 its rows without a test wait for M2. Name the row IDs in the tests of the milestone that proves them.'), gate.summary(w.ctx).extra.join('\n'));
});
