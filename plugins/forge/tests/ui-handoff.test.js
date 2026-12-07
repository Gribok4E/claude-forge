'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture } = require('./helpers/store');
const handoff = require('../scripts/lib/ui-handoff');

const UI = 'docs/inv/ui/';

const MAP = {
  v: 1, locales: ['en-GB', 'pseudo'], themes: ['light', 'dark'], widths: [320, 375, 768, 1280],
  roles: [{ id: 'clerk', start: 'SC-012', phone: false }],
  objects: [{ id: 'invoice', statuses: ['draft', 'paid'], actions: ['edit', 'delete'], attributes: [{ id: 'total', type: 'money', format: 'money', required: true, br: ['BR-004'] }] }],
  rules: [{ role: 'clerk', object: 'invoice', status: 'paid', action: 'delete', allowed: false, br: 'BR-007', error: 'INVOICE_PAID' }],
  screens: [
    { id: 'SC-012', name: 'invoice-list', kind: 'screen', route: '/invoices', template: 'list', object: 'invoice', traits: ['list', 'filter', 'paged'], roles: ['clerk'], ac: ['AC-001.1'], states: { empty: 'designed', offline: 'n/a: judgement call 3' } },
    { id: 'SC-014', name: 'invoice-edit', kind: 'screen', route: '/invoices/{id}', template: 'form', object: 'invoice', traits: ['form'], roles: ['clerk'], ac: ['AC-002.1'], states: { 'submit-failed': 'designed' } },
    { id: 'SC-020', name: 'invoice-mail', kind: 'email', roles: ['clerk'], ac: ['AC-003.1'], states: {} },
  ],
  flows: [{ id: 'FL-001', role: 'clerk', task: 'Send an invoice', top: true,
    steps: [{ cell: 'SC-012?state=default', action: 'open-row', to: 'SC-014?state=default', ac: ['AC-001.2'] }],
    appOnly: [{ ac: 'AC-001.3', assert: 'invoice INV-1003 has status sent' }] }],
  elements: { 'SC-014': [{ ui: 'total', bind: 'invoice.total', copy: 'invoice.total.label', ac: ['AC-002.1'], br: ['BR-004'] }] },
  brTable: [{ br: 'BR-007', kind: 'server', error: 'INVOICE_PAID', http: 409, copy: 'error.invoice.paid', cell: 'SC-014?state=submit-failed' }],
  kitNeeds: ['table', 'button'], noUi: [], widgets: [], calls: [], asserts: [], entries: [], acSurfaces: {},
};

function world(t, mapChange) {
  const repo = makeRepo();
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo, { feature: 'inv', ui: true });
  const map = JSON.parse(JSON.stringify(MAP));
  if (mapChange) mapChange(map);
  repo.write(UI + 'map.json', JSON.stringify(map, null, 2));
  repo.write(UI + 'formats.json', JSON.stringify({ locale: 'en-GB', golden: [{ type: 'money', input: 1, 'en-GB': '1.00' }] }));
  repo.write(UI + 'kit/kit.json', JSON.stringify({ kitMode: 'own', carrierHint: 'own CSS', components: { button: {} } }));
  repo.write(UI + 'kit/components/button.css', '.kit-button { color: var(--color-accent); }\r\n');
  repo.write(UI + 'kit/components/button.html', '<section data-kit="button.primary.default"><button class="kit-button">Save</button></section>\n<section data-kit="button.primary.disabled"><button class="kit-button" disabled>Save</button></section>\n');
  repo.write(UI + 'kit/additions/timeline.css', '.kit-timeline { gap: var(--space-2); }\n');
  repo.write(UI + 'kit/requests.json', JSON.stringify([{ name: 'timeline', class: 'kit-timeline', by: 'cluster invoices', screens: ['SC-014'], why: 'status history', state: 'done' }]));
  repo.write(UI + 'screens/SC-014-invoice-edit.html', '<!doctype html>\n<html lang="en-GB">\n<body data-screen="SC-014">\n<label data-ui="total" data-copy="invoice.total.label">Total</label>\n<p data-ui="hint" data-copy="invoice.hint">Up to 30 lines</p>\n</body>\n</html>\n');
  repo.write(UI + 'mock/invoice.js', 'window.__forgeMock = window.__forgeMock || {}; window.__forgeMock.invoice = {\n"default": [{ "id": "INV-1003", "total": 119.0 }],\n"empty": [] };\n');
  ctx.uiDeps = { 'ui-map': null, 'ui-hash': null, 'ui-tokens': null };
  return { repo, ctx, ui: path.join(repo.top, 'docs', 'inv', 'ui') };
}

