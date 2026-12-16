'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWorld, kitGreen, KIT_KEY, UI, screen, store } = require('./fixtures/10-frontend-track/flow-world');
const gate = require('../scripts/gates/ui-kit');

const MUST = { n: 1, cell: 'SC-014?state=default', anchor: 'total', kind: 'content', weight: 'must', text: 'Total must show the currency' };

function summaryLines(summary) {
  return summary.what.concat(summary.sourcesNotChecked, summary.weakened, summary.notVerified, summary.veto);
}

test('gate-ui-kit: module contract and documents', (t) => {
  const w = makeWorld(t);
  for (const name of ['documents', 'lints', 'summary', 'canApprove', 'onApproved']) assert.strictEqual(typeof gate[name], 'function', name);
  const docs = gate.documents(w.ctx);
  assert.strictEqual(docs.length, 1);
  assert.strictEqual(docs[0].path, UI);
  assert.strictEqual(docs[0].part, 'ui-kit');
  assert.strictEqual(docs[0].key, KIT_KEY);
  assert.strictEqual(docs[0].hash, w.hash('ui-kit'));
  assert.deepStrictEqual(docs[0].files, ['brief.md', 'formats.json', 'kit/components/button.css', 'kit/components/button.html', 'kit/kit.json'].map((file) => UI + file));
  assert.strictEqual(require('../scripts/lib/live').hashKey(w.repo.top, docs[0].key), docs[0].hash, 'the key hashes to the same value through the hasher');
  assert.deepStrictEqual(gate.lints(w.ctx).map((lint) => lint.name), ['change', 'committed', 'kit', 'fresh', 'map', 'pilot', 'look', 'review', 'findings', 'must', 'craft']);
});

test('gate-ui-kit: green', (t) => {
  const w = kitGreen(makeWorld(t));
  assert.deepStrictEqual(w.red(gate), []);
  const verdict = gate.canApprove(w.ctx);
  assert.strictEqual(verdict.ok, true);
  assert.strictEqual(verdict.reason, '');
});

test('gate-ui-kit: extras', (t) => {
  const w = kitGreen(makeWorld(t));
  fs.mkdirSync(w.control, { recursive: true });
  fs.writeFileSync(path.join(w.control, 'seen.json'), JSON.stringify({ round: 1, opened: ['SC-012?state=default&role=clerk'], acceptedRest: true }));
  const extras = gate.canApprove(w.ctx).extras;
  assert.strictEqual(extras.look, 'b');
  assert.match(extras.mapHash, /^sha256:[0-9a-f]{64}$/);
  assert.deepStrictEqual(extras.inventory, { screens: 2, flows: 2, top: 1, cells: 3 });
  assert.deepStrictEqual(extras.seen, { opened: 1, total: 3 });
  assert.deepStrictEqual(extras.notRun, []);
  fs.rmSync(path.join(w.control, 'seen.json'));
  assert.strictEqual(gate.canApprove(w.ctx).ok, true, 'the seen record is never a condition');
});

test('gate-ui-kit: needs the gate spec', (t) => {
  const w = kitGreen(makeWorld(t));
  w.repo.write('docs/inv/spec.md', '# Spec\n\nchanged after the approval\n');
  w.ctx.reload();
  assert.deepStrictEqual(gate.canApprove(w.ctx), { ok: false, reason: 'Gate ui-kit needs the approved gate spec first.' });
});

test('gate-ui-kit: open must', (t) => {
  const w = kitGreen(makeWorld(t));
  w.sent([MUST]);
  require('../scripts/lib/ui-feedback').importFrom(w.ctx);
  const red = w.red(gate);
  assert.deepStrictEqual(red.map((item) => item.name), ['must']);
  assert.match(red[0].result.lines[0], /open must comment FD-001: SC-014\?state=default "Total must show the currency"/);
  const verdict = gate.canApprove(w.ctx);
  assert.strictEqual(verdict.ok, false);
  assert.strictEqual(verdict.reason, 'red checks: must. Run: forgectl propose ui-kit');
});

