'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cdp = require('../scripts/lib/ui-cdp');
const probe = require('../scripts/lib/ui-probe');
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
    evaluate: [{ match: 'ownBlocks', url: 'SC-002', value: wide, json: true }, { match: 'ownBlocks', value: CLEAN, json: true }],
  });
  const result = await probe.probe(null, ['SC-001', 'SC-002?state=default'], { uiDir, browser });
  assert.strictEqual(result.views, 8);
  assert.strictEqual(result.browser, 'Chrome 158');
  assert.deepStrictEqual(Object.keys(result.measures).slice(0, 4), ['SC-001@375/light', 'SC-001@1280/light', 'SC-001@375/dark', 'SC-001@1280/dark']);
  assert.deepStrictEqual(Array.from(new Set(result.problems.map((item) => item.rule))).sort(), ['B01', 'B03']);
  assert.ok(result.problems.every((item) => item.view.startsWith('SC-002?state=default@')));
  assert.strictEqual(result.problems.length, 8);
  if (!fs.existsSync(probe.AXE_FILE)) assert.ok(result.notRun.includes('B04 axe: axe file missing'));
  for (const name of probe.NOT_BUILT) assert.ok(result.notRun.includes(name + ': not built in this version'));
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
  assert.strictEqual(result.views, 6);
  const rulesOf = (id) => result.problems.filter((item) => item.view.startsWith(id + '@')).map((item) => item.rule + (item.anchor ? ':' + item.anchor : '')).sort();
  assert.deepStrictEqual(rulesOf('SC-001'), []);
  assert.deepStrictEqual(rulesOf('SC-002'), ['B03', 'B03:table']);
  assert.deepStrictEqual(rulesOf('SC-003'), ['B01']);
  assert.deepStrictEqual(rulesOf('SC-004'), ['B02', 'B02:none']);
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
