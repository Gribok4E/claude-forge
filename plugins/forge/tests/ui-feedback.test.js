'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture } = require('./helpers/store');
const store = require('../scripts/lib/store');
const feedback = require('../scripts/lib/ui-feedback');

const UI = 'docs/inv/ui/';
const EDIT = 'screens/SC-014-invoice-edit.html';
const page = (total) => `<!doctype html>\n<html lang="en-GB">\n<body data-screen="SC-014">\n<h1 data-ui="title">Edit invoice</h1>\n<p data-ui="total">${total}</p>\n</body>\n</html>\n`;

function world(t) {
  const repo = makeRepo();
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo, { feature: 'inv', ui: true });
  repo.write(UI + EDIT, page('Total 119.00'));
  repo.write(UI + 'screens/SC-012-invoice-list.html', page('List'));
  repo.write(UI + 'cells.json', JSON.stringify({ cells: [
    { id: 'SC-014?state=default', file: EDIT, kind: 'screen', flows: ['FL-001'], top: true },
    { id: 'SC-012?state=default', file: 'screens/SC-012-invoice-list.html', kind: 'screen', flows: ['FL-001'], top: true },
  ] }));
  ctx.uiDeps = { 'ui-hash': null, 'ui-map': null, findings: null };
  const control = path.join(ctx.feature.dir, 'ui');
  const sent = (comments, extra) => {
    fs.mkdirSync(control, { recursive: true });
    fs.writeFileSync(path.join(control, 'feedback.json'), JSON.stringify(Object.assign({ round: 1, sent: true, comments }, extra)));
  };
  return { repo, ctx, control, sent };
}

const MUST = { n: 1, cell: 'SC-014?state=default', target: 'element', anchor: 'total', kind: 'content', scope: 'cell', weight: 'must', text: 'Total must show the currency' };

test('ui-feedback: import page', (t) => {
  const w = world(t);
  assert.throws(() => feedback.importFrom(w.ctx), /the page has no sent comments yet/);
  w.sent([MUST, { n: 2, cell: 'SC-012?state=default', kind: 'question', weight: 'should', text: 'Why is the list sorted by date?' }], { pick: { look: 'b', mix: { radius: 'a' }, tweaks: { 'space.scale': 0.9 } } });
  const result = feedback.importFrom(w.ctx);
  assert.strictEqual(result.added, 2);
  assert.strictEqual(result.must, 1);
  assert.strictEqual(result.via, 'page');
  const stored = feedback.load(w.ctx);
  assert.deepStrictEqual(stored.comments.map((item) => item.fd), ['FD-001', 'FD-002']);
  assert.match(stored.comments[0].cellHashAtComment, /^sha256:/);
  assert.strictEqual(stored.comments[0].state, 'open');
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.feedback-imported').data, { round: 1, comments: 2, must: 1, via: 'page' });
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.look-picked').data, { look: 'b', mix: { radius: 'a' }, tweaks: 1, round: 1 });
  assert.strictEqual(store.control(w.ctx).extra.ui.look, 'b');
  assert.strictEqual(feedback.importFrom(w.ctx).added, 0, 'a second import adds nothing');
  assert.strictEqual(store.events(w.ctx, { type: 'ui.look-picked' }).length, 1, 'the same pick is recorded once');
  assert.strictEqual(feedback.openMust(w.ctx), 1);
  const open = feedback.list(w.ctx);
  assert.strictEqual(open[0].weight, 'must');
  assert.strictEqual(open[0].url, 'docs/inv/ui/screens/SC-014-invoice-edit.html?state=default');
});

test('ui-feedback: import pasted block', (t) => {
  const w = world(t);
  w.repo.write(UI + 'review/inbox.txt', 'Copy feedback\n-----\n' + JSON.stringify({ round: 1, comments: [MUST] }) + '\n-----\n');
  const result = feedback.importFrom(w.ctx);
  assert.strictEqual(result.added, 1);
  assert.strictEqual(result.via, 'paste');
  assert.strictEqual(feedback.load(w.ctx).comments[0].via, 'paste');
  w.repo.write(UI + 'review/inbox.txt', 'just words, no block');
  assert.throws(() => feedback.importFrom(w.ctx), /not a feedback block/);
  assert.throws(() => feedback.importFrom(w.ctx, 'missing.txt'), /cannot read missing.txt/);
});