test('gate-ui-kit: red kit', (t) => {
  const w = kitGreen(makeWorld(t));
  w.lint.kit = [{ rule: 'L04', file: 'kit/components/button.css', line: 1, msg: 'raw colour #fff' }];
  let red = w.red(gate);
  assert.deepStrictEqual(red.map((item) => item.name), ['kit']);
  assert.strictEqual(red[0].result.lines[0], 'L04 kit/components/button.css:1 raw colour #fff');
  w.lint.kit = [];
  w.checked('kit', { ok: false, problems: 3 });
  assert.match(w.red(gate)[0].result.lines[0], /the last check was red \(3 problems\)/);
  w.checked('kit');
  assert.deepStrictEqual(w.red(gate), []);
  w.repo.write(UI + 'kit/components/button.css', '.kit-button { color: var(--color-text); }\n');
  w.gen();
  w.commit();
  red = w.red(gate);
  assert.deepStrictEqual(red.map((item) => item.name), ['kit']);
  assert.match(red[0].result.lines[0], /the files changed after the last check. Run: forgectl ui check --kit/);
});

test('gate-ui-kit: a missing check module is red, never a pass', (t) => {
  const w = kitGreen(makeWorld(t));
  w.ctx.uiDeps['ui-lint'] = null;
  w.ctx.uiDeps['ui-tokens'] = null;
  const red = w.red(gate);
  assert.deepStrictEqual(red.map((item) => item.name), ['kit', 'map', 'pilot', 'craft']);
  for (const item of red) assert.match(item.result.lines[0], /not run \(.* is not in this plugin copy\)/);
});

test('gate-ui-kit: mix without review', (t) => {
  const w = kitGreen(makeWorld(t));
  w.pick({ mix: { radius: 'a' }, tweaks: 1, round: 2 });
  const red = w.red(gate);
  assert.deepStrictEqual(red.map((item) => item.name), ['look']);
  assert.match(red[0].result.lines[0], /mixed or tweaked the look and no review ran/);
  w.ctx.append('ui.findings-checked', { round: 2, raised: 0, kept: 0, dropped: 0, canaryMissed: 0 });
  assert.deepStrictEqual(w.red(gate), []);
});

