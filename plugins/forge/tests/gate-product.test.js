'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit, ctxFor } = require('./helpers/store');
const store = require('../scripts/lib/store');
const propose = require('../scripts/commands/propose');
const gate = require('../scripts/gates/product');
const program = require('../scripts/lib/program');
const { makeProgram } = require('./fixtures/04-program/world');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

const asWritten = { check: (rows) => rows.map((row) => ({ here: row.here })) };
const ONLY = 'Gate product exists only for a program (tier L).';

function world(options) {
  const made = makeProgram(options);
  worlds.push(made);
  return made;
}

async function runLints(ctx, options) {
  const out = {};
  for (const lint of gate.lints(ctx, options || asWritten)) out[lint.name] = await lint.run();
  return out;
}

test('gate product: the module has the gate shape and names the three documents as a whole', () => {
  const w = world();
  for (const key of ['documents', 'lints', 'summary', 'canApprove', 'onApproved']) assert.strictEqual(typeof gate[key], 'function', key);
  assert.deepStrictEqual(gate.documents(w.ctx), [
    { path: 'docs/billing/product.md' }, { path: 'docs/billing/architecture.md' }, { path: 'docs/billing/roadmap.md' },
  ]);
  assert.deepStrictEqual(gate.lints(w.ctx).map((lint) => lint.name), ['change', 'committed', 'program', 'architecture']);
  assert.deepStrictEqual(store.gatesFor({ kind: 'program', tier: 'L', ui: false }), ['product']);
});

test('gate product: the good documents pass every lint', async () => {
  const ok = { ok: true, lines: [] };
  assert.deepStrictEqual(await runLints(world().ctx), { change: ok, committed: ok, program: ok, architecture: ok });
});

test('gate product: a roadmap problem is red, with the rule ID in the line', async () => {
  const w = world();
  w.edit('roadmap', 'later: R-004', 'later: none');
  const result = (await runLints(w.ctx)).program;
  assert.strictEqual(result.ok, false);
  assert.match(result.lines[0], /^program lint L2: R-004: no item covers it/);
});

test('gate product: architecture.md is linted with the profile architecture', async () => {
  const w = world();
  w.edit('architecture', '| D-006 | storage of an export |', '| D-008 | storage of an export |');
  const costly = (await runLints(w.ctx)).architecture;
  assert.strictEqual(costly.ok, false);
  assert.match(costly.lines[0], /^architecture lint D3: DS-02: D-008 is not answered by the user/);
  const tools = (await runLints(w.ctx, { check: (rows) => rows.map(() => ({ here: false, found: 'not found' })) })).architecture;
  assert.ok(tools.lines.some((line) => /^architecture lint D6: DS-11 node/.test(line)), tools.lines.join('\n'));
  const extra = world();
  extra.write('architecture', extra.read('architecture') + '\n## DS-03 Data model and data changes\n\nn/a: none\n');
  assert.strictEqual((await runLints(extra.ctx)).architecture.lines.some((line) => /DS-12|DS-04|DS-09/.test(line)), false, 'the design-only sections are not asked for');
  fs.rmSync(path.join(w.repo.top, 'docs', 'billing', 'architecture.md'));
  const missing = await runLints(w.ctx);
  assert.match(missing.architecture.lines[0], /^architecture lint D1: architecture\.md does not exist/);
  assert.match(missing.program.lines[0], /^program lint L1: architecture\.md does not exist/);
});

test('gate product: the lint committed is red for a document that differs from HEAD', async () => {
  const w = world();
  w.edit('product', 'No tax filing.', 'No tax filing at all.');
  assert.deepStrictEqual((await runLints(w.ctx)).committed, {
    ok: false, lines: ['docs/billing/product.md is not committed. Make one docs commit with explicit paths, then propose again.'],
  });
});

test('gate product: the summary has the lines of the proposal', () => {
  const summary = gate.summary(world().ctx);
  assert.deepStrictEqual(summary.what, ['product: docs/billing/product.md, architecture.md, roadmap.md']);
  assert.deepStrictEqual(summary.extra, [
    'roadmap: F-00 Platform (M), F-01 Invoices (M), F-02 Export (S), F-03 Dunning (M); later: R-004',
    'requirements: 3 of 4 in an item, 1 marked later',
    'can run in parallel after F-00: F-01 and F-03; F-02 and F-03 (no dependency path, no shared hot area)',
    'branch model: integration branch main (D-011)',
    'costly decisions (your answers): D-006 storage of an export = SQL table',
  ]);
  assert.deepStrictEqual(summary.notVerified, ['playwright chromium is not on this machine (optional)']);
  assert.deepStrictEqual(summary.veto, ['D-008 file name pattern = export-<date>.csv (undo: 1 line)']);
  assert.deepStrictEqual([summary.weakened, summary.sourcesNotChecked], [[], []]);
});