test('ui-feedback: the FD id comes from the findings module when it exists', (t) => {
  const w = world(t);
  const calls = [];
  w.ctx.uiDeps.findings = { add(ctx, finding, options) { calls.push({ finding, options }); return { id: 'FD-031', duplicateOf: null }; } };
  w.sent([MUST]);
  feedback.importFrom(w.ctx);
  assert.strictEqual(feedback.load(w.ctx).comments[0].fd, 'FD-031');
  assert.strictEqual(calls[0].options.source, 'human');
  assert.ok(calls[0].finding.evidence.length >= 20);
  w.ctx.uiDeps.findings = { add() { throw Object.assign(new Error('bad'), { code: 'EINVALID' }); } };
  w.sent(feedback.load(w.ctx).comments.concat([{ n: 5, cell: 'SC-012?state=default', weight: 'should', text: 'More space above the table' }]));
  feedback.importFrom(w.ctx);
  assert.strictEqual(feedback.load(w.ctx).comments[1].fd, 'FD-032', 'a refusal of the findings module falls back to the next free number');
});

test('ui-feedback: the real findings module of area 07 gives the FD id and stores the comment', (t) => {
  const findings = require('../scripts/lib/findings');
  const w = world(t);
  delete w.ctx.uiDeps.findings;
  w.sent([MUST]);
  feedback.importFrom(w.ctx);
  const fd = feedback.load(w.ctx).comments[0].fd;
  assert.match(fd, /^FD-\d{3}$/);
  const stored = findings.list(w.ctx, {}).filter((item) => item.id === fd);
  assert.strictEqual(stored.length, 1, 'the id is the id of a stored finding, not the local fallback');
  assert.deepStrictEqual([stored[0].source, stored[0].lens, stored[0].severity, stored[0].scope], ['human', 'ui', 'minor', 'ui']);
  assert.strictEqual(stored[0].title, 'Total must show the currency');
});

test('ui-feedback: verify unchanged cell', (t) => {
  const w = world(t);
  w.sent([MUST]);
  feedback.importFrom(w.ctx);
  const first = feedback.verify(w.ctx);
  assert.strictEqual(first.fixed.length, 0);
  assert.strictEqual(first.open.length, 1);
  assert.strictEqual(first.open[0].why, 'cell did not change');
  assert.strictEqual(feedback.openMust(w.ctx), 1, 'a must comment stays open when the cell hash did not change');
  w.repo.write(UI + EDIT, page('Total 119.00 EUR'));
  const second = feedback.verify(w.ctx);
  assert.deepStrictEqual(second.fixed.map((item) => item.fd), ['FD-001']);
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.feedback-closed').data, { fd: 'FD-001', state: 'fixed', via: 'verify' });
  assert.strictEqual(feedback.openMust(w.ctx), 0);
  w.repo.write(UI + EDIT, page('Total 119.00'));
  const third = feedback.verify(w.ctx);
  assert.strictEqual(third.open.length, 1, 'the fix was taken back: the comment is open again');
  assert.strictEqual(feedback.openMust(w.ctx), 1);
});

test('ui-feedback: assert', (t) => {
  const w = world(t);
  w.sent([MUST]);
  feedback.importFrom(w.ctx);
  w.repo.write(UI + 'map.json', JSON.stringify({ asserts: [{ fd: 'FD-001', cell: 'SC-014?state=default', selector: '[data-ui=total]', property: 'text', matches: 'EUR' }] }));
  w.repo.write(UI + EDIT, page('Total 119.00 euro'));
  const red = feedback.verify(w.ctx);
  assert.strictEqual(red.open.length, 1);
  assert.match(red.open[0].why, /assert fails: \[data-ui=total\] shows "Total 119.00 euro"/);
  w.repo.write(UI + EDIT, page('Total 119.00 EUR'));
  const green = feedback.verify(w.ctx);
  assert.strictEqual(green.fixed.length, 1);
  assert.strictEqual(green.asserts, 1);
  w.repo.write(UI + 'map.json', JSON.stringify({ asserts: [{ fd: 'FD-001', selector: '[data-ui=total]', property: 'color', matches: 'red' }] }));
  w.repo.write(UI + EDIT, page('Total 119.00 EUR now'));
  assert.match(feedback.verify(w.ctx).open[0].why, /assert not run/, 'an assert that cannot run never counts as passed');
});

