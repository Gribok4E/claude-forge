'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWorld, kitGreen, flowsGreen, FLOWS_KEY, UI, screen, store } = require('./fixtures/10-frontend-track/flow-world');
const gate = require('../scripts/gates/ui-flows');
const feedback = require('../scripts/lib/ui-feedback');
const handoff = require('../scripts/lib/ui-handoff');

const names = (red) => red.map((item) => item.name);

function settle(w) {
  w.gen();
  handoff.handoff(w.ctx);
  w.commit();
  w.checked('flows');
}

test('gate-ui-flows: module contract and documents', (t) => {
  const w = makeWorld(t);
  const docs = gate.documents(w.ctx);
  assert.strictEqual(docs[0].part, 'ui-flows');
  assert.strictEqual(docs[0].key, FLOWS_KEY);
  assert.strictEqual(docs[0].hash, w.hash('ui-flows'));
  assert.deepStrictEqual(docs[0].files, ['kit/requests.json', 'map.json', 'screens/SC-012-invoice-list.html', 'screens/SC-014-invoice-edit.html'].map((file) => UI + file));
  assert.deepStrictEqual(names(gate.lints(w.ctx)), ['change', 'committed', 'map', 'flows', 'fresh', 'count', 'pending', 'kit-base', 'review', 'findings', 'must', 'business', 'handoff']);
});

test('gate-ui-flows: needs ui-kit', (t) => {
  const w = kitGreen(makeWorld(t));
  assert.deepStrictEqual(gate.canApprove(w.ctx), { ok: false, reason: 'Gate ui-flows needs the approved gates spec and ui-kit first.' });
});

test('gate-ui-flows: green', (t) => {
  const w = flowsGreen(makeWorld(t));
  assert.deepStrictEqual(w.red(gate), []);
  const verdict = gate.canApprove(w.ctx);
  assert.strictEqual(verdict.ok, true);
  assert.strictEqual(verdict.extras.designHash, w.hash('ui-flows'));
  assert.strictEqual(verdict.extras.cells, 3);
  assert.deepStrictEqual(verdict.extras.kitAdditions, []);
  assert.deepStrictEqual(Object.keys(verdict.extras.usedKit), ['button']);
  assert.deepStrictEqual(verdict.extras.seen, { opened: 0, total: 3 });
  assert.strictEqual(verdict.extras.weakened, 0);
});

test('gate-ui-flows: pending kit', (t) => {
  const w = flowsGreen(makeWorld(t));
  w.repo.write(UI + 'screens/SC-014-invoice-edit.html', screen('SC-014', 'Edit invoice').replace('<p ', '<div class="kit-timeline" data-kit-pending></div>\n<p '));
  w.repo.write(UI + 'kit/requests.json', JSON.stringify([{ name: 'timeline', class: 'kit-timeline', by: 'cluster invoices', screens: ['SC-014'], why: 'status history', state: 'open' }]));
  settle(w);
  const red = w.red(gate);
  assert.deepStrictEqual(names(red), ['pending']);
  assert.deepStrictEqual(red[0].result.lines, ['screens/SC-014-invoice-edit.html: 1 data-kit-pending left', 'kit request "timeline" is open, not done']);
  w.repo.write(UI + 'screens/SC-014-invoice-edit.html', screen('SC-014', 'Edit invoice').replace('<p ', '<div class="kit-timeline"></div>\n<p '));
  w.repo.write(UI + 'kit/requests.json', JSON.stringify([{ name: 'timeline', state: 'done' }]));
  w.repo.write(UI + 'kit/additions/timeline.css', '.kit-timeline { gap: var(--space-2); }\n');
  w.repo.write(UI + 'kit/additions/timeline.html', '<section data-kit="timeline.default.default"><div class="kit-timeline"></div></section>\n');
  settle(w);
  assert.deepStrictEqual(w.red(gate), [], 'an addition moves only the hash of ui-flows');
  assert.deepStrictEqual(gate.canApprove(w.ctx).extras.kitAdditions, ['timeline']);
  assert.ok(gate.summary(w.ctx).what.includes('Kit additions: timeline.'));
});

test('gate-ui-flows: kit base changed', (t) => {
  const w = flowsGreen(makeWorld(t));
  w.repo.write(UI + 'kit/components/button.css', '.kit-button { color: var(--color-text); }\n');
  settle(w);
  w.ctx.reload();
  const red = w.red(gate);
  assert.deepStrictEqual(names(red), ['kit-base']);
  assert.strictEqual(red[0].result.lines[0], 'an approved kit file changed. New parts belong in kit/additions/. To change the approved kit the user types: /forge:change "<what>".');
});

test('gate-ui-flows: count mismatch', (t) => {
  const w = flowsGreen(makeWorld(t));
  w.checked('flows', { cells: 2 });
  let red = w.red(gate);
  assert.deepStrictEqual(names(red), ['count']);
  assert.match(red[0].result.lines[0], /the cell counts differ: map 3, cells.json 3, checked 2, review page not counted/);
  w.checked('flows');
  fs.mkdirSync(path.join(w.control, 'rounds', '1'), { recursive: true });
  fs.writeFileSync(path.join(w.control, 'rounds', '1', 'manifest.json'), JSON.stringify({ round: 1, cells: 1, files: {} }));
  red = w.red(gate);
  assert.match(red[0].result.lines[0], /review page 1/);
  fs.writeFileSync(path.join(w.control, 'rounds', '1', 'manifest.json'), JSON.stringify({ round: 1, cells: 3, files: {} }));
  assert.deepStrictEqual(w.red(gate), []);
});