test('gate-ui-kit: no look picked, uncommitted files, stale generated file, open call, craft, blocker', (t) => {
  const w = makeWorld(t);
  w.gen();
  w.reviewed();
  w.commit();
  w.checked('kit');
  assert.deepStrictEqual(w.red(gate).map((item) => item.name), ['look']);
  w.pick();
  fs.appendFileSync(path.join(w.ui, 'flows.md'), 'hand edit\n');
  let red = w.red(gate);
  assert.deepStrictEqual(red.map((item) => item.name), ['committed', 'fresh']);
  assert.match(red[1].result.lines[0], /stale or hand-edited: flows.md. Run: forgectl ui gen/);
  w.gen();
  w.setMap((map) => { map.calls = [{ id: 3, q: 'Can two clerks edit one invoice at once?', recommended: 'yes', answer: null }]; });
  w.craft = { spaceSteps: 8, typeSteps: 7, radiusValues: 4, offScale: [{ file: 'kit/components/button.css', line: 3, value: '7px' }] };
  w.gen();
  w.commit();
  red = w.red(gate);
  assert.deepStrictEqual(red.map((item) => item.name), ['map', 'craft']);
  assert.match(red[0].result.lines[0], /1 judgement call of the map has no answer/);
  assert.deepStrictEqual(red[1].result.lines, [
    'craft: 1 spacing value off the token scale (limit 0); first: kit/components/button.css:3 7px',
    'craft: 7 type steps in use (limit 6)',
    'craft: 4 radius values (limit 3)',
  ]);
  w.setMap((map) => { map.calls[0].answer = 'yes'; });
  w.craft = null;
  w.gen();
  w.commit();
  const round = path.join(w.ui, 'review', 'round-1');
  fs.mkdirSync(round, { recursive: true });
  const hash = require('../scripts/lib/ui-packet').cellHash(w.ctx, 'SC-014?state=default&role=clerk');
  fs.writeFileSync(path.join(round, 'findings.json'), JSON.stringify({ round: 1, findings: [{ severity: 'blocker', cell: 'SC-014?state=default&role=clerk', anchor: 'total', problem: 'The total shows no currency', cellHash: hash }] }));
  red = w.red(gate);
  assert.deepStrictEqual(red.map((item) => item.name), ['findings']);
  assert.match(red[0].result.lines[0], /open blocker: SC-014\?state=default&role=clerk#total The total shows no currency/);
});

test('gate-ui-kit: summary size, browser line is line 1, map line', (t) => {
  const w = kitGreen(makeWorld(t));
  let summary = gate.summary(w.ctx);
  assert.strictEqual(summary.what[0], 'Browser checks: run on Chrome 158');
  assert.ok(summary.what.includes('Map: 2 screens, 2 flows (1 top), 3 cells. Your approval also confirms this list.'));
  assert.ok(summary.what.includes('Look: b.'));
  assert.strictEqual(summary.what[summary.what.length - 1], 'You opened 0 of 3 cells; 3 accepted on script evidence (page record, not proof).');
  assert.deepStrictEqual(summary.extra, summary.what.slice(3), 'propose prints 3 lines of "what" and then "extra"');
  assert.deepStrictEqual(summary.extra, ['Look: b.', 'You opened 0 of 3 cells; 3 accepted on script evidence (page record, not proof).']);
  assert.ok(summary.notVerified.includes('the logo is a placeholder'));
  w.checked('kit', { browser: null, notRun: ['browser checks B01-B12: no Chrome-family browser found'] });
  summary = gate.summary(w.ctx);
  assert.strictEqual(summary.what[0], 'Browser checks: NOT RUN (browser checks B01-B12: no Chrome-family browser found). Only source rules passed.');
  assert.ok(summary.notVerified.includes('not run: browser checks B01-B12: no Chrome-family browser found'));
  w.setMap((map) => { map.widgets = Array.from({ length: 40 }, (v, i) => ({ id: 'grid-' + i, screen: 'SC-012', notes: 'virtual scroll', proven: false })); });
  for (let i = 0; i < 30; i += 1) w.ctx.append('ui.prompt-flagged', { agent: 'forge:ui-reviewer', chars: 900 });
  w.sent(Array.from({ length: 25 }, (v, i) => Object.assign({}, MUST, { n: i + 1, text: 'Comment number ' + i })));
  const feedback = require('../scripts/lib/ui-feedback');
  feedback.importFrom(w.ctx);
  for (const item of feedback.load(w.ctx).comments) feedback.withdraw(w.ctx, item.fd, 'the user said so');
  summary = gate.summary(w.ctx);
  assert.ok(summaryLines(summary).length <= 34, `summary has ${summaryLines(summary).length} lines`);
  assert.ok(summary.weakened.some((line) => /must comment FD-001 withdrawn \(via claude\): "Comment number 0" - the user said so/.test(line)));
  assert.ok(summary.weakened.some((line) => /^\.\.\. and \d+ more$/.test(line)));
  assert.strictEqual(summary.what[0].startsWith('Browser checks:'), true);
});

test('gate-ui-kit: onApproved pins the map', (t) => {
  const w = kitGreen(makeWorld(t));
  gate.onApproved(w.ctx, {});
  const pinned = JSON.parse(fs.readFileSync(path.join(w.ctx.feature.dir, 'approved', 'ui-kit', 'map-inventory.json'), 'utf8'));
  assert.deepStrictEqual(pinned.counts, { screens: 2, flows: 2, top: 1, cells: 3 });
  assert.deepStrictEqual(pinned.inventory.flows[0], { id: 'FL-001', top: true, role: 'clerk', steps: ['SC-012?state=default'] });
  const event = store.lastEvent(w.ctx, 'ui.map-pinned');
  assert.deepStrictEqual(event.data, { mapHash: pinned.mapHash, screens: 2, flows: 2, top: 1, cells: 3 });
  const ui = store.control(w.ctx).extra.ui;
  assert.strictEqual(ui.gate, 'ui-flows');
  assert.strictEqual(ui.mapHash, pinned.mapHash);
  assert.strictEqual(ui.mode, 'M', 'the other keys of the ui record stay');
  assert.ok(fs.existsSync(path.join(w.ui, 'kit', 'additions')));
  assert.strictEqual(typeof screen, 'function');
});