test('ui-feedback: question answered', (t) => {
  const w = world(t);
  w.sent([{ n: 2, cell: 'SC-012?state=default', kind: 'question', weight: 'should', text: 'Why is the list sorted by date?' }]);
  feedback.importFrom(w.ctx);
  assert.strictEqual(feedback.verify(w.ctx).open[0].why, 'the question has no answer');
  feedback.answer(w.ctx, 'FD-001', 'AC-001.1 asks for the newest invoice first.');
  assert.strictEqual(feedback.verify(w.ctx).answered.length, 1);
  assert.throws(() => feedback.answer(w.ctx, 'FD-009', 'x'), /is not a question comment/);
});

test('ui-feedback: withdraw', (t) => {
  const w = world(t);
  w.sent([MUST]);
  feedback.importFrom(w.ctx);
  assert.throws(() => feedback.withdraw(w.ctx, 'FD-031', 'no'), { message: 'ui feedback withdraw: FD-031 is not a user comment.' });
  assert.throws(() => feedback.withdraw(w.ctx, 'FD-001', ' '), { code: 'EUIUSAGE' });
  feedback.withdraw(w.ctx, 'FD-001', 'The user said: leave it, the column head shows EUR');
  assert.strictEqual(feedback.openMust(w.ctx), 0);
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.feedback-closed').data, { fd: 'FD-001', state: 'withdrawn', via: 'claude' });
  assert.deepStrictEqual(feedback.withdrawn(w.ctx), [{ fd: 'FD-001', weight: 'must', text: 'Total must show the currency', reason: 'The user said: leave it, the column head shows EUR', via: 'claude' }]);
  assert.strictEqual(feedback.verify(w.ctx).withdrawn.length, 1, 'verify never reopens a withdrawn comment');
});

test('ui-feedback: revert', (t) => {
  const w = world(t);
  assert.throws(() => feedback.revert(w.ctx, 'SC-014?state=default'), { message: 'ui feedback revert: no round copy holds SC-014?state=default.' });
  for (const [round, text] of [[1, 'old'], [2, 'good']]) {
    const file = path.join(w.control, 'rounds', String(round), 'files', ...EDIT.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, page(text));
  }
  w.repo.write(UI + EDIT, page('bad fix'));
  const result = feedback.revert(w.ctx, 'SC-014?state=default');
  assert.deepStrictEqual(result, { cell: 'SC-014?state=default', file: 'docs/inv/ui/' + EDIT, round: 2 });
  assert.strictEqual(w.repo.read(UI + EDIT), page('good'));
  assert.throws(() => feedback.revert(w.ctx, 'SC-012?state=default'), /no round copy holds/);
});

test('ui-feedback: cards', (t) => {
  const w = world(t);
  w.repo.write(UI + 'kit/components/button.css', '.kit-button { color: var(--color-accent); }\n');
  w.sent([MUST]);
  feedback.importFrom(w.ctx);
  fs.mkdirSync(path.join(w.control, 'rounds', '1'), { recursive: true });
  fs.writeFileSync(path.join(w.control, 'rounds', '1', 'manifest.json'), JSON.stringify({ round: 1, files: { 'kit/components/button.css': 'sha256:old', [EDIT]: 'sha256:old' } }));
  assert.deepStrictEqual(feedback.cards(w.ctx).map((card) => card.kind), ['kit'], 'an open comment has no card');
  w.repo.write(UI + EDIT, page('Total 119.00 EUR'));
  feedback.verify(w.ctx);
  const cards = feedback.cards(w.ctx);
  assert.strictEqual(cards[0].kind, 'comment');
  assert.strictEqual(cards[0].state, 'fixed');
  assert.notStrictEqual(cards[0].before, cards[0].after);
  assert.deepStrictEqual(cards[1], { kind: 'kit', file: 'kit/components/button.css', removed: false, cells: 2, samples: ['SC-014?state=default', 'SC-012?state=default'] });
});

test('ui-feedback: taste hints go into the import event without the comment text', (t) => {
  const w = world(t);
  w.sent([Object.assign({}, MUST, { text: 'Always use the compact rows in tables', axis: 'density', prefer: 'the compact row height', tasteScope: 'table' })]);
  feedback.importFrom(w.ctx);
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.feedback-imported').data.taste, [{ axis: 'density', scope: 'table', prefer: 'the compact row height', always: true }]);
});