test('gate-ui-flows: stale handoff and open business conflict', (t) => {
  const w = flowsGreen(makeWorld(t));
  fs.appendFileSync(path.join(w.ui, 'handoff', 'trace.md'), 'hand edit\n');
  w.sent([{ n: 1, cell: 'SC-012?state=default', kind: 'business', weight: 'should', text: 'Our business works differently: invoices are never deleted' }]);
  feedback.importFrom(w.ctx);
  const red = w.red(gate);
  assert.deepStrictEqual(names(red), ['committed', 'business', 'handoff']);
  assert.match(red[1].result.lines[0], /open business conflict FD-001/);
  assert.match(red[2].result.lines[0], /stale or hand-edited: handoff\/trace.md. Run: forgectl ui gen --handoff/);
});

test('gate-ui-flows: map cut in Weakened', (t) => {
  const w = flowsGreen(makeWorld(t));
  assert.ok(gate.summary(w.ctx).what.includes('Map: equal to the list you confirmed at ui-kit, or only grown.'));
  w.setMap((map) => {
    map.flows = map.flows.filter((flow) => flow.id !== 'FL-002');
    map.screens[0].states.empty = 'n/a: not needed';
  });
  settle(w);
  const summary = gate.summary(w.ctx);
  assert.ok(summary.weakened.includes('map cut since ui-kit: flow FL-002 removed'));
  assert.ok(summary.weakened.includes('map cut since ui-kit: SC-012 state empty changed from designed to n/a'));
  assert.ok(summary.what.includes('Map: 2 cuts since ui-kit (see Weakened).'));
  assert.strictEqual(summary.what[0], 'Browser checks: run on Chrome 158');
  assert.deepStrictEqual(summary.extra, summary.what.slice(3));
  assert.match(summary.extra[summary.extra.length - 1], /^You opened \d+ of \d+ cells; /);
  assert.strictEqual(gate.canApprove(w.ctx).extras.weakened, 2);
  w.setMap((map) => { map.screens.push({ id: 'SC-016', name: 'history', kind: 'screen', roles: ['clerk'], traits: [], states: {} }); });
  assert.strictEqual(gate.summary(w.ctx).weakened.length, 2, 'a grown map is not a cut');
});

test('gate-ui-flows: withdrawn comment in Weakened', (t) => {
  const w = flowsGreen(makeWorld(t));
  w.sent([{ n: 1, cell: 'SC-014?state=default', anchor: 'total', kind: 'content', weight: 'must', text: 'Total must show the currency' }]);
  feedback.importFrom(w.ctx);
  assert.deepStrictEqual(names(w.red(gate)), ['must']);
  feedback.withdraw(w.ctx, 'FD-001', 'the user said: the column head shows EUR');
  assert.deepStrictEqual(w.red(gate), []);
  const summary = gate.summary(w.ctx);
  assert.deepStrictEqual(summary.weakened, ['must comment FD-001 withdrawn (via claude): "Total must show the currency" - the user said: the column head shows EUR']);
  w.repo.write(UI + 'deviations.json', JSON.stringify([{ id: 'DV-01', component: 'table', property: 'padding-left', delta: '+4px', cells: 30, milestone: 1, accepted: 'm1' }]));
  assert.ok(gate.summary(w.ctx).weakened.includes('accepted deviation DV-01: table padding-left +4px (30 cells)'));
});

test('gate-ui-flows: onApproved writes the handoff and closes the track', (t) => {
  const w = flowsGreen(makeWorld(t));
  w.repo.write(UI + 'kit/looks/a.tokens.json', '{}\n');
  const added = [];
  w.ctx.uiDeps.created = { add(ctx, entry) { added.push(entry); return { id: 'c1' }; } };
  fs.rmSync(path.join(w.ui, 'handoff'), { recursive: true });
  gate.onApproved(w.ctx, {});
  assert.deepStrictEqual(added, [{ kind: 'tracked', ref: path.join(w.ui, 'kit', 'looks'), scope: 'feature' }]);
  assert.doesNotThrow(() => require('../scripts/lib/created').add(w.ctx, added[0]), 'the entry is valid for the real created.add');
  assert.ok(fs.existsSync(path.join(w.ui, 'handoff', 'e2e.md')));
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.generated').data, { form: 'handoff', files: 5, cells: 3 });
  assert.strictEqual(store.control(w.ctx).extra.ui.step, 'done');
  w.ctx.uiDeps.created = { add() { throw new Error('unknown kind'); } };
  assert.doesNotThrow(() => gate.onApproved(w.ctx, {}));
});

test('gate-ui-flows: stopServer stops the real review server with its cookie', async (t) => {
  const w = makeWorld(t);
  const server = require('../scripts/ui-server');
  assert.strictEqual(gate.stopServer(w.ctx), false, 'no server record');
  let stopped = null;
  const app = server.createServer({ root: w.ui, stateDir: w.control, round: 1, gate: 'ui-flows', onStop: (reason) => { stopped = reason; } });
  try {
    await app.listen();
  } catch (err) {
    return t.skip('cannot bind a loopback port here: ' + err.code);
  }
  assert.strictEqual(gate.stopServer(w.ctx), true);
  for (let i = 0; i < 100 && stopped === null; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.strictEqual(stopped, 'asked');
  assert.strictEqual(gate.stopServer(w.ctx), false, 'a stopped server gets no second request');
  return undefined;
});
