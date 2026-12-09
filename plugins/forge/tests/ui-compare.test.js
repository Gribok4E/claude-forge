'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const cdp = require('../scripts/lib/ui-cdp');
const compare = require('../scripts/lib/ui-compare');
const { makeRepo } = require('./helpers/repo');
const { realBrowsers } = require('./helpers/ui-browser');
const { armFixture, ctxFor, envFor, isolateGit } = require('./helpers/store');

isolateGit();

const STYLE = { color: 'rgb(0, 0, 0)', 'font-size': '16px', 'padding-left': '8px' };

function anchor(id, extra) {
  return Object.assign({ id, component: 'button', name: '', text: id, required: false, disabled: false, bind: null, action: null, visible: true,
    style: Object.assign({}, STYLE), rect: { x: 10, y: 20, w: 200, h: 40 } }, extra);
}

function print(extra) {
  return Object.assign({ title: 'Invoices', headings: ['h1 Invoices'], unanchored: [], tabOrder: ['customer', 'save'], digest: ['heading "Invoices" [level=1]', 'button "Save"'],
    anchors: [anchor('title', { component: 'h1', text: 'Invoices' }), anchor('customer', { component: 'field', required: true, name: 'Customer', text: '' }),
      anchor('row', { component: 'table', text: 'INV-1' }), anchor('row', { component: 'table', text: 'INV-2' }), anchor('save', { text: 'Save', action: 'invoice.save' })] }, extra);
}

function change(fn) {
  const copy = JSON.parse(JSON.stringify(print()));
  fn(copy);
  return copy;
}

function repoWithUi(t, options) {
  const repo = makeRepo();
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo, Object.assign({ feature: 'feat' }, options));
  const uiDir = path.join(repo.top, 'docs', 'feat', 'ui');
  fs.mkdirSync(path.join(uiDir, 'screens'), { recursive: true });
  return { repo, ctx, uiDir };
}

function record(ctx, extra) {
  const data = Object.assign({ v: 1, t: ctx.now().toISOString(), tree: ctx.live.tree(), designHash: null, milestone: 2, all: false, browser: 'Chrome 158',
    cells: 3, groups: [], sabotage: null, verdict: 'green' }, extra);
  fs.mkdirSync(ctx.feature.paths.evidence, { recursive: true });
  fs.writeFileSync(path.join(ctx.feature.paths.evidence, `parity-${data.tree}.json`), JSON.stringify(data));
  return data;
}

test('ui-compare: built-ok gives 0 differences for an equal look with other markup', () => {
  const built = change((p) => {
    p.anchors[0].component = 'div';
    p.anchors[1].style['font-size'] = '16.5px';
    p.anchors[4].rect = { x: 12, y: 23, w: 203, h: 40 };
  });
  assert.deepStrictEqual(compare.compare(print(), built), []);
});

test('ui-compare: built-drift finds each of 10 drifts at its level', () => {
  const drifts = [
    ['contract', 'anchor', (p) => p.anchors.pop()],
    ['contract', 'anchor', (p) => p.anchors.push(anchor('export'))],
    ['contract', 'required', (p) => { p.anchors[1].required = false; }],
    ['contract', 'action', (p) => { p.anchors[4].action = 'invoice.send'; }],
    ['text', 'text', (p) => { p.anchors[4].text = 'Submit'; }],
    ['text', 'name', (p) => { p.anchors[1].name = 'Client'; }],
    ['structure', 'tab order', (p) => p.tabOrder.reverse()],
    ['structure', 'headings', (p) => { p.headings = ['h2 Invoices']; }],
    ['style', 'color', (p) => { p.anchors[4].style.color = 'rgb(1, 0, 0)'; }],
    ['geometry', 'w', (p) => { p.anchors[4].rect.w = 190; }],
  ];
  for (const [level, property, fn] of drifts) {
    const found = compare.compare(print(), change(fn));
    assert.ok(found.some((item) => item.level === level && item.property === property), `${level} ${property}: ${JSON.stringify(found)}`);
  }
  const size = compare.compare(print(), change((p) => { p.anchors[4].style['padding-left'] = '12px'; }));
  assert.deepStrictEqual([size[0].level, size[0].property, size[0].delta], ['style', 'padding-left', '+4px']);
  const digest = compare.compare(print(), change((p) => { p.digest[1] = 'link "Save"'; }));
  assert.deepStrictEqual([digest[0].property, digest[0].approved, digest[0].built], ['accessibility tree', 'button "Save"', 'link "Save"']);
});