test('ui-handoff: gen writes the generated files and --check sees a hand edit', (t) => {
  const w = world(t);
  const first = handoff.generate(w.ctx);
  assert.deepStrictEqual(first.files, ['kit/kit.css', 'kit/index.html', 'flows.md', 'screens.md', 'copy.json', 'cells.json']);
  assert.strictEqual(first.written, 6);
  assert.deepStrictEqual(first.notRun, ['kit/tokens.css (the token module is not in this plugin copy)']);
  assert.strictEqual(first.kitCells, 2);
  const again = handoff.generate(w.ctx);
  assert.strictEqual(again.written, 0);
  assert.strictEqual(again.unchanged, 6);
  assert.deepStrictEqual(handoff.generate(w.ctx, { check: true }).stale, []);
  fs.appendFileSync(path.join(w.ui, 'screens.md'), '\nedited by hand\n');
  assert.deepStrictEqual(handoff.generate(w.ctx, { check: true }).stale, ['screens.md']);
  assert.ok(fs.readFileSync(path.join(w.ui, 'screens.md'), 'utf8').includes('edited by hand'), '--check writes nothing');
  const kit = fs.readFileSync(path.join(w.ui, 'kit', 'kit.css'), 'utf8');
  assert.ok(kit.indexOf('kit/components/button.css') < kit.indexOf('kit/additions/timeline.css') && !kit.includes('\r'));
});

test('ui-handoff: cells.json, copy.json, screens.md, flows.md', (t) => {
  const w = world(t);
  const result = handoff.generate(w.ctx);
  const cells = JSON.parse(fs.readFileSync(path.join(w.ui, 'cells.json'), 'utf8')).cells;
  assert.strictEqual(result.cells, cells.length);
  assert.deepStrictEqual(cells.map((cell) => cell.id), ['SC-012?state=default&role=clerk', 'SC-012?state=empty&role=clerk', 'SC-014?state=default&role=clerk', 'SC-014?state=submit-failed&role=clerk', 'SC-020?state=default&role=clerk']);
  const byId = Object.fromEntries(cells.map((cell) => [cell.id, cell]));
  assert.deepStrictEqual(byId['SC-012?state=default&role=clerk'], { id: 'SC-012?state=default&role=clerk', file: 'screens/SC-012-invoice-list.html', kind: 'screen', flows: ['FL-001'], top: true, br: [], mustLook: true, milestone: null });
  assert.strictEqual(byId['SC-012?state=empty&role=clerk'].mustLook, false);
  assert.deepStrictEqual(byId['SC-014?state=submit-failed&role=clerk'].br, ['BR-007']);
  assert.strictEqual(byId['SC-014?state=submit-failed&role=clerk'].mustLook, true, 'a cell that carries a BR is a must-look cell');
  assert.strictEqual(byId['SC-020?state=default&role=clerk'].mustLook, true, 'every email is a must-look cell');
  assert.strictEqual(byId['SC-020?state=default&role=clerk'].file, 'emails/SC-020.html');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(w.ui, 'copy.json'), 'utf8')), { 'en-GB': { 'invoice.hint': 'Up to 30 lines', 'invoice.total.label': 'Total' } });
  const screens = fs.readFileSync(path.join(w.ui, 'screens.md'), 'utf8');
  assert.ok(screens.includes('| SC-012 | invoice-list | screen | /invoices | clerk | default, empty | AC-001.1 |'), 'an n/a state is not listed');
  assert.ok(screens.includes('| SC-012.2 | list | invoice | sort, filter, paged |'));
  assert.ok(screens.includes('| SC-014.2 | error | invoice | BR-007 INVOICE_PAID 409 |'));
  assert.ok(screens.includes('| clerk | paid | delete | no | BR-007 | INVOICE_PAID |'));
  const flows = fs.readFileSync(path.join(w.ui, 'flows.md'), 'utf8');
  assert.ok(flows.includes('| FL-001 | clerk | Send an invoice | yes | 1 |'));
  assert.ok(flows.includes('- AC-001.3: invoice INV-1003 has status sent'));
});

test('ui-handoff: one key with two texts is reported', (t) => {
  const w = world(t);
  w.repo.write(UI + 'screens/SC-012-invoice-list.html', '<body><h1 data-ui="t" data-copy="invoice.total.label">Sum</h1></body>\n');
  assert.deepStrictEqual(handoff.generate(w.ctx).clash, ['invoice.total.label']);
});