test('gate product: the summary of the host model and of an empty roadmap', () => {
  const w = world();
  w.edit('roadmap', 'branch model: integration (D-011)', 'branch model: host (D-011)');
  assert.strictEqual(gate.summary(w.ctx).extra[3], 'branch model: host, features start from main (D-011)');
  w.write('roadmap', '# Roadmap: Billing\n');
  assert.deepStrictEqual(gate.summary(w.ctx).extra.slice(0, 4), [
    'roadmap: no item',
    'requirements: 0 of 4 in an item, 0 marked later, 4 in no item',
    'can run in parallel: none (every item is linked by a dependency or a hot area)',
    'branch model: not decided',
  ]);
});

test('gate product: only a program has it', async () => {
  assert.deepStrictEqual(gate.canApprove(world().ctx), { ok: true, reason: '' });
  const plain = makeWorld();
  worlds.push(plain);
  assert.deepStrictEqual(gate.canApprove(plain.ctx), { ok: false, reason: ONLY });
  assert.deepStrictEqual(await runLints(plain.ctx), { program: { ok: false, lines: [ONLY] } });
  assert.deepStrictEqual(gate.summary(plain.ctx).what, [ONLY]);
});

test('gate product: the approval stores the branch model in the program record, once', () => {
  const w = world();
  w.approve();
  gate.onApproved(w.ctx, {});
  w.ctx.reload();
  const extra = w.ctx.feature.control.extra;
  assert.deepStrictEqual([extra.branchModel, extra.baseBranch], ['integration', 'main']);
  const seq = store.lastEvent(w.ctx, 'feature.updated').seq;
  gate.onApproved(w.ctx, {});
  assert.strictEqual(store.lastEvent(w.ctx, 'feature.updated').seq, seq, 'no second event for the same model');
  assert.deepStrictEqual(program.baseOf(program.programOf(w.ctx), null), { model: 'integration', baseBranch: 'main' });
});

test('gate design: the approval of a feature of a program stores the hashes of the program documents (rule D10)', () => {
  const design = require('../scripts/gates/design');
  const designdoc = require('../scripts/lib/designdoc');
  const w = world();
  w.approve();
  const own = w.feature('F-01', '2026-12-07-invoices');
  design.onApproved(own);
  own.reload();
  const stored = own.feature.control.extra.programHashes;
  assert.deepStrictEqual(stored, program.programHashes(own));
  assert.match(stored.product, /^sha256:[0-9a-f]{64}$/);
  assert.match(stored.architecture, /^sha256:[0-9a-f]{64}$/);
  w.repo.write('docs/billing/architecture.md', w.repo.read('docs/billing/architecture.md') + '\nOne more line.\n');
  w.repo.commit('docs: architecture');
  w.repo.write('docs/2026-12-07-invoices/design.md', '# Design\n');
  const d10 = designdoc.lintDesign(own, { check: () => [] }).filter((item) => item.id === 'D10');
  assert.strictEqual(d10.length, 1);
  assert.match(d10[0].msg, /^architecture\.md of the program changed after its approval/);
  const plain = makeWorld();
  worlds.push(plain);
  design.onApproved(plain.ctx);
  plain.ctx.reload();
  assert.strictEqual((plain.ctx.feature.control.extra || {}).programHashes, undefined, 'a feature without a program stores nothing');
});

test('gate product: propose prints the proposal within 40 lines; a red lint refuses it', async () => {
  const w = world();
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const ctx = ctxFor(w.repo, { stream, origin: 'cli', command: 'propose' });
  const load = () => Object.assign({}, gate, { lints: (c) => gate.lints(c, asWritten) });
  assert.strictEqual(await propose.runWith(ctx, ['product'], { load }), 0, lines.join('\n'));
  ctx.out.finish();
  assert.match(lines[0], /^PROPOSAL product/);
  for (const wanted of [
    'What it is: product: docs/billing/product.md, architecture.md, roadmap.md',
    'requirements: 3 of 4 in an item, 1 marked later',
    'branch model: integration branch main (D-011)',
    lines.find((line) => /^To approve, the user types alone on one line: {2}\/forge:approve product [0-9a-f]{6}$/.test(line)),
  ]) assert.ok(lines.includes(wanted), wanted + '\n' + lines.join('\n'));
  assert.ok(lines.length <= 40);
  assert.deepStrictEqual(store.lastEvent(ctx, 'gate.proposed').data.lintSet, ['change', 'committed', 'program', 'architecture']);
  assert.deepStrictEqual(Object.keys(store.lastEvent(ctx, 'gate.proposed').data.hashes).sort(), [
    'docs/billing/architecture.md', 'docs/billing/product.md', 'docs/billing/roadmap.md',
  ]);
  w.edit('roadmap', '| R-003 | F-00 |', '| R-003 | F-00, F-07 |');
  w.repo.commit('docs: roadmap');
  lines.length = 0;
  ctx.reload();
  assert.strictEqual(await propose.runWith(ctx, ['product'], { load }), 1);
  ctx.out.finish();
  assert.match(lines.join('\n'), /REFUSED P06: lint failed: program\./);
});