test('ui-compare: repeated rows are ordered lists; a control without an anchor is a contract difference', () => {
  const fewer = compare.compare(print(), change((p) => p.anchors.splice(3, 1)));
  assert.deepStrictEqual(fewer.map((item) => [item.level, item.anchor, item.property, item.delta]), [['contract', 'row', 'repeat', '2 -> 1']]);
  const swapped = compare.compare(print(), change((p) => { [p.anchors[2], p.anchors[3]] = [p.anchors[3], p.anchors[2]]; }));
  assert.deepStrictEqual(swapped.map((item) => [item.level, item.anchor, item.approved, item.built]), [['text', 'row', 'INV-1', 'INV-2'], ['text', 'row', 'INV-2', 'INV-1']]);
  const extra = compare.compare(print({ unanchored: ['a "Help"'] }), change((p) => { p.unanchored = ['a "Help"', 'button "Delete all"']; }));
  assert.deepStrictEqual(extra.map((item) => [item.level, item.property, item.built]), [['contract', 'control without an anchor', 'button "Delete all"']]);
});

test('ui-compare: groups join equal differences; only style and geometry can be accepted', () => {
  const all = [];
  for (let n = 1; n <= 30; n += 1) {
    all.push({ cell: 'SC-' + n, level: 'style', anchor: 'row', component: 'table', property: 'padding-left', approved: '8px', built: '12px', delta: '+4px' });
  }
  all.push({ cell: 'SC-1', level: 'contract', anchor: 'save', component: 'button', property: 'anchor', approved: 'present', built: 'missing', delta: 'missing' });
  const groups = compare.group(all);
  assert.deepStrictEqual(groups.map((entry) => [entry.level, entry.component, entry.property, entry.delta, entry.count, entry.cells]),
    [['contract', 'button', 'anchor', 'missing', 1, 1], ['style', 'table', 'padding-left', '+4px', 30, 30]]);
  assert.deepStrictEqual(groups[1].sample, { cell: 'SC-1', anchor: 'row', approved: '8px', built: '12px' });
  compare.accept(groups, [{ id: 'DV-01', component: 'table', property: 'padding-left', delta: '+4px' }, { id: 'DV-02', component: 'button', property: 'anchor', delta: 'missing' }]);
  assert.deepStrictEqual(groups.map((entry) => entry.accepted), [null, 'DV-01']);
});

test('ui-compare: sabotage finds 5 of 5 planted changes; without the contract level it is red', () => {
  assert.deepStrictEqual(compare.PLANTS.map((plant) => plant.name), ['remove-anchor', 'swap-texts', 'drop-required', 'add-button', 'reorder-rows']);
  const pairs = [{ approved: print(), built: print() }];
  assert.deepStrictEqual(compare.sabotagePrints(pairs), { planted: 5, found: 5, missed: [], notPlanted: [] });
  const weak = compare.sabotagePrints(pairs, { levels: ['text', 'structure', 'style', 'geometry'] });
  assert.strictEqual(weak.planted, 5);
  assert.ok(weak.found < 5);
  assert.ok(weak.missed.includes('drop-required') && weak.missed.includes('add-button'));
  const bare = compare.sabotagePrints([{ approved: print({ anchors: [] }), built: print({ anchors: [] }) }]);
  assert.deepStrictEqual([bare.planted, bare.found, bare.notPlanted], [1, 1, ['remove-anchor', 'swap-texts', 'drop-required', 'reorder-rows']]);
});