test('ui-handoff: token errors stop gen', (t) => {
  const w = world(t);
  w.ctx.uiDeps['ui-tokens'] = { build: () => ({ css: '', vars: 0, contrast: [], errors: ['kit/tokens/base.tokens.json color.accent: alias cycle'] }) };
  assert.throws(() => handoff.generate(w.ctx), { code: 'EUIGEN', message: 'ui gen: token error: kit/tokens/base.tokens.json color.accent: alias cycle' });
  w.ctx.uiDeps['ui-tokens'] = { build: () => ({ css: ':root{}', vars: 2, errors: [], contrast: [{ pair: 'color.accent on color.surface', ratio: 3.1, min: 4.5, ok: false }] }) };
  assert.throws(() => handoff.generate(w.ctx), /contrast 3.1 is below its target 4.5/);
  w.ctx.uiDeps['ui-tokens'] = { build: () => ({ css: ':root { --color-accent: #006b73; }\n', vars: 1, errors: [], contrast: [{ pair: 'a on b', ratio: 5, min: 4.5, ok: true }] }) };
  const ok = handoff.generate(w.ctx);
  assert.deepStrictEqual(ok.tokens, { vars: 1, contrast: 1 });
  assert.strictEqual(ok.files[0], 'kit/tokens.css');
});

test('ui-handoff: a bad map throws EUIMAP', (t) => {
  const w = world(t);
  w.repo.write(UI + 'map.json', '{ not json');
  assert.throws(() => handoff.generate(w.ctx), { code: 'EUIMAP' });
  assert.strictEqual(handoff.needsCheck(w.ctx).ok, false);
  assert.strictEqual(handoff.planCheck(w.ctx).ok, false);
});

test('ui-handoff: stubs never overwrite a design', (t) => {
  const w = world(t);
  const first = handoff.stubs(w.ctx);
  assert.deepStrictEqual(first.written, ['screens/SC-012-invoice-list.html', 'emails/SC-020.html']);
  assert.deepStrictEqual(first.kept, ['screens/SC-014-invoice-edit.html']);
  const stub = fs.readFileSync(path.join(w.ui, 'screens', 'SC-012-invoice-list.html'), 'utf8');
  assert.ok(stub.includes('<section data-when="default">') && stub.includes('<section data-when="empty">') && !stub.includes('offline'));
  assert.ok(stub.includes('href="../kit/kit.css"') && stub.includes('src="../mock/invoice.js"'));
  assert.ok(fs.existsSync(path.join(w.ui, 'emails', 'SC-020.txt')), 'an email gets a text twin');
  assert.deepStrictEqual(handoff.stubs(w.ctx).written, ['screens/SC-012-invoice-list.html', 'emails/SC-020.html'], 'a stub may be written again');
  fs.rmSync(path.join(w.ui, 'screens', 'SC-014-invoice-edit.html'));
  handoff.stubs(w.ctx);
  assert.ok(fs.readFileSync(path.join(w.ui, 'screens', 'SC-014-invoice-edit.html'), 'utf8').includes('<span data-ui="total" data-bind="invoice.total" data-copy="invoice.total.label"></span>'), 'a stub holds every anchor of the map');
});

test('ui-handoff: e2e, authz, kit-needs, seed, trace', (t) => {
  const w = world(t);
  const first = handoff.handoff(w.ctx);
  assert.deepStrictEqual(first.files, handoff.HANDOFF.map((name) => 'handoff/' + name));
  assert.strictEqual(first.written, 5);
  const read = (name) => fs.readFileSync(path.join(w.ui, 'handoff', name), 'utf8');
  assert.ok(read('e2e.md').includes('| FL-001 | 1 | clerk | SC-012?state=default | open-row | SC-014?state=default | AC-001.2 |'));
  assert.ok(read('e2e.md').includes('| FL-001 | app | clerk | - | assert: invoice INV-1003 has status sent | - | AC-001.3 |'));
  assert.ok(read('authz.md').includes('| clerk | invoice | paid | delete | no | BR-007 | INVOICE_PAID |'));
  assert.ok(read('kit-needs.md').includes('| table | request | - | - |') && read('kit-needs.md').includes('| button | kit | - | - |') && read('kit-needs.md').includes('| timeline | addition (done) | SC-014 | status history |'));
  assert.deepStrictEqual(JSON.parse(read('seed.json')), { invoice: { default: [{ id: 'INV-1003', total: 119 }], empty: [] } });
  const trace = read('trace.md');
  assert.ok(trace.includes('| SC-014 | total | invoice.total | invoice.total.label = "Total" | AC-002.1 | BR-004 |'));
  assert.ok(trace.includes('| invoice | total | money | money | yes | BR-004 |'));
  assert.ok(trace.includes('| invoice.hint | Up to 30 lines |'), 'texts with numbers are listed');
  assert.deepStrictEqual(handoff.handoff(w.ctx, { check: true }).stale, []);
  w.repo.write(UI + 'map.json', JSON.stringify(Object.assign({}, MAP, { rules: [] })));
  assert.deepStrictEqual(handoff.handoff(w.ctx, { check: true }).stale, ['handoff/authz.md', 'handoff/trace.md']);
});

