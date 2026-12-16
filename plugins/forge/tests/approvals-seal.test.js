'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const propose = require('../scripts/commands/propose');
const approve = require('../scripts/typed/approve');
const store = require('../scripts/lib/store');
const live = require('../scripts/lib/live');
const world = require('./fixtures/02/typed/world');

const made = [];
const TEMP = fs.realpathSync(fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge seal tmp ')));
for (const key of ['TMPDIR', 'TEMP', 'TMP']) process.env[key] = TEMP;
test.after(() => {
  for (const item of made) item.cleanup();
  fs.rmSync(TEMP, { recursive: true, force: true, maxRetries: 5 });
});

function build(options) {
  const w = world.build(options);
  made.push(w);
  return w;
}

async function run(w, argv, mods) {
  const { ctx, lines } = w.cli();
  const all = mods || world.modules();
  const code = await propose.runWith(ctx, argv, { load: (kind) => all[kind] || null });
  ctx.out.finish();
  return { code, lines, ctx };
}

function idOf(r) {
  const found = / \/forge:approve [a-z0-9-]+ ([0-9a-f]{6})$/.exec(r.lines[r.lines.length - 1]);
  assert.ok(found, r.lines.join('\n'));
  return found[1];
}

async function typed(w, words, mods) {
  w.typed.reload();
  const all = mods || world.modules();
  return approve.run(w.typed, words, { ticket: { prompt_id: 'p-test' }, load: (kind) => all[kind] || null, loadLib: () => null });
}

async function pass(w, gate) {
  const r = await run(w, [gate]);
  assert.strictEqual(r.code, 0, r.lines.join('\n'));
  const result = await typed(w, [gate, idOf(r)]);
  assert.strictEqual(result.ok, true, JSON.stringify(result));
}

function forgeProposal(w, data) {
  const { ctx } = w.cli('note');
  store.append(ctx, 'gate.proposed', data);
}

test('BK-021: a hand-written gate.proposed line without spec.md does not bind the approval', async () => {
  const w = build({ tier: 'S' });
  assert.strictEqual((await run(w, ['spec'])).code, 0);
  forgeProposal(w, { gate: 'spec', hashes: { 'docs/domain.md': live.hashKey(w.top, 'docs/domain.md') }, tree: null, lintSet: [], weakenedKeys: ['W-forged-1'] });
  const result = await typed(w, ['spec']);
  assert.deepStrictEqual([result.ok, result.code], [false, 'T04']);
  assert.strictEqual(result.text, 'the proposal of gate spec does not list its documents as they are now. Nothing was approved. Claude runs: forgectl propose spec again.');
  assert.strictEqual(w.events('gate.approved').length, 0);
});

test('BK-021: weakened keys and the lint set of a hand-written proposal line do not reach the approval', async () => {
  const w = build({ tier: 'S' });
  assert.strictEqual((await run(w, ['spec'])).code, 0);
  const shown = w.events('gate.proposed').pop().data;
  forgeProposal(w, { gate: 'spec', hashes: shown.hashes, tree: shown.tree, lintSet: ['forged'], weakenedKeys: ['W-forged-1'] });
  const result = await typed(w, ['spec', propose.lib.proposalId(shown.hashes, [])]);
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  const data = w.events('gate.approved').pop().data;
  assert.deepStrictEqual(data.hashes, { 'docs/feat/spec.md': live.hashKey(w.top, 'docs/feat/spec.md') });
  assert.deepStrictEqual(data.lintSet, ['trace']);
  assert.ok(!('weakenedKeys' in data), JSON.stringify(data));
});

test('BK-075: the typed id binds the approval to the proposal the user saw', async () => {
  const w = build();
  const first = await run(w, ['spec']);
  assert.strictEqual(first.code, 0);
  const seen = idOf(first);
  fs.appendFileSync(path.join(w.top, 'docs', 'feat', 'spec.md'), '\n## Non-goals\nNo PDF.\n');
  const second = await run(w, ['spec']);
  assert.match(second.lines[0], /proposal 2 for this gate, replaces proposal 1/);
  const latest = idOf(second);
  assert.notStrictEqual(latest, seen);
  const old = await typed(w, ['spec', seen]);
  assert.deepStrictEqual([old.ok, old.code], [false, 'T04']);
  assert.strictEqual(old.text, `proposal ${seen} is not the latest proposal of gate spec: the documents changed after it was shown to you. Nothing was approved. Claude runs: forgectl propose spec again.`);
  assert.strictEqual(w.events('gate.approved').length, 0);
  const upper = await typed(w, ['spec', latest.toUpperCase()]);
  assert.strictEqual(upper.ok, true, JSON.stringify(upper));
});

test('BK-075: with no id nothing is approved and the full line is printed; a word that is no id is refused', async () => {
  const w = build();
  assert.strictEqual((await run(w, ['spec'])).code, 0);
  fs.appendFileSync(path.join(w.top, 'docs', 'feat', 'spec.md'), '\nmore\n');
  const second = await run(w, ['spec']);
  const result = await typed(w, ['spec']);
  assert.deepStrictEqual([result.ok, result.code], [false, 'T17']);
  assert.strictEqual(result.text, `the id of the proposal is missing. Nothing was approved. This is proposal 2. It replaced proposal 1: read it first. Type alone on one line: /forge:approve spec ${idOf(second)}`);
  assert.strictEqual(w.events('gate.approved').length, 0);
  assert.strictEqual(approve.precheck(['design', 'design']).code, 'T10');
  assert.strictEqual(approve.precheck(['design', 'abc12']).code, 'T10');
  assert.strictEqual(approve.precheck(['design', 'abc123', 'abc123']).code, 'T10');
  assert.strictEqual(approve.precheck(['design', 'abc123']), null);
});

test('BK-043: a proposal made before an earlier gate was approved again is void', async () => {
  const w = build();
  await pass(w, 'spec');
  const design = await run(w, ['design']);
  assert.strictEqual(design.code, 0, design.lines.join('\n'));
  fs.appendFileSync(path.join(w.top, 'docs', 'feat', 'spec.md'), '\n## R-003 third rule\nThe export has a footer.\n');
  await pass(w, 'spec');
  const old = await typed(w, ['design', idOf(design)]);
  assert.deepStrictEqual([old.ok, old.code], [false, 'T04']);
  assert.strictEqual(old.text, 'gate spec was approved again after this proposal was shown to you. Nothing was approved. Claude runs: forgectl propose design again.');
  const bare = await typed(w, ['design']);
  assert.deepStrictEqual([bare.ok, bare.code], [false, 'T04']);
  await pass(w, 'design');
  assert.ok(w.typed.feature.control.gates.design.approved);
});