test('ui-compare: only loopback addresses pass', async (t) => {
  for (const url of ['http://127.0.0.1:5000', 'http://localhost:5000/x', 'http://[::1]:80', 'https://localhost']) assert.strictEqual(compare.isLoopback(url), true, url);
  for (const url of ['http://example.com', 'http://127.0.0.1.evil.test', 'file:///x', 'localhost:5000', '', undefined]) assert.strictEqual(compare.isLoopback(url), false, String(url));
  assert.strictEqual(compare.builtUrl('http://127.0.0.1:5000/', { screen: 'SC-012', state: 'empty', role: 'clerk' }), 'http://127.0.0.1:5000/_cells/SC-012?state=empty&role=clerk');
  const { ctx } = repoWithUi(t);
  await assert.rejects(compare.compareBuilt(ctx, { baseUrl: 'http://example.com', cells: ['SC-001'] }),
    { code: 'EUILOOPBACK', message: 'ui: only loopback addresses are allowed (127.0.0.1, localhost, [::1]). Got: example.com' });
});

test('ui-compare: parity state is none, green, red, and stale for another tree; the lint says what to run', (t) => {
  const { repo, ctx } = repoWithUi(t);
  ctx.gate = { name: 'm2', kind: 'milestone', n: 2, args: [] };
  assert.strictEqual(compare.parityState(ctx, { milestone: 2 }), 'none');
  assert.deepStrictEqual(compare.milestoneLint(ctx), { ok: false, lines: ['UI compare: no record for this milestone. Run: forgectl ui check --built --base-url <loopback url>'] });
  record(ctx, { groups: [{ level: 'style', component: 'table', property: 'padding-left', delta: '+4px', cells: 30, accepted: 'DV-01' }] });
  assert.strictEqual(compare.parityState(ctx, { milestone: 2 }), 'green');
  assert.strictEqual(compare.parityState(ctx, { milestone: 3 }), 'none');
  assert.deepStrictEqual(compare.milestoneLint(ctx), { ok: true, lines: ['UI compare: 3 built cell(s) equal the approved cells (Chrome 158)', 'UI deviation DV-01: table padding-left +4px (30 cell(s))'], notVerified: [] });
  record(ctx, { mustLook: ['SC-001', 'SC-002'], notRun: ['pixels: no compare for 1 view(s): SC-003@1280: the browser gave no picture'] });
  const flagged = compare.milestoneLint(ctx);
  assert.strictEqual(flagged.lines[1], 'UI pixels: the picture of 2 built cell(s) differs from the approved picture. Look at them: forgectl ui page --built');
  assert.strictEqual(flagged.notVerified[0], 'UI compare: pixels: no compare for 1 view(s): SC-003@1280: the browser gave no picture');
  record(ctx, { groups: [{ level: 'style', component: 'table', property: 'padding-left', delta: '+4px', cells: 30, accepted: 'DV-01' }] });
  ctx.gate = { name: 'finish', kind: 'finish', args: [] };
  assert.match(compare.milestoneLint(ctx).lines[0], /does not cover all cells\. Run: forgectl ui check --built --all --sabotage/);
  ctx.gate = undefined;
  assert.strictEqual(compare.milestoneLint(ctx).ok, true, 'no gate: the newest record counts');
  const lint = compare.milestoneLint(ctx, { milestone: 2 });
  assert.strictEqual(lint.ok, true);
  assert.deepStrictEqual(lint.notVerified, [], 'the two --product commands are built: no "not built" line');
  assert.match(compare.PRODUCT_THEME, /^a product theme must read the CSS variables/);
  assert.match(compare.milestoneLint(ctx, { milestone: 3 }).lines[0], /^UI compare: no record for this milestone\./);
  record(ctx, { milestone: 1 });
  assert.deepStrictEqual(compare.milestoneLint(ctx, { milestone: 1 }).notVerified, [compare.PRODUCT_THEME], 'at m1 the product theme is not verified');
  record(ctx, { milestone: 2 });
  assert.match(compare.milestoneLint(ctx, { finish: true }).lines[0], /does not cover all cells/);
  ctx.gate = { name: 'finish', kind: 'finish', args: [] };
  assert.strictEqual(compare.milestoneLint(ctx, { finish: false, milestone: 2 }).ok, true, 'an option wins over the gate');
  ctx.gate = { name: 'm2', kind: 'milestone', n: 2, args: [] };
  record(ctx, { verdict: 'red', groups: [{ level: 'contract', accepted: null }], sabotage: { planted: 5, found: 3 } });
  assert.strictEqual(compare.parityState(ctx, { milestone: 2 }), 'red');
  assert.match(compare.milestoneLint(ctx).lines[0], /^UI compare: red, 1 open group\(s\) of differences; the compare missed 2 planted change\(s\)\./);
  record(ctx, { verdict: 'green' });
  repo.write('src/app.js', 'let a = 1;\n');
  repo.commit('code');
  const later = ctxFor(repo);
  later.gate = ctx.gate;
  assert.strictEqual(compare.parityState(later, { milestone: 2 }), 'stale');
  assert.match(compare.milestoneLint(later).lines[0], /^UI compare: the record is stale/);
});