test('ui-handoff: needsCheck names a data need without a target', (t) => {
  const w = world(t);
  assert.match(handoff.needsCheck(w.ctx).problems[0], /design.md is missing/);
  w.repo.write('docs/inv/design.md', ['## DS-04 Contracts', '', '| Need | Target | Kind |', '|---|---|---|',
    '| SC-012 list | GET /api/invoices (sort, filter, page) | endpoint |', '| SC-012 open-row | InvoiceListViewModel | view model |', '| SC-014.1 | GET /api/invoices/{id} | endpoint |', ''].join('\n'));
  const result = handoff.needsCheck(w.ctx);
  assert.strictEqual(result.ok, false);
  assert.deepStrictEqual(result.problems, [
    'data need SC-014.2 (error invoice: BR-007 INVOICE_PAID 409) has no target in the contracts part of design.md',
  ]);
  fs.appendFileSync(path.join(w.repo.top, 'docs', 'inv', 'design.md'), '| SC-014 BR-007 | PUT /api/invoices/{id} gives 409 INVOICE_PAID | endpoint |\n');
  assert.deepStrictEqual(handoff.needsCheck(w.ctx), { ok: true, problems: [] });
});

test('ui-handoff: planCheck names a cell without a milestone', (t) => {
  const w = world(t);
  const plan = (extra) => ['# Plan', '', '## M1 Kit and list', '', '| AC | Level | Screen |', '|---|---|---|', '| AC-001.1 | e2e | SC-012 |', '| FL-001, AC-001.3 | e2e | SC-012 |', '',
    '## M2 Edit', '', '| AC-002.1 | e2e | SC-014 |', ...(extra || []), '', '## Verify', '', '```', 'forgectl ui check --product', 'forgectl ui gen --product --check', 'forgectl ui check --built --base-url http://127.0.0.1:5000', '```',
    'Tests: one per row of handoff/authz.md, one per formatter row of formats.json.', ''].join('\n');
  w.repo.write('docs/inv/plan.md', plan());
  const red = handoff.planCheck(w.ctx);
  assert.deepStrictEqual(red.problems, ['the cells of SC-020 are in no milestone']);
  w.repo.write('docs/inv/plan.md', plan(['| AC-003.1 | e2e | SC-020 |', '| AC-001.1 | unit | SC-012 |']));
  assert.deepStrictEqual(handoff.planCheck(w.ctx).problems, ['the cells of SC-012 are in 2 milestones (M1, M2); a cell has exactly one']);
  w.repo.write('docs/inv/plan.md', plan(['| AC-003.1 | e2e | SC-020 |']));
  assert.deepStrictEqual(handoff.planCheck(w.ctx), { ok: true, problems: [] });
  w.repo.write('docs/inv/plan.md', plan(['| AC-003.1 | e2e | SC-020 |']).replace('forgectl ui check --product\n', '').replace('FL-001, ', '').replace('handoff/authz.md', 'the rules'));
  assert.deepStrictEqual(handoff.planCheck(w.ctx).problems, ['flow FL-001 has no coverage row', 'the rows of handoff/authz.md have no test row (the plan does not name authz)', 'the verify commands lack: forgectl ui check --product']);
  assert.strictEqual(handoff.generate(w.ctx).written > 0, true);
  w.repo.write('docs/inv/plan.md', plan(['| AC-003.1 | e2e | SC-020 |']));
  handoff.generate(w.ctx);
  const cells = JSON.parse(fs.readFileSync(path.join(w.ui, 'cells.json'), 'utf8')).cells;
  assert.deepStrictEqual(cells.map((cell) => cell.milestone), [1, 1, 2, 2, 2], 'after the plan each cell carries its milestone');
});

test('ui-handoff: covers', () => {
  assert.strictEqual(handoff.covers('SC-012?state=default&role=clerk', 'SC-012?state=default'), true);
  assert.strictEqual(handoff.covers('SC-012?state=empty&role=clerk', 'SC-012?state=default'), false);
  assert.strictEqual(handoff.covers('SC-014?state=default&record=paid', 'SC-014?state=default&record=draft'), false);
  assert.strictEqual(handoff.covers('SC-014', 'SC-014?state=default'), true);
  assert.strictEqual(handoff.covers('SC-013?state=default', 'SC-014?state=default'), false);
});
