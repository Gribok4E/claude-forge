'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const cdp = require('../scripts/lib/ui-cdp');
const probe = require('../scripts/lib/ui-probe');
const uiInit = require('../scripts/lib/ui-init');
const uiRender = require('../scripts/lib/ui-render');
const { fakeBrowser, realBrowsers } = require('./helpers/ui-browser');

const CLEAN = { ready: 'ok', screen: 'SC-001', state: 'default', scrollWidth: 375, innerWidth: 375, ownBlocks: 1, ownVisible: 1, wrongVisible: [], wide: [], small: [], targets: 0 };

function page(body, state) {
  return `<!doctype html><html lang="en" data-screen="SC-001" data-state="${state || 'default'}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>t</title>
<style>body{margin:0;font:16px sans-serif}button,input{min-height:32px;min-width:48px}</style></head><body><main>${body}</main></body></html>`;
}

function uiFolder(t, files) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge ui probe-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uiDir = path.join(dir, 'docs', 'feat', 'ui');
  fs.mkdirSync(path.join(uiDir, 'screens'), { recursive: true });
  for (const [name, text] of Object.entries(files || {})) fs.writeFileSync(path.join(uiDir, 'screens', name), text);
  return { dir, uiDir };
}

async function realBrowser(t, dir) {
  const found = realBrowsers();
  if (found.length === 0) { t.skip('no Chrome-family browser on this machine'); return null; }
  const profileDir = path.join(dir, 'check-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const result = await cdp.probeBrowser(found[0].path, { profileDir, timeoutMs: 8000 });
  if (!result.ok) { t.skip('the browser did not start here: ' + result.reason); return null; }
  return found[0].path;
}

test('ui-probe: judge passes a clean view and names B01, B02, B03, B05, B06', () => {
  assert.deepStrictEqual(probe.judge('v', Object.assign({ errors: 0, trap: null }, CLEAN)), []);
  const bad = Object.assign({}, CLEAN, { errors: 2, ownVisible: 0, wrongVisible: ['empty-note'], scrollWidth: 420, wide: ['table'], small: [{ anchor: 'del', w: 16, h: 16 }], trap: 'name' });
  const found = probe.judge('SC-001@375/light', bad);
  assert.deepStrictEqual(found.map((item) => item.rule), ['B01', 'B02', 'B02', 'B03', 'B03', 'B05', 'B06']);
  assert.deepStrictEqual(found.map((item) => item.anchor), [null, null, 'empty-note', null, 'table', 'del', 'name']);
  assert.strictEqual(found[3].value, 45);
  assert.ok(found.every((item) => item.view === 'SC-001@375/light' && typeof item.msg === 'string'));
});

test('ui-probe: axe findings are new only when they are not in the baseline', () => {
  const findings = [{ rule: 'label', selector: '#a', impact: 'critical', help: 'Form elements must have labels' }, { rule: 'color-contrast', selector: '.x', impact: 'serious', help: 'c' }];
  const found = probe.axeProblems('v', findings, ['color-contrast|.x']);
  assert.deepStrictEqual(found.map((item) => [item.rule, item.anchor, item.value]), [['B04', '#a', 'label']]);
});

test('ui-probe: a cell id gives screen, state, role and its file; the link carries them', (t) => {
  const { uiDir } = uiFolder(t, { 'SC-012-invoice-list.html': page('') });
  const cell = probe.normCell(uiDir, 'SC-012?state=empty&role=clerk');
  assert.deepStrictEqual([cell.screen, cell.state, cell.role, cell.file], ['SC-012', 'empty', 'clerk', 'screens/SC-012-invoice-list.html']);
  const url = probe.cellUrl(uiDir, cell, { theme: 'dark', urlOf: null });
  assert.match(url, /^file:\/\/.*forge%20ui%20probe.*SC-012-invoice-list\.html\?state=empty&role=clerk&theme=dark$/);
  assert.strictEqual(probe.cellUrl(uiDir, cell, { urlOf: (c) => 'http://127.0.0.1:1/' + c.screen }), 'http://127.0.0.1:1/SC-012');
  assert.throws(() => probe.cellUrl(uiDir, probe.normCell(uiDir, 'SC-999'), {}), { code: 'EUICELL' });
});

test('ui-probe: without a browser nothing passes: 0 views and a not-run line', async (t) => {
  const { uiDir } = uiFolder(t, { 'SC-001-a.html': page('') });
  const result = await probe.probe({ env: { FORGE_UI_BROWSER: 'none' } }, ['SC-001'], { uiDir });
  assert.strictEqual(result.views, 0);
  assert.deepStrictEqual(result.problems, []);
  assert.deepStrictEqual(result.notRun, ['browser checks B01-B12: no Chrome-family browser found']);
  const gone = await probe.probe(null, ['SC-001'], { uiDir, browser: path.join(uiDir, 'none') });
  assert.match(gone.notRun[0], /^browser checks B01-B12: the browser did not start \(browser file not found\)$/);
  const replayed = await probe.replay({ env: { FORGE_UI_BROWSER: 'none' } }, { steps: [{ cell: 'SC-001' }] }, { uiDir });
  assert.deepStrictEqual([replayed.ok, replayed.reason], [false, 'not run: no Chrome-family browser found']);
  const shot = await probe.shoot({ env: { FORGE_UI_BROWSER: 'none' } }, { cell: 'SC-001' }, path.join(uiDir, 'x.png'), { uiDir });
  assert.deepStrictEqual(shot, { ok: false, notRun: 'no Chrome-family browser found' });
});

test('ui-probe: probe walks cells, themes and widths and reports what did not run', async (t) => {
  const { dir, uiDir } = uiFolder(t, { 'SC-001-a.html': page(''), 'SC-002-b.html': page('') });
  fs.writeFileSync(path.join(uiDir, 'map.json'), JSON.stringify({ widths: [375, 1280], themes: ['light', 'dark'] }));
  const wide = Object.assign({}, CLEAN, { scrollWidth: 500 });
  const browser = fakeBrowser(dir, {
    console: [{ url: 'SC-002', text: 'boom' }],
    evaluate: [
      { match: 'document.fonts.ready', value: { html: '<body></body>', anchors: {} }, json: true },
      { match: 'textOverflow', value: { scrollWidth: 375, innerWidth: 375, wide: [], cut: [] }, json: true },
      { match: 'ownBlocks', url: 'SC-002', value: wide, json: true }, { match: 'ownBlocks', value: CLEAN, json: true },
    ],
  });
  const result = await probe.probe(null, ['SC-001', 'SC-002?state=default'], { uiDir, browser });
  assert.strictEqual(result.views, 12, '8 views of B01-B06 and 4 pseudo-locale views of B07');
  assert.strictEqual(result.browser, 'Chrome 158');
  assert.deepStrictEqual(Object.keys(result.measures).slice(0, 4), ['SC-001@375/light', 'SC-001@1280/light', 'SC-001@375/dark', 'SC-001@1280/dark']);
  assert.deepStrictEqual(Array.from(new Set(result.problems.map((item) => item.rule))).sort(), ['B01', 'B03']);
  assert.ok(result.problems.every((item) => item.view.startsWith('SC-002?state=default@')));
  assert.strictEqual(result.problems.length, 8);
  if (!fs.existsSync(probe.AXE_FILE)) assert.ok(result.notRun.includes('B04 axe: axe file missing'));
  assert.deepStrictEqual(probe.NOT_BUILT, []);
  assert.ok(result.notRun.every((line) => !/not built/.test(line)), result.notRun.join('; '));
  assert.deepStrictEqual(result.ran, ['B01', 'B02', 'B03', 'B05', 'B06', 'B07', 'B10', 'B12'], 'no print cell and no kit file: B08 and B09 do not apply');
  assert.deepStrictEqual(result.byRule, { B01: 4, B03: 4 });
  const one = await probe.probe(null, ['SC-001'], { uiDir, browser, widths: [320], themes: ['light'] });
  assert.deepStrictEqual(Object.keys(one.measures), ['SC-001@320/light']);
});

test('ui-probe: replay follows the steps and names the step that fails', async (t) => {
  const { dir, uiDir } = uiFolder(t, { 'SC-001-list.html': page(''), 'SC-002-edit.html': page('') });
  const point = JSON.stringify({ x: 5, y: 5 });
  const rules = {
    clicks: [{ url: 'SC-001', to: 'file:///SC-002-edit.html?state=default' }],
    evaluate: [
      { match: 'data-screen', url: 'SC-002', value: { screen: 'SC-002', state: 'default' }, json: true },
      { match: 'data-screen', value: { screen: 'SC-001', state: 'default' }, json: true },
      { match: 'data-action=\\"open-row\\"', value: point }, { match: 'data-action=\\"save\\"', url: 'SC-002', value: point },
    ],
  };
  const browser = fakeBrowser(dir, rules);
  const flow = { id: 'FL-001', role: 'clerk', steps: [{ cell: 'SC-001?state=default', action: 'open-row', to: 'SC-002?state=default' }, { cell: 'SC-002?state=default', action: 'save' }] };
  assert.deepStrictEqual(await probe.replay(null, flow, { uiDir, browser }), { ok: true, failedStep: null, reason: '' });
  const missing = { steps: [flow.steps[0], { cell: 'SC-002?state=default', action: 'delete' }] };
  const second = await probe.replay(null, missing, { uiDir, browser });
  assert.deepStrictEqual([second.ok, second.failedStep, second.reason], [false, 2, 'no visible element with the action "delete"']);
  const wrong = await probe.replay(null, { steps: [{ cell: 'SC-001?state=default', action: 'open-row', to: 'SC-002?state=saved' }] }, { uiDir, browser });
  assert.deepStrictEqual([wrong.ok, wrong.failedStep], [false, 1]);
  assert.match(wrong.reason, /after "open-row" the page is SC-002\/default, the flow says SC-002\/saved/);
});

test('ui-probe: shoot writes the picture; axe without the file is not run', async (t) => {
  const { dir, uiDir } = uiFolder(t, { 'SC-001-a.html': page('') });
  const browser = fakeBrowser(dir, {});
  const file = path.join(dir, 'shots', 'a b.png');
  const shot = await probe.shoot(null, { cell: 'SC-001', width: 375 }, file, { uiDir, browser });
  assert.strictEqual(shot.ok, true);
  assert.strictEqual(fs.readFileSync(file).subarray(1, 4).toString('latin1'), 'PNG');
  assert.deepStrictEqual(await probe.axe({ evaluate: async () => null }, { file: null }), fs.existsSync(probe.AXE_FILE) ? await probe.axe({ evaluate: async () => null }) : { notRun: 'axe file missing' });
});

test('ui-probe: a real browser finds seeded overflow, console error, wrong state block, small target and tab trap', async (t) => {
  const files = {
    'SC-001-clean.html': page('<h1 data-ui="title">Invoices</h1><p data-when="default" data-ui="list">rows</p><p data-when="empty" data-ui="none" hidden>nothing</p><button data-ui="add">Add invoice</button>'),
    'SC-002-wide.html': page('<div data-ui="table" style="width:900px">wide</div>'),
    'SC-003-error.html': page('<script>console.error("seeded")</script><p>x</p>'),
    'SC-004-state.html': page('<p data-when="default" data-ui="list" hidden>rows</p><p data-when="empty" data-ui="none">nothing</p>'),
    'SC-005-trap.html': page('<input data-ui="name" aria-label="Name" onkeydown="if(event.key===\'Tab\')event.preventDefault()"><button data-ui="go">Go</button>'),
    'SC-006-small.html': page('<button data-ui="del" style="min-height:0;min-width:0;width:12px;height:12px;padding:0;border:0" aria-label="Delete"></button>'),
  };
  const { dir, uiDir } = uiFolder(t, files);
  const browser = await realBrowser(t, dir);
  if (!browser) return;
  const cells = ['SC-001', 'SC-002', 'SC-003', 'SC-004', 'SC-005', 'SC-006'];
  const result = await probe.probe(null, cells, { uiDir, browser, widths: [375], themes: ['light'], axe: false });
  assert.strictEqual(result.views, 12, 'one plain and one pseudo-locale view per cell');
  const rulesOf = (id) => result.problems.filter((item) => item.view.startsWith(id + '@')).map((item) => item.rule + (item.anchor ? ':' + item.anchor : '')).sort();
  assert.deepStrictEqual(rulesOf('SC-001'), []);
  assert.deepStrictEqual(rulesOf('SC-002'), ['B03', 'B03:table', 'B07', 'B07:table'], 'the pseudo-locale view is as wide too');
  assert.deepStrictEqual(rulesOf('SC-003'), ['B01']);
  assert.deepStrictEqual(rulesOf('SC-004'), ['B02', 'B02:none', 'B12'], 'no runtime on this page: the bake hides the block of the other state, the browser does not');
  assert.deepStrictEqual(rulesOf('SC-005'), ['B06:name']);
  assert.deepStrictEqual(rulesOf('SC-006'), ['B05:del']);
  assert.deepStrictEqual(result.measures['SC-001@375/light'].tabOrder, ['add']);
  assert.deepStrictEqual(Object.keys(result.measures['SC-001@375/light'].anchors).sort(), ['add', 'list', 'title'], 'one box per visible anchor');
  assert.strictEqual(result.measures['SC-002@375/light'].anchors.table.w, 900);
  const shot = await probe.shoot(null, { cell: 'SC-001', width: 375, height: 300 }, path.join(dir, 'real.png'), { uiDir, browser });
  assert.ok(shot.ok && shot.bytes > 500);
});

test('openSession.open: a page that does not load in time is a normal rejection, never an unhandled one', async () => {
  const { openSession } = require('../scripts/lib/ui-probe');
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const cdp = {
    on() {},
    waitFor: (method) => new Promise((resolve, reject) => setTimeout(() => reject(new Error(`no ${method} in 10000 ms`)), 5)),
    send: (method) => {
      if (method === 'Target.createTarget') return Promise.resolve({ targetId: 't1' });
      if (method === 'Target.attachToTarget') return Promise.resolve({ sessionId: 's1' });
      if (method === 'Page.navigate') return new Promise((resolve) => setTimeout(() => resolve({}), 60));
      return Promise.resolve({});
    },
  };
  try {
    const session = await openSession(cdp);
    await assert.rejects(session.open('http://127.0.0.1:1/_cells/SC-001'), /no Page\.loadEventFired/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepStrictEqual(unhandled, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

const W_TOKENS = ':root{--color-text:rgb(20, 20, 20);--color-bg:rgb(255, 255, 255);--color-accent:rgb(0, 107, 115);--color-accent-hover:rgb(0, 92, 99);--color-focus:rgb(0, 80, 200);--focus-offset:2px;--shadow-sm:0 1px 2px rgba(0, 0, 0, 0.2);--space-2:8px;--size-print:900px;--size-button:56px}\n[data-theme="dark"]{--color-text:rgb(240, 240, 240);--color-bg:rgb(10, 10, 10)}\n';
const W_KIT = `body{margin:0;font:16px/1.4 sans-serif;color:var(--color-text);background:var(--color-bg)}
.kit-main{padding:var(--space-2)}
.kit-table{border-collapse:collapse;width:100%}
.kit-table td,.kit-table th{padding:4px;text-align:start;overflow-wrap:anywhere}
.kit-button{min-height:32px;min-width:48px;padding:4px 12px;border:1px solid var(--color-accent);background:var(--color-accent);color:var(--color-bg);cursor:pointer;overflow-wrap:anywhere}
.kit-button:hover,
.kit-button.kit-is-hover{background:var(--color-accent-hover);box-shadow:var(--shadow-sm)}
.kit-button:focus-visible,
.kit-button.kit-is-focus{outline:2px solid var(--color-focus);outline-offset:var(--focus-offset)}
.kit-button:active,
.kit-button.kit-is-active{transform:translateY(1px)}
.kit-print-table{width:100%;border-collapse:collapse}
`;
const W_PAGE = (screen, body) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Items</title>
<link rel="stylesheet" href="../kit/tokens.css">
<link rel="stylesheet" href="../kit/kit.css">
<link rel="stylesheet" href="../kit/runtime/shell.css">
</head>
<body data-screen="${screen}">
<main class="kit-main">
${body}
</main>
<script src="../mock/item.js"></script>
<script src="../kit/runtime/data.js"></script>
<script src="../kit/runtime/render.js"></script>
<script src="../kit/runtime/shell.js"></script>
</body>
</html>
`;
const W_LIST = W_PAGE('SC-001', `<h1 data-ui="title" data-copy="item.title">Items</h1>
<table class="kit-table" data-ui="rows">
<thead><tr><th data-copy="item.name">Name</th><th data-copy="item.price">Price</th></tr></thead>
<tbody>
<tr data-each="item"><td data-ui="name" data-bind="item.name"></td><td data-ui="price" data-bind="item.price" data-format="money"></td></tr>
</tbody>
</table>
<p data-ui="when" data-bind="item.seen" data-format="date"></p>
<p data-ui="hint" data-roles="clerk" data-copy="item.hint">Only a clerk sees this</p>
<div data-if="status=open"><button class="kit-button" type="button" data-ui="delete" data-roles="clerk" data-copy="item.delete">Delete</button></div>
<button class="kit-button" type="button" data-ui="save" data-copy="item.save">Save</button>`);
const W_BILL = W_PAGE('SC-030', `<h1 data-ui="title" data-copy="bill.title">Bill</h1>
<table class="kit-print-table" data-ui="lines"><tbody><tr data-each="item"><td data-bind="item.name"></td><td data-bind="item.price" data-format="money"></td></tr></tbody></table>
<p data-ui="total" data-bind="item.price" data-format="money"></p>`);
const W_GALLERY = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Kit: button</title>
<link rel="stylesheet" href="../tokens.css">
<link rel="stylesheet" href="../kit.css">
</head>
<body>
<main>
<section data-kit="button.primary.default"><button class="kit-button" type="button">Save</button></section>
<section data-kit="button.primary.hover"><button class="kit-button kit-is-hover" type="button">Save</button></section>
<section data-kit="button.primary.focus"><button class="kit-button kit-is-focus" type="button">Save</button></section>
<section data-kit="button.primary.active"><button class="kit-button kit-is-active" type="button">Save</button></section>
</main>
</body>
</html>
`;
const W_MAP = { v: 1, now: '2026-03-14T10:30:00Z', locales: ['en-GB', 'pseudo'], themes: ['light'], widths: [320, 1280], roles: [{ id: 'clerk' }, { id: 'viewer' }],
  screens: [{ id: 'SC-001', name: 'item-list', kind: 'screen', roles: ['clerk', 'viewer'] }, { id: 'SC-030', name: 'bill', kind: 'print', roles: [] }] };
const W_FORMATS = { locale: 'en-GB', timeZone: 'Europe/London', currency: 'EUR', patterns: { date: 'dd MMM yyyy', money: '#,##0.00 ¤', number: '#,##0.##' } };
const W_MOCK = {
  default: [{ id: 'A1', name: 'Alder', price: 5, seen: '2026-03-01', status: 'open' }, { id: 'B2', name: 'Birch', price: 1234.5, seen: '2026-03-02', status: 'closed' }],
  many: Array.from({ length: 8 }, (_, i) => ({ id: 'M' + i, name: 'Maple ' + i, price: i, seen: '2026-03-03', status: 'closed' })),
};
const LIST_CELL = 'SC-001?state=default&role=clerk';
const BILL_CELL = 'SC-030?state=default';

/** A small UI folder with the runtime, a list screen, a print cell and a kit gallery of one button. */
function world(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge probe rules-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const uiDir = path.join(dir, 'docs', 'feat', 'ui');
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(uiDir, rel)), { recursive: true }); fs.writeFileSync(path.join(uiDir, rel), text); };
  const read = (rel) => fs.readFileSync(path.join(uiDir, rel), 'utf8');
  const replace = (rel, from, to) => {
    const text = read(rel);
    assert.ok(text.includes(from), `${from} is not in ${rel}`);
    write(rel, text.replace(from, to));
  };
  write('map.json', JSON.stringify(W_MAP));
  write('formats.json', JSON.stringify(W_FORMATS));
  write('copy.json', '{}');
  write('mock/item.js', 'window.__forgeMock = window.__forgeMock || {}; window.__forgeMock.item = {\n' + Object.entries(W_MOCK).map(([k, v]) => JSON.stringify(k) + ': ' + JSON.stringify(v)).join(',\n') + ' };\n');
  write('kit/tokens.css', W_TOKENS);
  write('kit/kit.css', W_KIT);
  write('kit/components/button.html', W_GALLERY);
  write('screens/SC-001-item-list.html', W_LIST);
  write('print/SC-030.html', W_BILL);
  uiInit.copyRuntime({ uiDir });
  write('kit/runtime/data.js', uiRender.dataScript({ map: W_MAP, formats: W_FORMATS, copy: {} }));
  return { dir, uiDir, write, read, replace };
}

async function seeded(t, change, cells, opts) {
  const w = world(t);
  const browser = await realBrowser(t, w.dir);
  if (!browser) return null;
  if (change) change(w);
  const result = await probe.probe(null, cells, Object.assign({ uiDir: w.uiDir, browser, axe: false }, opts));
  result.w = w;
  result.rules = Array.from(new Set(result.problems.map((item) => item.rule))).sort();
  result.lines = result.problems.map((item) => `${item.rule} ${item.view}${item.anchor ? ` anchor "${item.anchor}"` : ''} ${item.msg}`);
  return result;
}

function bakeOf(renderText) {
  const sandbox = { self: {} };
  sandbox.self = sandbox;
  vm.runInNewContext(renderText, sandbox);
  return sandbox.forgeRender.bake;
}

test('ui-probe B07-B12: the clean world gives 0 problems and every rule runs', async (t) => {
  const result = await seeded(t, null, [LIST_CELL, BILL_CELL], { scope: 'kit' });
  if (!result) return;
  assert.deepStrictEqual(result.lines, []);
  assert.deepStrictEqual(result.notRun, ['B04 axe: axe switched off']);
  assert.deepStrictEqual(result.ran, ['B01', 'B02', 'B03', 'B05', 'B06', 'B07', 'B08', 'B09', 'B10', 'B12']);
  assert.deepStrictEqual(result.byRule, {});
  assert.strictEqual(result.views, 4 + 2 + 1 + 1, '4 plain views, 2 pseudo-locale views of the screen, 1 print view, 1 kit file');
  const pdf = fs.readFileSync(path.join(result.w.uiDir, 'review', 'print', 'SC-030_state_default-718.pdf'));
  assert.strictEqual(pdf.subarray(0, 5).toString('latin1'), '%PDF-');
  assert.deepStrictEqual(fs.readdirSync(path.join(result.w.uiDir, 'review', 'print')), ['SC-030_state_default-718.pdf'], 'no other file');
});

test('ui-probe B07: a table cell without wrap makes the long data wider than 320 px', async (t) => {
  const nowrap = (w) => w.replace('kit/kit.css', 'text-align:start;overflow-wrap:anywhere}', 'text-align:start;white-space:nowrap}');
  const result = await seeded(t, nowrap, [LIST_CELL]);
  if (!result) return;
  assert.deepStrictEqual(result.rules, ['B07']);
  assert.ok(result.lines.includes(`B07 ${LIST_CELL}@320/light/pseudo the page is wider than the window: ${result.problems[0].value + 320} px in 320 px`), result.lines.join('\n'));
  assert.ok(result.problems.every((item) => item.view === `${LIST_CELL}@320/light/pseudo`));
  const plain = await seeded(t, (w) => {
    nowrap(w);
    w.replace('kit/runtime/render.js', "if (!type || type === 'text') return stretch(", "if (false) return stretch(");
  }, [LIST_CELL]);
  assert.deepStrictEqual(plain.rules, [], 'without the long-data stretch the same defect is not found: the stretch carries the rule');
});

test('ui-probe B07: a button of fixed width with overflow hidden cuts the text', async (t) => {
  const result = await seeded(t, (w) => w.replace('kit/kit.css', 'cursor:pointer;overflow-wrap:anywhere}', 'cursor:pointer;overflow:hidden;white-space:nowrap;width:var(--size-button)}'), [LIST_CELL]);
  if (!result) return;
  assert.deepStrictEqual(result.rules, ['B07']);
  assert.deepStrictEqual(result.problems.map((item) => [item.view.split('@')[1], item.anchor]), [['320/light/pseudo', 'save'], ['1280/light/pseudo', 'save']]);
  assert.match(result.lines[0], /^B07 SC-001\?state=default&role=clerk@320\/light\/pseudo anchor "save" the text is cut \(\d+ px of text in a \d+ px box, no ellipsis, no title\)$/);
});

test('ui-probe B08: a removed :hover selector and a split :focus-visible rule differ from the drawn states', async (t) => {
  const hover = await seeded(t, (w) => w.replace('kit/kit.css', '.kit-button:hover,\n', ''), [], { scope: 'kit' });
  if (!hover) return;
  assert.deepStrictEqual(hover.rules, ['B08']);
  assert.deepStrictEqual(hover.lines, [
    'B08 kit/components/button.html#button.primary.hover@1280/light the real :hover differs from the drawn state in 2 of 21 properties: background-color rgb(0, 107, 115) / rgb(0, 92, 99); box-shadow none / rgba(0, 0, 0, 0.2) 0px 1px 2px 0px',
    'B08 kit/components/button.html#button.primary.hover@1280/light :hover changes none of the 21 properties',
  ]);
  const focus = await seeded(t, (w) => w.replace('kit/kit.css', '.kit-button:focus-visible,\n.kit-button.kit-is-focus{outline:2px solid var(--color-focus);outline-offset:var(--focus-offset)}',
    '.kit-button:focus-visible{outline:2px solid var(--color-focus)}\n.kit-button.kit-is-focus{outline:2px solid var(--color-focus);outline-offset:var(--focus-offset)}'), [], { scope: 'kit' });
  assert.deepStrictEqual(focus.lines, ['B08 kit/components/button.html#button.primary.focus@1280/light the real :focus-visible differs from the drawn state in 1 of 21 properties: outline-offset 0px / 2px']);
});

test('ui-probe B08: the scope chooses the kit files; a state cell without a drawn element is a problem', async (t) => {
  const flows = await seeded(t, null, [], { scope: 'flows' });
  if (!flows) return;
  assert.deepStrictEqual([flows.ran, flows.views, flows.lines], [[], 0, []], 'only kit/additions/ in --flows');
  const files = await seeded(t, (w) => w.replace('kit/components/button.html', 'kit-button kit-is-active', 'kit-button'), [], { scope: 'files', files: ['kit/components/button.html', 'screens/x.html'] });
  assert.deepStrictEqual(files.ran, ['B08']);
  assert.deepStrictEqual(files.lines, ['B08 kit/components/button.html#button.primary.active@1280/light the cell has no element with class kit-is-active']);
  const na = await seeded(t, (w) => {
    w.replace('kit/components/button.html', 'kit-button kit-is-active', 'kit-button');
    w.write('kit/kit.json', JSON.stringify({ components: { button: { na: { active: 'no press state on touch' } } } }));
  }, [], { scope: 'kit' });
  assert.deepStrictEqual(na.lines, [], 'a state in kit.json na is skipped');
});

test('ui-probe B09: a wide print table and a total hidden in print', async (t) => {
  const wide = await seeded(t, (w) => w.write('kit/kit.css', w.read('kit/kit.css') + '@media print { .kit-print-table { min-width: var(--size-print) } }\n'), [BILL_CELL]);
  if (!wide) return;
  assert.deepStrictEqual(wide.rules, ['B09']);
  assert.ok(wide.problems.some((item) => item.anchor === 'lines' && /^wider than the printed page by \d+ px$/.test(item.msg)), wide.lines.join('\n'));
  assert.ok(wide.problems.every((item) => item.view === `${BILL_CELL}@718/light`));
  const hidden = await seeded(t, (w) => w.write('kit/kit.css', w.read('kit/kit.css') + '@media print { [data-ui="total"] { display: none } }\n'), [BILL_CELL]);
  assert.deepStrictEqual(hidden.lines, [`B09 ${BILL_CELL}@718/light anchor "total" is hidden in print`]);
  const letter = await seeded(t, (w) => w.write('formats.json', JSON.stringify(Object.assign({}, W_FORMATS, { paper: 'Letter' }))), [BILL_CELL]);
  assert.deepStrictEqual([letter.lines, fs.readdirSync(path.join(letter.w.uiDir, 'review', 'print'))], [[], ['SC-030_state_default-739.pdf']]);
});

test('ui-probe B10: a date format that reads the clock and a random row order differ on the second render', async (t) => {
  const NEAR = "if (kind === 'date') return formatDate(value, patterns.date || 'yyyy-MM-dd', table);";
  let render = '';
  const clock = await seeded(t, (w) => {
    w.replace('kit/runtime/render.js', NEAR, "if (kind === 'date') return Math.round((new Date() - new Date(String(value))) / 3600000) + ' h ago';");
    render = w.read('kit/runtime/render.js');
  }, [LIST_CELL], { bake: (tree, o) => bakeOf(render)(tree, o) });
  if (!clock) return;
  assert.deepStrictEqual(clock.rules, ['B10']);
  assert.match(clock.lines[0], /^B10 SC-001\?state=default&role=clerk@1280\/light the second render differs: body at offset \d+ "….*\d+ h ago.*…" \/ "….*\d+ h ago.*…"$/);
  const shuffle = "(function () { var mock = window.__forgeMock || {}; Object.keys(mock).forEach(function (o) { Object.keys(mock[o]).forEach(function (s) { var a = mock[o][s]; for (var i = a.length - 1; i > 0; i -= 1) { var j = Math.floor(Math.random() * (i + 1)); var x = a[i]; a[i] = a[j]; a[j] = x; } }); }); })();\n      ";
  const random = await seeded(t, (w) => w.replace('kit/runtime/shell.js', 'var done = window.forgeRender.render(', shuffle + 'var done = window.forgeRender.render('), ['SC-001?state=many&role=clerk']);
  assert.ok(random.rules.includes('B10'), random.lines.join('\n'));
  assert.ok(random.rules.every((rule) => ['B10', 'B12'].includes(rule)), 'the shuffle runs in the browser only, so B12 may see it too');
});

test('ui-probe B12: a bake without the default role and a bake that ignores data-if differ from the browser', async (t) => {
  const role = await seeded(t, null, ['SC-001?state=default'], { bake: (tree, o) => uiRender.bake(tree, Object.assign({}, o, { cell: Object.assign({}, o.cell, { role: null }) })) });
  if (!role) return;
  assert.deepStrictEqual(role.rules, ['B12']);
  const strip = (node) => { if (node.attrs) delete node.attrs['data-if']; (node.children || []).forEach(strip); };
  const cond = await seeded(t, null, [LIST_CELL], { bake: (tree, o) => { strip(tree); return uiRender.bake(tree, o); } });
  assert.deepStrictEqual(cond.rules, ['B12']);
  assert.match(cond.lines[0], /^B12 SC-001\?state=default&role=clerk@1280\/light bake differs from the browser in \d+ of \d+ lines; first at line \d+: .* \/ .*$/);
  const broken = await seeded(t, null, [LIST_CELL], { bake: () => { throw new Error('no tree'); } });
  assert.deepStrictEqual(broken.lines, [`B12 ${LIST_CELL}@1280/light bake failed: no tree`]);
  assert.ok(!broken.notRun.some((line) => line.startsWith('B12')));
});

test('ui-probe: a failing printToPDF is a B09 not-run line, not a problem; no print cell gives no B09', async (t) => {
  const { dir, uiDir } = uiFolder(t, {});
  fs.mkdirSync(path.join(uiDir, 'print'), { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'print', 'SC-030.html'), page('<p data-ui="total" data-bind="x.total">1</p>'));
  const browser = fakeBrowser(dir, {
    errors: { 'Page.printToPDF': 'Printing is disabled by policy' },
    evaluate: [
      { match: 'document.fonts.ready', value: { html: '<body></body>', anchors: {} }, json: true },
      { match: 'shownKeys', value: { scrollWidth: 718, shown: ['total'], wide: [] }, json: true },
      { match: 'ownBlocks', value: CLEAN, json: true },
    ],
  });
  const result = await probe.probe(null, ['SC-030'], { uiDir, browser, widths: [375], themes: ['light'], axe: false });
  assert.deepStrictEqual(result.problems, []);
  assert.ok(result.notRun.includes('B09 print to PDF: not run: Page.printToPDF: Printing is disabled by policy'), result.notRun.join('; '));
  assert.ok(result.ran.includes('B09'), 'the print measure ran');
  assert.ok(!result.ran.includes('B07'), 'no pseudo-locale view for a print cell');
  const none = await probe.probe(null, ['SC-001'], { uiDir: uiFolder(t, { 'SC-001-a.html': page('') }).uiDir, browser, widths: [375], themes: ['light'], axe: false });
  assert.ok(!none.ran.includes('B09') && none.notRun.every((line) => !line.startsWith('B09')), 'no print cell: B09 does not apply and prints nothing');
});

test('ui-probe: the wide view keeps B10 and B12 in the cache; the runtime is part of the key', async (t) => {
  const w = world(t);
  const browser = await realBrowser(t, w.dir);
  if (!browser) return;
  const ctx = { feature: { dir: path.join(w.dir, 'control', 'feat') } };
  const run = () => probe.probe(ctx, [LIST_CELL], { uiDir: w.uiDir, browser, axe: false });
  const first = await run();
  const cacheDir = path.join(ctx.feature.dir, 'ui', 'cache');
  const entries = fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json')).map((name) => JSON.parse(fs.readFileSync(path.join(cacheDir, name), 'utf8')));
  const wide = entries.find((entry) => entry.view === `${LIST_CELL}@1280/light`);
  assert.deepStrictEqual([wide.v, wide.b10, wide.b12], [probe.CACHE_VERSION, [], []]);
  assert.strictEqual(probe.CACHE_VERSION, 3);
  assert.strictEqual(fs.readdirSync(path.join(cacheDir, 'bake')).length, 1, 'the baked page is kept for packets');
  const second = await run();
  assert.deepStrictEqual([second.ran, second.lines || second.problems], [first.ran, []]);
  w.write('kit/runtime/pin.js', w.read('kit/runtime/pin.js') + '\n');
  await run();
  assert.strictEqual(fs.readdirSync(cacheDir).filter((name) => name.endsWith('.json')).length, entries.length * 2, 'a runtime change gives new keys');
});

test('ui-probe: the clean fixture gives 0 problems in every browser rule on all its cells and flows', async (t) => {
  require('./helpers/store').isolateGit();
  const real = require('./fixtures/10-frontend-track/real-world');
  const packet = require('../scripts/lib/ui-packet');
  const w = real.makeWorld(t);
  w.gen();
  const browser = await realBrowser(t, w.repo.root);
  if (!browser) return;
  const cells = packet.cellsOf(w.ctx).map((cell) => cell.id);
  assert.strictEqual(cells.length, 20);
  const result = await probe.probe(null, cells, { uiDir: w.ui, browser, scope: 'kit', cache: false });
  const lines = result.problems.map((item) => `${item.rule} ${item.view}${item.anchor ? ` anchor "${item.anchor}"` : ''} ${item.msg}`);
  assert.deepStrictEqual(lines, []);
  assert.deepStrictEqual(result.notRun.filter((line) => !/^B04 axe: axe file missing$/.test(line)), []);
  const axe = fs.existsSync(probe.AXE_FILE) ? ['B04'] : [];
  assert.deepStrictEqual(result.ran, ['B01', 'B02', 'B03'].concat(axe, ['B05', 'B06', 'B07', 'B08', 'B10', 'B12']), 'B09 needs a print cell; the fixture has none');
  const map = JSON.parse(fs.readFileSync(path.join(w.ui, 'map.json'), 'utf8'));
  for (const flow of map.flows) {
    const replayed = await probe.replay(null, flow, { uiDir: w.ui, browser });
    assert.deepStrictEqual([flow.id, replayed.ok, replayed.reason], [flow.id, true, ''], 'B11');
  }
});

test('ui-probe: the Tab walk tells elements apart; five links without data-ui are no trap', async () => {
  const links = ['1', '2', '3', '4', '5'].map((key) => JSON.stringify({ id: '<a>', key: Number(key) }));
  const wrap = links.concat(links, links);
  let at = 0;
  const walk = await probe.tabWalk({ tab: async () => wrap[at++] }, 5);
  assert.deepStrictEqual(walk, { order: ['<a>', '<a>', '<a>', '<a>', '<a>'], trap: null });
  at = 0;
  const stuck = Array(20).fill(links[0]);
  assert.deepStrictEqual(await probe.tabWalk({ tab: async () => stuck[at++] }, 5), { order: ['<a>'], trap: '<a>' });
  assert.deepStrictEqual(await probe.tabWalk({ tab: async () => 'name' }, 1), { order: ['name'], trap: 'name' }, 'a plain anchor name still works');
});

test('ui-probe: B03 and B09 print one line per anchor and view', () => {
  const rules = require('../scripts/lib/ui-probe-rules');
  const b03 = probe.judge('v', Object.assign({ errors: 0, trap: null }, CLEAN, { wide: ['total', 'total', 'rows', 'total'] }));
  assert.deepStrictEqual(b03.map((item) => item.anchor), ['total', 'rows']);
  const b09 = rules.judgePrint('p', 718, [], { scrollWidth: 718, shown: [], wide: [{ anchor: 'total', by: 4 }, { anchor: 'total', by: 30 }, { anchor: 'lines', by: 9 }] }, null);
  assert.deepStrictEqual(b09.map((item) => [item.anchor, item.value]), [['total', 30], ['lines', 9]]);
});