test('ui-compare: the pixel flag needs more than 0.1 % changed pixels, and a missing or broken picture is not run', () => {
  const picture = (other) => {
    const raw = Buffer.alloc(40 * (1 + 40 * 3), 255);
    for (let y = 0; y < 40; y += 1) raw[y * 121] = 0;
    for (let i = 0; i < other; i += 1) raw[1 + i * 3] = 0;
    const chunk = (type, body) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(body.length, 0);
      head.write(type, 4, 'latin1');
      return Buffer.concat([head, body, Buffer.alloc(4)]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(40, 0);
    header.writeUInt32BE(40, 4);
    header.set([8, 2, 0, 0, 0], 8);
    return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header), chunk('IDAT', require('node:zlib').deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  };
  assert.deepStrictEqual(compare.pixelFlag(picture(0), picture(0)), { flag: false });
  assert.deepStrictEqual(compare.pixelFlag(picture(0), picture(1)), { flag: false }, '1 of 1600 pixels is under the limit');
  assert.deepStrictEqual(compare.pixelFlag(picture(0), picture(2)), { flag: true }, '2 of 1600 pixels is over the limit');
  assert.deepStrictEqual(compare.pixelFlag(null, picture(0)), { notRun: 'the browser gave no picture' });
  assert.match(compare.pixelFlag(Buffer.from('no picture'), picture(0)).notRun, /not a PNG/);
});

test('ui-compare: without a browser the compare is not run and writes no record', async (t) => {
  const { repo, uiDir } = repoWithUi(t);
  fs.writeFileSync(path.join(uiDir, 'screens', 'SC-001-list.html'), '<!doctype html><html><body></body></html>');
  const ctx = ctxFor(repo, { env: envFor(repo, { FORGE_UI_BROWSER: 'none' }) });
  const result = await compare.compareBuilt(ctx, { baseUrl: 'http://127.0.0.1:9', cells: ['SC-001'] });
  assert.deepStrictEqual(result, { verdict: 'not-run', notRun: ['built compare: no Chrome-family browser found'] });
  assert.strictEqual(compare.parityState(ctx, {}), 'none');
});

function cellPage(body) {
  return `<!doctype html><html lang="en" data-screen="SC-001" data-state="default"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Invoices</title>
<style>body{margin:0;font:16px/1.5 sans-serif}button,input{font:inherit;padding:4px 8px;min-height:32px}table{border-collapse:collapse}td{padding:4px 8px}</style></head><body><main>${body}</main></body></html>`;
}

const APPROVED = '<h1 data-ui="title">Invoices</h1><form><label for="c">Customer</label><input id="c" data-ui="customer" required>'
  + '<table><tbody><tr><td data-ui="row">INV-1</td></tr><tr><td data-ui="row">INV-2</td></tr></tbody></table><button type="button" data-ui="save" data-action="invoice.save">Save</button></form>';
const BUILT_OK = APPROVED.replace('<form>', '<form class="mud-form">').replace('<td data-ui="row">INV-1</td>', '<td data-ui="row"><span>INV-1</span></td>');
const BUILT_DRIFT = APPROVED.replace('>Save<', '>Submit<').replace(' required', '').replace('<h1 data-ui="title">', '<h1 data-ui="title" style="color:rgb(200,0,0)">');

test('ui-compare: a real browser compares built pages with approved cells and writes the record', async (t) => {
  const found = realBrowsers();
  if (found.length === 0) return t.skip('no Chrome-family browser on this machine');
  const { ctx, uiDir, repo } = repoWithUi(t);
  const profileDir = path.join(repo.root, 'check-profile');
  fs.mkdirSync(profileDir);
  fs.writeFileSync(path.join(uiDir, 'screens', 'SC-001-list.html'), cellPage(APPROVED));
  let body = BUILT_OK;
  const server = http.createServer((request, response) => {
    response.writeHead(request.url.startsWith('/_cells/SC-001') ? 200 : 404, { 'content-type': 'text/html; charset=utf-8' });
    response.end(request.url.startsWith('/_cells/SC-001') ? cellPage(body) : 'not found');
  });
  try {
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  } catch (err) {
    return t.skip('cannot bind a loopback port here: ' + err.code);
  }
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  const baseUrl = 'http://127.0.0.1:' + server.address().port;
  const check = await cdp.probeBrowser(found[0].path, { profileDir, timeoutMs: 8000, url: baseUrl + '/_cells/SC-001' });
  if (!check.ok) return t.skip('the browser did not start here: ' + check.reason);
  if (check.reach !== true) return t.skip('the browser cannot reach 127.0.0.1 here: ' + check.reachReason);
  const options = { baseUrl, cells: ['SC-001?state=default'], browser: found[0].path, milestone: 1, sabotage: true };
  const green = await compare.compareBuilt(ctx, options);
  assert.deepStrictEqual(green.groups, []);
  assert.deepStrictEqual([green.verdict, green.cells, green.milestone, green.source['SC-001?state=default']], ['green', 1, 1, 'cells-route']);
  assert.deepStrictEqual(green.sabotage, { planted: 5, found: 5, missed: [], notPlanted: [] });
  assert.match(green.browser, /^\w+ \d+$/);
  assert.deepStrictEqual([green.flags, green.mustLook, green.notRun], [{ pixels: 0 }, [], []], 'equal pictures give no pixel flag');
  assert.ok(fs.existsSync(path.join(ctx.feature.paths.evidence, `parity-${green.tree}.json`)));
  assert.strictEqual(compare.parityState(ctx, { milestone: 1 }), 'green');
  body = BUILT_DRIFT;
  const red = await compare.compareBuilt(ctx, Object.assign({}, options, { sabotage: false, all: true }));
  assert.strictEqual(red.verdict, 'red');
  assert.ok(red.levels.contract >= 1 && red.levels.text >= 1 && red.levels.style >= 1, JSON.stringify(red.levels));
  assert.ok(red.groups.some((entry) => entry.level === 'contract' && entry.property === 'required'));
  assert.strictEqual(compare.parityState(ctx, { milestone: 1 }), 'red');
  assert.deepStrictEqual([red.flags, red.mustLook], [{ pixels: 1 }, ['SC-001?state=default']], 'another picture flags the cell for "Must look"');
  return undefined;
});

test('ui-compare: the real step "ui" of verify and the real gate lint read the lint result', async (t) => {
  const steps = require('../scripts/lib/steps');
  const gateparts = require('../scripts/lib/gateparts');
  const { ctx } = repoWithUi(t);
  assert.strictEqual(steps.ADAPTERS.ui.lib, 'ui-compare');
  const step = { id: 'ui', kind: 'adapter' };
  const none = await steps.runStep(ctx, step, { stage: 4 });
  assert.strictEqual(none.status, 'red');
  assert.match(none.reasons[0], /^UI compare: no record for this milestone\. Run: forgectl ui check --built/);
  assert.deepStrictEqual(none.notVerified, []);
  record(ctx, {});
  const green = await steps.runStep(ctx, step, { stage: 4 });
  assert.strictEqual(green.status, 'green', JSON.stringify(green));
  assert.match(green.lines[0], /^UI compare: 3 built cell\(s\) equal the approved cells/);
  assert.strictEqual((await steps.runStep(ctx, step, {})).status, 'green', 'the plugin version on disk does not skip the step');
  ctx.gate = { name: 'm2', kind: 'milestone', n: 2, args: [] };
  const lints = gateparts.optionalLints(ctx, [{ lib: 'ui-compare', fn: 'milestoneLint', args: [] }]);
  assert.strictEqual(lints.length, 1);
  assert.strictEqual(lints[0].run().ok, true);
  ctx.gate = { name: 'm3', kind: 'milestone', n: 3, args: [] };
  assert.strictEqual(lints[0].run().ok, false);
});
