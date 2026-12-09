'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const uiRender = require('../scripts/lib/ui-render');
const uiScan = require('../scripts/lib/ui-scan');
const uiMap = require('../scripts/lib/ui-map');
const uiLint = require('../scripts/lib/ui-lint');
const uiHash = require('../scripts/lib/ui-hash');
const { cleanCopy } = require('./fixtures/10-frontend-track/helper');

const GOLDEN = path.join(__dirname, 'fixtures', '10-frontend-track', 'baked.json');
const FORMATS = require('./fixtures/10-frontend-track/clean/docs/inv/ui/formats.json');

function tree(html) {
  const parsed = uiScan.scan('<!doctype html>' + html, 't.html');
  assert.deepEqual(parsed.errors, []);
  return parsed.root;
}

const MOCK = { item: { default: [{ id: 'A1', name: 'Alder', price: 5, status: 'open' }, { id: 'B2', name: 'Birch', price: 1234.5, status: 'closed' }], empty: [], one: [{ id: 'C3', name: 'Cedar', price: 1, status: 'open' }] } };

function bake(html, cell, extra) {
  return uiRender.bake(tree(html), Object.assign({ mock: MOCK, formats: FORMATS, cell: Object.assign({ state: 'default' }, cell) }, extra));
}

test('ui-render: bake equals fixture, 20 cells equal the stored hashes', () => {
  const f = cleanCopy();
  try {
    const map = uiMap.load(f.uiDir);
    const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));
    const cells = uiMap.cells(map);
    assert.equal(cells.length, 20);
    assert.deepEqual(Object.keys(golden).sort(), cells.map((cell) => cell.id).sort());
    for (const cell of cells) {
      const html = uiLint.bakeCell(f.ctx, cell);
      assert.equal(uiHash.sha(html), golden[cell.id], cell.id);
      assert.deepEqual(uiScan.scan(html, cell.id).errors, [], 'the baked page is inside the subset: ' + cell.id);
      assert.equal(/data-each=|<!--/.test(html), false);
    }
    const draft = uiLint.bakeCell(f.ctx, uiMap.findCell(map, 'SC-002?state=default&record=draft'));
    assert.match(draft, /<dd data-ui="total" data-bind="invoice\.total" data-format="money">119\.00 €<\/dd>/);
    assert.match(draft, /data-action="send"/);
    assert.match(draft, /<html lang="en" data-state="default" data-role="clerk" data-record-status="draft" data-forge-ready="ok">/);
    const paid = uiLint.bakeCell(f.ctx, uiMap.findCell(map, 'SC-002?state=default&record=paid'));
    assert.equal(/data-action="send"|data-action="delete"/.test(paid), false);
    assert.match(paid, />Paid<\/span>/);
    const viewer = uiLint.bakeCell(f.ctx, uiMap.findCell(map, 'SC-001?state=many', 'viewer'));
    assert.equal((viewer.match(/data-record="invoice:/g) || []).length, 12);
    assert.equal(/data-action="open"/.test(viewer), false);
    assert.match(viewer, />12 invoices<\/span>/);
    const empty = uiLint.bakeCell(f.ctx, uiMap.findCell(map, 'SC-001?state=empty', 'clerk'));
    assert.match(empty, /No invoices yet/);
    assert.equal(/<table/.test(empty), false);
    const dark = uiLint.bakeCell(f.ctx, uiMap.findCell(map, 'SC-003?state=default'), { theme: 'dark', locale: 'pseudo' });
    assert.match(dark, /data-theme="dark"/);
    assert.match(dark, /\[Yöür ïñvöïçé ïs réàdy·+\]/);
  } finally {
    f.cleanup();
  }
});

test('ui-render: format golden table of the product and of the skeleton', () => {
  for (const formats of [FORMATS, require('../templates/ui/formats.json')]) {
    assert.ok(formats.golden.length >= 8);
    for (const row of formats.golden) assert.equal(uiRender.format(row.input, row.type, formats), row[formats.locale], row.type + ' ' + row.input);
  }
});

test('ui-render: format patterns, symbols, time zone and enum labels', () => {
  const de = { currency: 'EUR', symbols: { group: '.', decimal: ',' }, patterns: { money: '#,##0.00 ¤', number: '#,##0.##', date: 'dd.MM.yyyy', negative: '(#)', datetime: 'd MMMM yy HH:mm:ss' }, timeZone: 'Europe/Berlin' };
  assert.equal(uiRender.format(1234567.891, 'money', de), '1.234.567,89 €');
  assert.equal(uiRender.format(-5, 'money', de), '(5,00 €)');
  assert.equal(uiRender.format(-0.001, 'number', de), '0');
  assert.equal(uiRender.format(12, 'money', { currency: 'XTS' }), '12.00 XTS');
  assert.equal(uiRender.format('2026-12-31', 'date', de), '31.12.2026');
  assert.equal(uiRender.format('2026-01-15T23:30:05Z', 'datetime', de), '16 January 26 00:30:05');
  assert.equal(uiRender.format('2026-01-15T23:30:05Z', 'datetime', { patterns: de.patterns }), '15 January 26 23:30:05');
  assert.equal(uiRender.format('paid', 'enum:invoice.status', FORMATS), 'Paid');
  assert.equal(uiRender.format('on-hold', 'enum:other', FORMATS), 'On hold');
  assert.equal(uiRender.format(null, 'money', de), '');
  assert.equal(uiRender.format('abc', 'money', de), 'abc');
  assert.equal(uiRender.format('not a date', 'date', de), 'not a date');
  assert.equal(uiRender.format(42, 'text', de), '42');
  assert.equal(uiRender.format(0.5, 'percent', {}), '50%');
});

test('ui-render: visible reads data-when, data-roles and data-if of the element', () => {
  const node = { attrs: { 'data-when': 'default empty', 'data-roles': 'clerk admin', 'data-if': 'status=draft,sent' } };
  assert.equal(uiRender.visible(node, { state: 'empty', role: 'clerk', record: 'draft' }), true);
  assert.equal(uiRender.visible(node, { state: 'loading', role: 'clerk', record: 'draft' }), false);
  assert.equal(uiRender.visible(node, { state: 'default', role: 'viewer', record: 'draft' }), false);
  assert.equal(uiRender.visible(node, { state: 'default', role: 'clerk', record: 'paid' }), false);
  assert.equal(uiRender.visible({ attrs: { 'data-if': 'status!=paid' } }, { record: 'paid' }), false);
  assert.equal(uiRender.visible({ attrs: { 'data-if': 'status!=paid' } }, { record: 'sent' }), true);
  assert.equal(uiRender.visible({ attrs: { 'data-if': 'kind=a' } }, {}, null, { kind: 'a' }), true);
  assert.equal(uiRender.visible({ attrs: {} }, {}), true);
  assert.equal(uiRender.visible({ attrs: { 'data-action': 'delete' } }, { role: 'clerk', record: 'paid' }, [{ role: 'clerk', status: 'paid', action: 'delete', allowed: false }]), true, 'the rules table never hides: L22 compares');
});

test('ui-render: each, bind, limit, record condition and escaping', () => {
  const html = bake('<ul><li data-each="item" data-if="status=open"><b data-bind="item.name"></b> <i data-bind="item.price" data-format="money"></i></li></ul>');
  assert.equal(html, '<ul><li data-if="status=open" data-record="item:A1"><b data-bind="item.name">Alder</b> <i data-bind="item.price" data-format="money">5.00 €</i></li></ul>');
  assert.equal((bake('<ul><li data-each="item" data-limit="1"><b data-bind="item.id"></b></li></ul>').match(/<li/g) || []).length, 1);
  assert.equal(bake('<ul><li data-each="item">x</li></ul>', { state: 'empty' }), '<ul></ul>');
  assert.equal(bake('<ul><li data-each="item" data-when="other">x</li></ul>'), '<ul></ul>');
  assert.equal(bake('<p>a &lt; b &amp; c</p><input data-bind="item.name" title="x&quot;y">'), '<p>a &lt; b &amp; c</p><input data-bind="item.name" title="x&quot;y" value="Alder">');
  assert.equal(bake('<p data-copy="k">Item {item.name} costs {item.price}, {other.x}</p>', { state: 'one' }), '<p data-copy="k">Item Cedar costs 1, {other.x}</p>');
  assert.equal(bake('<p data-bind="item.name"></p>', { record: 'closed' }), '<p data-bind="item.name">Birch</p>');
  assert.equal(bake('<p data-bind="nothing.name"></p>'), '<p data-bind="nothing.name"></p>');
  assert.equal(bake('<script src="a.js"></script><!-- note --><br><p hidden>x</p>'), '<script src="a.js"></script><br><p hidden>x</p>');
});

test('ui-render: plural forms by count, and the pseudo locale only on texts with a key', () => {
  const html = '<p data-count="item"><span data-plural="one" data-copy="a">{count} item</span><span data-plural="other" data-copy="b">{count} items</span></p>';
  assert.equal(bake(html), '<p data-count="item"><span data-plural="other" data-copy="b">2 items</span></p>');
  assert.equal(bake(html, { state: 'one' }), '<p data-count="item"><span data-plural="one" data-copy="a">1 item</span></p>');
  assert.equal(bake(html, { state: 'empty' }), '<p data-count="item"><span data-plural="other" data-copy="b">0 items</span></p>');
  const pseudo = bake('<p data-copy="k">Save</p><p>INV-1</p>', { locale: 'pseudo' });
  assert.equal(pseudo, '<p data-copy="k">[Sàvé··]</p><p>INV-1</p>');
});

test('ui-render: pseudo long data stretches text binds and fills money and number', () => {
  const html = '<p data-bind="item.name"></p><p data-bind="item.id" data-format="text"></p><i data-bind="item.price" data-format="money"></i><b data-bind="item.price" data-format="number"></b><u data-bind="item.status" data-format="enum:x"></u>';
  const long = bake(html, { locale: 'pseudo' });
  assert.equal(long, '<p data-bind="item.name">Alder Alder Alder Alder Alder Alder Alde</p><p data-bind="item.id" data-format="text">A1 A1 A1 A1 A1 A1 A1 A1 A1 A1 A1 A1 A1 A</p><i data-bind="item.price" data-format="money">99,999,999.99 €</i><b data-bind="item.price" data-format="number">99,999,999.99</b><u data-bind="item.status" data-format="enum:x">Open</u>');
  for (const text of long.match(/<p[^>]*>([^<]*)<\/p>/g)) assert.equal(text.replace(/<[^>]+>/g, '').length, 40);
  const name = 'N'.repeat(30);
  const wide = uiRender.bake(tree('<p data-bind="item.name"></p>'), { mock: { item: { default: [{ name }] } }, formats: FORMATS, cell: { state: 'default', locale: 'pseudo' } });
  assert.equal(wide, '<p data-bind="item.name">' + (name + ' ' + name).slice(0, 60) + '</p>');
  assert.equal(bake('<p data-bind="item.name"></p>'), '<p data-bind="item.name">Alder</p>', 'the base locale keeps the data');
});

test('ui-render: the same file loads as a classic script and gives the same output', () => {
  const sandbox = { self: {} };
  sandbox.self = sandbox;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'ui-render.js'), 'utf8'), sandbox);
  assert.equal(typeof sandbox.forgeRender.bake, 'function');
  const root = tree('<p data-when="default" data-bind="item.price" data-format="money"></p>');
  const opts = { mock: MOCK, formats: FORMATS, cell: { state: 'default' } };
  assert.equal(sandbox.forgeRender.bake(root, opts), uiRender.bake(root, opts));
  assert.equal(sandbox.forgeRender.format(1234.5, 'money', FORMATS), '1,234.50 €');
});

test('ui-render: dataScript gives one line that a page can load', () => {
  const text = uiRender.dataScript({ map: { locales: ['en-GB'], themes: ['light'], roles: [{ id: 'clerk', start: 'SC-001' }], flows: [], objects: [{ id: 'secret' }] }, formats: FORMATS, copy: {} });
  assert.match(text, /^window\.__forgeUi = \{.*\};\n$/);
  const sandbox = { window: {} };
  vm.runInNewContext(text, sandbox);
  assert.equal(JSON.stringify(sandbox.window.__forgeUi.map.roles), '["clerk"]');
  assert.equal(sandbox.window.__forgeUi.formats.currency, 'EUR');
  assert.equal('objects' in sandbox.window.__forgeUi.map, false);
});
