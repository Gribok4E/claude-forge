'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWorld, kitGreen, flowsGreen, UI, store } = require('./fixtures/10-frontend-track/flow-world');
const { approveFixture } = require('./helpers/store');
const packet = require('../scripts/lib/ui-packet');
const feedback = require('../scripts/lib/ui-feedback');
const ui = require('../scripts/commands/ui');
const handoffLib = require('../scripts/lib/ui-handoff');

/** Run `forgectl ui <argv>` on the world: { code, lines, error }. A refusal gives its exit code and its text as the only line. */
async function run(w, argv) {
  const lines = [];
  w.ctx.out = { line: (text) => lines.push(String(text)), lines: (list) => lines.push(...list.map(String)), finish() {} };
  try {
    const code = await ui.run(w.ctx, argv);
    return { code, lines };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, lines: [err.message], refused: true };
  }
}

function world(t) {
  const w = makeWorld(t);
  w.ctx.uiDeps['ui-probe'] = null;
  w.ctx.uiDeps['ui-page'] = null;
  w.ctx.uiDeps['ui-compare'] = null;
  w.ctx.uiDeps['ui-server'] = null;
  w.ctx.uiDeps.created = null;
  return w;
}

const INIT = { MODES: ['none', 'S-text', 'S', 'flows-only', 'M-existing', 'M'], decideMode: () => ({ mode: 'M', reasons: ['4 screens', '1 new component'], surfaces: { web: 14, email: 2 } }), isLighter: (asked, computed) => ['none', 'S-text', 'S', 'flows-only', 'M-existing', 'M'].indexOf(asked) < ['none', 'S-text', 'S', 'flows-only', 'M-existing', 'M'].indexOf(computed), writeSkeleton() {}, copyRuntime() {}, copySeed: () => ({ files: [], components: 24 }), pickBase: () => null, extract: () => ({ origin: 'seed', found: 0, table: [] }) };

test('ui-command: usage', async (t) => {
  const w = world(t);
  assert.deepStrictEqual(await run(w, []), { code: 2, lines: ['forgectl ui: usage: forgectl ui init | gen | check | shots | page | feedback | needs-design'], refused: true });
  assert.strictEqual((await run(w, ['paint'])).code, 2);
  assert.strictEqual((await run(w, ['gen', '--fast'])).code, 2);
  assert.strictEqual((await run(w, ['gen', '--stubs', '--handoff'])).code, 2);
  assert.strictEqual((await run(w, ['check'])).code, 2);
  assert.strictEqual((await run(w, ['check', '--kit', '--map'])).code, 2);
  assert.strictEqual((await run(w, ['check', '--findings', 'two'])).code, 2);
  assert.strictEqual((await run(w, ['init', '--mode', 'XL'])).code, 2);
  assert.strictEqual((await run(w, ['feedback', 'withdraw', 'FD-001'])).code, 2);
  assert.strictEqual((await run(w, ['feedback', 'paint'])).code, 2);
  assert.match((await run(w, ['check', '--built'])).lines[0], /needs the gate plan approved/);
});

test('ui-command: U01 the gate spec is not approved', async (t) => {
  const w = world(t);
  w.ctx.uiDeps['ui-init'] = INIT;
  packet.setUi(w.ctx, { mode: null });
  w.repo.write('docs/inv/spec.md', '# Spec\n\nchanged after the approval\n');
  w.ctx.reload();
  assert.deepStrictEqual(await run(w, ['init']), { code: 1, lines: ['ui: the gate spec is not approved. The UI track starts after the approval of spec.'], refused: true });
});

test('ui-command: U02 and U03', async (t) => {
  const w = world(t);
  packet.setUi(w.ctx, { mode: null });
  for (const argv of [['gen'], ['check', '--kit'], ['shots'], ['page'], ['feedback', 'list']]) {
    assert.deepStrictEqual(await run(w, argv), { code: 1, lines: ['ui: run "forgectl ui init" first.'], refused: true }, argv.join(' '));
  }
  packet.setUi(w.ctx, { mode: 'none' });
  assert.deepStrictEqual(await run(w, ['gen']), { code: 1, lines: ['ui: this feature has no UI (mode none). If that is wrong: /forge:change "add UI: <what>".'], refused: true });
});

test('ui-command: U04 map.json is not valid', async (t) => {
  const w = world(t);
  w.repo.write(UI + 'map.json', '{ not json');
  for (const argv of [['gen'], ['gen', '--stubs'], ['shots']]) {
    const result = await run(w, argv);
    assert.strictEqual(result.code, 1, argv.join(' '));
    assert.match(result.lines[0], /^ui: map\.json is not valid: map\.json is missing or is not JSON\. Log: .+ui-(gen|shots)-\d+\.log$/);
  }
  w.ctx.uiDeps['ui-map'] = { load() { throw Object.assign(new Error('bad'), { code: 'EUIMAP', problems: ['"v" must be 1', 'roles must be a list', 'flows must be a list'] }); } };
  const result = await run(w, ['gen']);
  assert.match(result.lines[0], /^ui: map\.json is not valid: "v" must be 1 \(\+2 more\)\. Log: /);
  const log = result.lines[0].split('Log: ')[1];
  assert.strictEqual(fs.readFileSync(log, 'utf8'), '"v" must be 1\nroles must be a list\nflows must be a list\n');
});

test('ui-command: U05 a later gate is needed', async (t) => {
  const w = kitGreen(world(t));
  assert.deepStrictEqual((await run(w, ['check', '--flows'])).lines, ['ui: check --flows needs the gate ui-kit approved. Run: forgectl propose ui-kit, then the user types the line that it prints']);
  assert.deepStrictEqual((await run(w, ['gen', '--product'])).lines, ['ui: gen --product needs the gate plan approved. Run: forgectl propose plan, then the user types the line that it prints']);
  assert.deepStrictEqual((await run(w, ['check', '--product'])).lines, ['ui: check --product needs the gate plan approved. Run: forgectl propose plan, then the user types the line that it prints']);
  assert.deepStrictEqual((await run(w, ['check', '--built', '--base-url', 'http://127.0.0.1:5000'])).lines, ['ui: check --built needs the gate plan approved. Run: forgectl propose plan, then the user types the line that it prints']);
});

test('ui-command: U06, U07 and the other refusals of check --built', async (t) => {
  const w = kitGreen(world(t));
  assert.deepStrictEqual(await run(w, ['shots', '--url', 'https://example.com/invoices']), { code: 1, lines: ['ui: only loopback addresses are allowed (127.0.0.1, localhost, [::1]). Got: example.com'], refused: true });
  assert.match((await run(w, ['shots', '--url', 'file:///tmp/x.html'])).lines[0], /only loopback addresses are allowed/);
  w.repo.write('docs/inv/plan.md', '# Plan\n');
  w.commit();
  approveFixture(w.ctx, 'plan', ['docs/inv/plan.md']);
  w.ctx.reload();
  assert.deepStrictEqual((await run(w, ['check', '--built', '--base-url', 'http://10.0.0.5:5000'])).lines, ['ui: only loopback addresses are allowed (127.0.0.1, localhost, [::1]). Got: 10.0.0.5']);
  w.ctx.uiDeps.targets = { guard: () => ({ ok: false, reason: 'open' }) };
  assert.deepStrictEqual(await run(w, ['check', '--built', '--base-url', 'http://localhost:5000']), { code: 1, lines: ['ui: data targets are not confirmed. Run: forgectl targets'], refused: true });
  w.ctx.uiDeps.targets = { guard: () => ({ ok: true }) };
  assert.deepStrictEqual((await run(w, ['check', '--built', '--base-url', 'http://[::1]:5000'])).lines, ['ui check --built: no approved ui-flows set for this hash. Run: forgectl propose ui-flows, then the user types the line that it prints']);
  const shape = 'Write it in the plan step. Shape: { "v": 1, "tokens": "<path>.css", "copy": "<path with {locale}>.json" or null, "roots": ["<folder>"] }';
  assert.deepStrictEqual(await run(w, ['gen', '--product']), { code: 1, lines: [`ui gen --product: no docs/inv/ui/product.json. ${shape}`], refused: true });
  assert.deepStrictEqual(await run(w, ['check', '--product']), { code: 1, lines: [`ui check --product: no docs/inv/ui/product.json. ${shape}`], refused: true });
});

test('ui-command: check --built with a compare module', async (t) => {
  const w = flowsGreen(world(t));
  approveFixture(w.ctx, 'ui-flows', [w.FLOWS_KEY]);
  w.repo.write('docs/inv/plan.md', '# Plan\n');
  approveFixture(w.ctx, 'plan', ['docs/inv/plan.md']);
  w.ctx.reload();
  w.ctx.uiDeps.targets = { guard: () => ({ ok: true }) };
  const missing = await run(w, ['check', '--built', '--base-url', 'http://127.0.0.1:5000']);
  assert.deepStrictEqual(missing, { code: 1, lines: ['ui check --built: not run: the compare module is not in this plugin copy.'] });
  const record = { tree: 'c10335', cells: 3, browser: 'Chrome 158', levels: { contract: 0, text: 0, structure: 0, style: 2, geometry: 0 }, groups: [{ component: 'table', property: 'padding-left', delta: '+4px', cells: 3 }], sabotage: { planted: 5, found: 3, missed: ['swap two texts', 'add a button'] }, verdict: 'green' };
  let asked = null;
  w.ctx.uiDeps['ui-compare'] = { compareBuilt: async (ctx, options) => { asked = options; return record; } };
  const green = await run(w, ['check', '--built', '--all', '--base-url', 'http://127.0.0.1:5000']);
  assert.strictEqual(green.code, 0);
  assert.deepStrictEqual(asked, { baseUrl: 'http://127.0.0.1:5000', all: true, sabotage: false, milestone: null, shotsDir: path.join(w.ui, 'review', 'built') });
  assert.strictEqual(green.lines[0], 'ui check --built: GREEN  3 cells on Chrome 158');
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.parity-recorded').data, { ok: true, tree: 'c10335', designHash: null, milestone: null, verdict: 'green', groups: 1, sabotage: '3/5' });
  assert.strictEqual(store.events(w.ctx, { type: 'ui.deviation-accepted' }).length, 0, 'an open group is no accepted deviation');
  record.groups = [{ component: 'table', property: 'padding-left', delta: '+4px', cells: 3, accepted: 'DV-01' }, { component: 'table', property: 'padding-top', delta: '+4px', cells: 3, accepted: 'DV-01' }];
  record.mustLook = ['SC-012?state=default'];
  const accepted = await run(w, ['check', '--built', '--base-url', 'http://127.0.0.1:5000']);
  assert.ok(accepted.lines.includes('pixels: the picture of 1 cell differs from the approved picture (a flag, not a difference): SC-012?state=default. Look at them: forgectl ui page --built'));
  await run(w, ['check', '--built', '--base-url', 'http://127.0.0.1:5000']);
  assert.deepStrictEqual(store.events(w.ctx, { type: 'ui.deviation-accepted' }).map((event) => event.data), [{ id: 'DV-01', milestone: null }], 'one event per deviation and milestone, also after a second run');
  record.groups = [{ component: 'table', property: 'padding-left', delta: '+4px', cells: 3 }];
  delete record.mustLook;
  const before = store.events(w.ctx, { type: 'ui.parity-recorded' }).length;
  w.ctx.uiDeps['ui-compare'] = { compareBuilt: async () => ({ verdict: 'not-run', notRun: ['built compare: no Chrome-family browser found'] }) };
  assert.deepStrictEqual(await run(w, ['check', '--built', '--base-url', 'http://127.0.0.1:5000']), { code: 1, lines: ['ui check --built: not run: built compare: no Chrome-family browser found. No parity record was written.'] });
  assert.strictEqual(store.events(w.ctx, { type: 'ui.parity-recorded' }).length, before, 'a run that did not happen records no parity');
  assert.strictEqual(store.lastEvent(w.ctx, 'ui.checked').data.ok, false);
  w.ctx.uiDeps['ui-compare'] = { compareBuilt: async () => { throw Object.assign(new Error('ui: only loopback addresses are allowed (127.0.0.1, localhost, [::1]). Got: example.com'), { code: 'EUILOOPBACK' }); } };
  assert.deepStrictEqual(await run(w, ['check', '--built', '--base-url', 'http://127.0.0.1:5000']), { code: 1, lines: ['ui: only loopback addresses are allowed (127.0.0.1, localhost, [::1]). Got: example.com'], refused: true });
  w.ctx.uiDeps['ui-compare'] = { compareBuilt: async (ctx, options) => { asked = options; return record; } };
  const sabotage = await run(w, ['check', '--built', '--sabotage', '--base-url', 'http://127.0.0.1:5000']);
  assert.strictEqual(sabotage.code, 1);
  assert.strictEqual(sabotage.lines[sabotage.lines.length - 1], 'ui check --built --sabotage: the compare missed 2 of 5 planted changes: swap two texts, add a button. The parity record is red.');
});

test('ui-command: the parity event of check --built proves the done-list items ui-parity and ui-sabotage in the real done list', async (t) => {
  const donelist = require('../scripts/lib/donelist');
  const all = donelist.load(path.resolve(__dirname, '..'));
  const pick = (facts) => donelist.itemsFor(all, { tier: 'M', gate: 'm1', facts }).map((entry) => entry.item).filter((item) => /^ui-/.test(item.key));
  const items = pick({ 'has-ui': true });
  assert.deepStrictEqual(items.map((item) => item.key), ['ui-parity', 'ui-sabotage']);
  assert.deepStrictEqual(pick({ 'has-ui': false }), []);
  const w = flowsGreen(world(t));
  approveFixture(w.ctx, 'ui-flows', [w.FLOWS_KEY]);
  w.repo.write('docs/inv/plan.md', '# Plan\n');
  approveFixture(w.ctx, 'plan', ['docs/inv/plan.md'], { milestones: 2 });
  w.ctx.reload();
  w.ctx.uiDeps.targets = { guard: () => ({ ok: true }) };
  const record = { tree: 'c10335', cells: 3, browser: 'Chrome 158', levels: {}, groups: [], sabotage: null, verdict: 'green' };
  w.ctx.uiDeps['ui-compare'] = { compareBuilt: async () => record };
  const states = (tree) => {
    const opts = { tree, tier: 'M', gate: 'm1', facts: { 'has-ui': true }, stage: 4 };
    return items.map((item) => donelist.proofState(item, store.events(w.ctx), opts));
  };
  assert.deepStrictEqual(states('c10335'), ['open', 'open']);
  assert.strictEqual((await run(w, ['check', '--built', '--base-url', 'http://127.0.0.1:5000'])).code, 0);
  assert.strictEqual(store.lastEvent(w.ctx, 'ui.parity-recorded').data.milestone, 1);
  assert.deepStrictEqual(states('c10335'), ['proven', 'open'], 'a run with no --sabotage does not prove ui-sabotage');
  record.sabotage = { planted: 5, found: 5, missed: [] };
  assert.strictEqual((await run(w, ['check', '--built', '--sabotage', '--base-url', 'http://127.0.0.1:5000'])).code, 0);
  assert.deepStrictEqual(states('c10335'), ['proven', 'proven']);
  record.sabotage = null;
  assert.strictEqual((await run(w, ['check', '--built', '--base-url', 'http://127.0.0.1:5000'])).code, 0);
  assert.deepStrictEqual(states('c10335'), ['proven', 'proven'], 'a later run with no --sabotage keeps the sabotage proof of this tree');
  assert.deepStrictEqual(states('other'), ['stale', 'stale']);
  record.verdict = 'red';
  assert.strictEqual((await run(w, ['check', '--built', '--base-url', 'http://127.0.0.1:5000'])).code, 1);
  assert.strictEqual(states('c10335')[0], 'open');
});

test('ui-command: needs-design records the event and names the next steps', async (t) => {
  const w = world(t);
  const usage = 'forgectl ui: usage: forgectl ui needs-design --task <T-nnn> --screen <SC-nnn> --what "<text>"';
  for (const argv of [[], ['--task', 'T-014', '--screen', 'SC-016'], ['--task', '14', '--screen', 'SC-016', '--what', 'x'], ['--task', 'T-014', '--screen', 'upload', '--what', 'x'], ['--task', 'T-014', '--screen', 'SC-016', '--what', ' '], ['x', '--task', 'T-014', '--screen', 'SC-016', '--what', 'x']]) {
    assert.deepStrictEqual(await run(w, ['needs-design'].concat(argv)), { code: 2, lines: [usage], refused: true }, argv.join(' '));
  }
  assert.strictEqual(store.events(w.ctx, { type: 'ui.needs-design' }).length, 0);
  const done = await run(w, ['needs-design', '--task', 'T-014', '--screen', 'SC-016', '--what', 'no state for  a failed upload ' + 'x'.repeat(300)]);
  assert.strictEqual(done.code, 0);
  assert.match(done.lines[0], /^ui needs-design: recorded for SC-016 \(task T-014\): no state for a failed upload x+$/);
  assert.strictEqual(done.lines[1], 'The builder does not invent UI. Run: forgectl incident. Then the user types: /forge:change "add UI: <what>"');
  const data = store.lastEvent(w.ctx, 'ui.needs-design').data;
  assert.deepStrictEqual([data.task, data.screen, data.what.length, data.what.slice(0, 30)], ['T-014', 'SC-016', 200, 'no state for a failed upload x']);
});

test('ui-command: init', async (t) => {
  const w = world(t);
  packet.setUi(w.ctx, { mode: null });
  w.ctx.uiDeps['ui-init'] = null;
  assert.match((await run(w, ['init'])).lines[0], /^ui init: not run: the init module is not in this plugin copy/);
  w.ctx.uiDeps['ui-init'] = INIT;
  assert.deepStrictEqual(await run(w, ['init', '--mode', 'S']), { code: 1, lines: ['ui init: --mode S is lighter than the computed mode M (4 screens, 1 new component).'], refused: true });
  const done = await run(w, ['init', '--extract']);
  assert.strictEqual(done.code, 0);
  assert.strictEqual(done.lines[0], 'ui init: mode M (existing product), kit seed 24 components, looks 0');
  assert.strictEqual(done.lines[1], 'surfaces in spec: web 14, email 2');
  assert.ok(done.lines.includes('ui init: no kit found to extract (looked for CSS variables, Tailwind @theme, --bs-*, MudTheme). The mode stays M with origin "seed"; confirm the token table in the brief.'));
  assert.strictEqual(done.lines[done.lines.length - 1], 'next: forgectl next   (guide ui, step U1 brief)');
  const record = store.control(w.ctx).extra.ui;
  assert.deepStrictEqual({ mode: record.mode, kitOrigin: record.kitOrigin, step: record.step, gate: record.gate, round: record.round, docsUi: record.docsUi }, { mode: 'M', kitOrigin: 'seed', step: 'U1', gate: 'ui-kit', round: 1, docsUi: 'docs/inv/ui' });
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.inited').data, { mode: 'M', kitOrigin: 'seed', surfaces: { web: 14, email: 2 }, browser: null, fallback: 1 });
  const events = store.events(w.ctx, { type: 'ui.inited' }).length;
  const again = await run(w, ['init']);
  assert.match(again.lines[0], /^ui init: already done\. mode M, step U1, gate ui-kit, round 1$/);
  assert.strictEqual(store.events(w.ctx, { type: 'ui.inited' }).length, events, 'a second call changes nothing');
});

test('ui-command: init mode none', async (t) => {
  const w = world(t);
  packet.setUi(w.ctx, { mode: null });
  w.ctx.uiDeps['ui-init'] = Object.assign({}, INIT, { decideMode: () => ({ mode: 'none', reasons: ['the spec names no UI surface'], surfaces: {} }) });
  const result = await run(w, ['init']);
  assert.deepStrictEqual(result.lines, ['ui init: mode none (the spec names no UI surface). No UI track.', 'next: forgectl next']);
  assert.strictEqual(store.control(w.ctx).extra.ui.mode, 'none');
});

test('ui-command: gen', async (t) => {
  const w = world(t);
  const first = await run(w, ['gen']);
  assert.strictEqual(first.code, 0);
  assert.strictEqual(first.lines[0], 'ui gen: 7 files written, 0 unchanged');
  assert.ok(first.lines.includes('cells: 3 (2 screens), kit gallery cells: 1'));
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.generated').data, { form: 'base', files: 7, cells: 3, check: false, stale: 0 });
  assert.deepStrictEqual((await run(w, ['gen', '--check'])).lines, ['ui gen --check: 7 files up to date']);
  fs.appendFileSync(path.join(w.ui, 'screens.md'), 'hand edit\n');
  fs.appendFileSync(path.join(w.ui, 'flows.md'), 'hand edit\n');
  assert.deepStrictEqual(await run(w, ['gen', '--check']), { code: 1, lines: ['ui gen --check: stale or hand-edited: flows.md (+1 more). Run: forgectl ui gen'] });
  w.ctx.uiDeps['ui-tokens'].build = () => ({ css: '', vars: 0, contrast: [], errors: ['kit/tokens/base.tokens.json color.accent: alias cycle'] });
  assert.deepStrictEqual(await run(w, ['gen']), { code: 1, lines: ['ui gen: token error: kit/tokens/base.tokens.json color.accent: alias cycle'], refused: true });
  delete w.ctx.uiDeps['ui-tokens'].build;
  assert.deepStrictEqual((await run(w, ['gen', '--stubs'])).lines, ['ui gen --stubs: 0 stubs written, 2 files kept (they have a design)']);
  assert.deepStrictEqual((await run(w, ['gen', '--handoff'])).lines, ['ui gen --handoff: 5 files written, 0 unchanged']);
  fs.appendFileSync(path.join(w.ui, 'handoff', 'e2e.md'), 'hand edit\n');
  assert.deepStrictEqual(await run(w, ['gen', '--handoff', '--check']), { code: 1, lines: ['ui gen --handoff --check: stale or hand-edited: handoff/e2e.md. Run: forgectl ui gen --handoff'] });
});

test('ui-command: check --kit green, red, output size, event', async (t) => {
  const w = world(t);
  w.gen();
  const green = await run(w, ['check', '--kit']);
  assert.strictEqual(green.code, 0);
  assert.match(green.lines[0], /^ui check --kit: GREEN {2}0 problems \(2 cells, 0 views, \d+\.\d s\)$/);
  assert.strictEqual(green.lines[1], 'browser: none. not run: browser checks B01-B12: the probe module is not in this plugin copy');
  const event = store.lastEvent(w.ctx, 'ui.checked').data;
  assert.strictEqual(event.ok, true);
  assert.strictEqual(event.hash, w.hash('ui-kit'));
  assert.deepStrictEqual(event.notRun, ['browser checks B01-B12: the probe module is not in this plugin copy']);
  w.lint.kit = Array.from({ length: 100 }, (v, i) => ({ rule: 'L04', file: 'kit/components/button.css', line: i + 1, msg: 'raw colour' }));
  const red = await run(w, ['check', '--kit']);
  assert.strictEqual(red.code, 1);
  assert.match(red.lines[0], /^ui check --kit: RED {2}100 problems in 1 file /);
  assert.strictEqual(red.lines[1], 'L04 kit/components/button.css:1 raw colour');
  assert.ok(red.lines.length <= 40, `${red.lines.length} lines`);
  assert.ok(red.lines.includes('... and 70 more'));
  const log = red.lines[red.lines.length - 1].replace(/^log: /, '');
  assert.strictEqual(fs.readFileSync(log, 'utf8').split('\n').filter((line) => line.startsWith('L04')).length, 100, 'the full list is in the log');
  w.lint.kit = [];
  w.ctx.uiDeps['ui-probe'] = { probe: async () => ({ views: 16, problems: [{ rule: 'B03', view: 'SC-012?state=default&role=clerk @320', anchor: 'toolbar', msg: 'overflow by 46 px' }], notRun: [], measures: { 'SC-012?state=default&role=clerk': { title: { 1280: { y: 12 } } } }, browser: 'Chrome 158' }) };
  const browser = await run(w, ['check', '--kit']);
  assert.strictEqual(browser.code, 1);
  assert.strictEqual(browser.lines[1], 'B03 SC-012?state=default&role=clerk @320 anchor "toolbar" overflow by 46 px');
  assert.strictEqual(browser.lines[2], 'browser: Chrome 158. not run: none');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(w.control, 'measures.json'), 'utf8')), { 'SC-012?state=default&role=clerk': { title: { 1280: { y: 12 } } } }, 'the measured boxes are kept for the packets');
  const json = await run(w, ['check', '--kit', '--json']);
  assert.strictEqual(JSON.parse(json.lines[0]).ok, false);
  w.ctx.uiDeps['ui-probe'] = { probe: async () => ({ views: 2, problems: [], notRun: [], browser: 'Chrome 158', measures: {
    'SC-014?state=default&role=clerk@375/light': { anchors: { total: { x: 16, y: 640, w: 343, h: 24 } }, tabOrder: [] },
    'SC-014?state=default&role=clerk@375/dark': { anchors: { total: { x: 0, y: 0, w: 1, h: 1 } } },
  } }) };
  await run(w, ['check', '--kit']);
  const kept = JSON.parse(fs.readFileSync(path.join(w.control, 'measures.json'), 'utf8'));
  assert.deepStrictEqual(kept['SC-014?state=default&role=clerk'], { total: { 375: { width: 343, height: 24, x: 16, y: 640, w: 343, h: 24 } } }, 'probe views become cell > anchor > width boxes (light theme)');
  assert.ok(kept['SC-012?state=default&role=clerk'], 'boxes of an earlier check stay');
  w.ctx.uiDeps['ui-lint'] = null;
  const none = await run(w, ['check', '--map']);
  assert.strictEqual(none.code, 1, 'no lint module: the check is red, not green');
  assert.match(none.lines[1], /not run: source rules: the lint module is not in this plugin copy/);
});

test('ui-command: check --files, --map and --flows', async (t) => {
  const w = flowsGreen(world(t));
  let asked = null;
  w.ctx.uiDeps['ui-lint'].lintFiles = (ctx, files) => { asked = files; return { ok: true, problems: [] }; };
  const files = await run(w, ['check', '--files', 'docs/inv/ui/screens/SC-014-invoice-edit.html,screens/SC-012-invoice-list.html']);
  assert.strictEqual(files.code, 0);
  assert.deepStrictEqual(asked, ['screens/SC-014-invoice-edit.html', 'screens/SC-012-invoice-list.html']);
  assert.match(files.lines[0], /^ui check --files: GREEN {2}0 problems \(3 cells/);
  assert.strictEqual((await run(w, ['check', '--map'])).code, 0);
  assert.strictEqual((await run(w, ['check', '--flows'])).code, 0);
  assert.strictEqual(store.lastEvent(w.ctx, 'ui.checked').data.hash, w.hash('ui-flows'));
  w.repo.write(UI + 'kit/components/button.css', '.kit-button { color: var(--color-text); }\n');
  const red = await run(w, ['check', '--flows']);
  assert.strictEqual(red.code, 1, red.lines.join(' / '));
  assert.ok(red.lines.includes('an approved kit file changed. New parts belong in kit/additions/. To change the approved kit the user types: /forge:change "<what>".'), red.lines.join(' / '));
  w.setMap((map) => { map.flows.pop(); });
  assert.ok((await run(w, ['check', '--map'])).lines.includes('map cut since ui-kit: flow FL-002 removed'));
});

test('ui-command: shots and check --findings', async (t) => {
  const w = world(t);
  w.gen();
  const shots = await run(w, ['shots']);
  assert.strictEqual(shots.code, 0);
  assert.strictEqual(shots.lines[0], 'ui shots: round 1, 1 packet, 3 cells, 0 pictures, canary on');
  assert.strictEqual(shots.lines[1], 'packet-1 flow FL-001 FL-002 (3 cells)  docs/inv/ui/review/round-1/packet-1');
  assert.strictEqual(shots.lines[shots.lines.length - 1], 'ui shots: no browser. Packets hold baked HTML only; reviewers cannot judge the look.');
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.shot').data, { round: 1, packets: 1, cells: 3, canary: true });
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(w.control, 'rounds', '1', 'rank.json'), 'utf8'))), ['X', 'Y', 'Z']);
  assert.deepStrictEqual((await run(w, ['check', '--findings', '4'])).lines, ['ui check --findings: no packet folder for round 4. Run: forgectl ui shots']);
  fs.writeFileSync(path.join(w.ui, 'review', 'round-1', 'findings-review-1.txt'), 'major | SC-012?state=default&role=clerk#title @375 | none | The title wraps to 3 lines | Shorten it\n');
  const checked = await run(w, ['check', '--findings', '1']);
  assert.strictEqual(checked.code, 1);
  assert.strictEqual(checked.lines[0], 'ui check --findings: round 1, raised 1, kept 1, dropped 0');
  assert.strictEqual(checked.lines[checked.lines.length - 1], 'ui check --findings: packet 1 missed both seeded defects. Start a fresh forge:ui-reviewer on the same packet.');
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.findings-checked').data, { round: 1, raised: 1, kept: 1, dropped: 0, canaryMissed: 1, reviewed: 1 });
  const url = await run(w, ['shots', '--url', 'http://localhost:5000/invoices']);
  assert.deepStrictEqual(url, { code: 1, lines: ['ui shots: not run: the probe module is not in this plugin copy'] });
});

test('ui-command: page', async (t) => {
  const w = world(t);
  w.gen();
  assert.deepStrictEqual(await run(w, ['page']), { code: 1, lines: ['ui page: not run: the review page module is not in this plugin copy. Use: forgectl ui page --text'] });
  const text = await run(w, ['page', '--text']);
  assert.strictEqual(text.code, 0);
  assert.strictEqual(text.lines[0], 'ui page --text: gate ui-kit, round 1, 3 cells, must look 2');
  assert.strictEqual(text.lines[1], 'must look: SC-012?state=default&role=clerk  docs/inv/ui/screens/SC-012-invoice-list.html');
  assert.deepStrictEqual((await run(w, ['page', '--stop'])).lines, ['ui page: no review server is recorded']);
  const cellIds = ['SC-012?state=default&role=clerk', 'SC-012?state=empty&role=clerk', 'SC-014?state=default&role=clerk'];
  w.ctx.uiDeps['ui-page'] = { build: () => ({ file: path.join(w.ui, 'review', 'index.html'), fileUrl: require('node:url').pathToFileURL(path.join(w.ui, 'review', 'index.html')).href, cells: cellIds, mustLook: [cellIds[0]], changed: [] }) };
  const none = await run(w, ['page']);
  assert.strictEqual(none.lines[1], 'ui page: cannot bind a loopback port (the server module is not in this plugin copy). Use the file link below; doctor prints the sandbox lines.');
  const started = [];
  const record = { pid: 4711, port: 47811, token: '0123' };
  w.ctx.uiDeps['ui-server'] = {
    start: async (options) => { started.push(options); return Object.assign({ url: 'http://127.0.0.1:47811/review/index.html?t=0123', reused: started.length > 1 }, record); },
    info: () => record,
    stop: async () => ({ stopped: true }),
  };
  const added = [];
  w.ctx.uiDeps.created = { add(ctx, entry) { added.push(entry); return { id: 'c1' }; }, startedAt: () => 'Mon Dec  7 10:00:00 2026' };
  const first = await run(w, ['page']);
  assert.deepStrictEqual(started[0], { root: w.ui, stateDir: w.control, round: 1, gate: 'ui-kit' });
  assert.deepStrictEqual(added, [{ scope: 'feature', kind: 'process', ref: '4711', pid: 4711, meta: { purpose: 'ui review server', stop: 'forgectl ui page --stop', startedAt: 'Mon Dec  7 10:00:00 2026' } }]);
  assert.doesNotThrow(() => require('../scripts/lib/created').add(w.ctx, added[0]), 'the entry is valid for the real created.add');
  assert.deepStrictEqual((await run(w, ['page', '--stop'])).lines, ['ui page: stop sent to the review server']);
  w.ctx.uiDeps['ui-server'].stop = async () => ({ stopped: false });
  assert.deepStrictEqual((await run(w, ['page', '--stop'])).lines, ['ui page: the review server does not answer. It is already stopped.']);
  assert.strictEqual(first.lines[0], 'ui page: round 1 of gate ui-kit, 3 cells, must look 1');
  assert.match(first.lines[1], /^open: http:\/\/127\.0\.0\.1:47811\/review\/index\.html\?t=0123 /);
  assert.match(first.lines[2], /^fallback: file:\/\/\/.+\/docs\/inv\/ui\/review\/index\.html {2}\(feedback by "Copy feedback"\)$/);
  assert.strictEqual(first.lines[3], 'The page waits for you. Send your comments on the page, then tell Claude "sent".');
  assert.strictEqual(first.lines.length, 4, 'with no ui.inited event there is no start to measure from');
  assert.strictEqual(store.events(w.ctx, { type: 'ui.step-done' }).length, 0);
  w.ctx.append('ui.inited', { mode: 'M', kitOrigin: 'seed', surfaces: {}, browser: null, fallback: 1 });
  w.ctx.append('agent.started', { agent: 'forge:designer' });
  w.ctx.append('agent.started', { agent: 'forge:ui-reviewer' });
  const manifest = JSON.parse(fs.readFileSync(path.join(w.control, 'rounds', '1', 'manifest.json'), 'utf8'));
  assert.strictEqual(manifest.gate, 'ui-kit');
  assert.strictEqual(manifest.cells, 3);
  assert.ok(fs.existsSync(path.join(w.control, 'rounds', '1', 'files', 'kit', 'components', 'button.css')), 'the presented sources are copied');
  assert.strictEqual(store.events(w.ctx, { type: 'ui.round-opened' }).length, 1);
  await run(w, ['page']);
  assert.strictEqual(store.events(w.ctx, { type: 'ui.round-opened' }).length, 1, 'an unchanged set opens no new round');
  assert.strictEqual(added.length, 1, 'a reused server is not recorded twice');
  w.repo.write(UI + 'kit/components/button.css', '.kit-button { color: var(--color-text); }\n');
  const second = await run(w, ['page']);
  assert.strictEqual(second.lines[0], 'ui page: round 2 of gate ui-kit, 3 cells, must look 1, changed since round 1: 3');
  assert.strictEqual(second.lines[4], 'measured: round 2 took less than 1 min and 2 agent starts');
  const done = store.lastEvent(w.ctx, 'ui.step-done').data;
  assert.deepStrictEqual([done.round, done.agents, typeof done.ms, done.ms >= 0], [2, 2, 'number', true]);
  await run(w, ['page']);
  assert.strictEqual(store.events(w.ctx, { type: 'ui.step-done' }).length, 1, 'a round that is shown again is not measured twice');
  assert.strictEqual(store.lastEvent(w.ctx, 'ui.round-opened').data.round, 2);
  assert.strictEqual(store.control(w.ctx).extra.ui.round, 2);
  w.ctx.uiDeps['ui-server'].start = async () => { throw Object.assign(new Error('EPERM: bind'), { code: 'EUIPORT' }); };
  const blocked = await run(w, ['page']);
  assert.strictEqual(blocked.code, 0);
  assert.strictEqual(blocked.lines[1], 'ui page: cannot bind a loopback port (EPERM: bind). Use the file link below; doctor prints the sandbox lines.');
});

test('ui-command: feedback', async (t) => {
  const w = world(t);
  w.gen();
  assert.deepStrictEqual((await run(w, ['feedback', 'import'])).lines, ['ui feedback import: the page has no sent comments yet. Ask the user to press Send, or save the pasted block as docs/inv/ui/review/inbox.txt.']);
  w.sent([{ n: 1, cell: 'SC-014?state=default', anchor: 'total', kind: 'content', weight: 'must', text: 'Total must show the currency' }]);
  const imported = await run(w, ['feedback', 'import']);
  assert.strictEqual(imported.lines[0], 'ui feedback import: 1 comment of round 1 (1 must), via page');
  assert.strictEqual(imported.lines[1], 'FD-001 must SC-014?state=default#total "Total must show the currency"');
  assert.match((await run(w, ['feedback', 'list'])).lines[1], /^FD-001 must SC-014\?state=default#total "Total must show the currency" {2}docs\/inv\/ui\/screens\/SC-014-invoice-edit\.html\?state=default$/);
  const open = await run(w, ['feedback', 'verify']);
  assert.strictEqual(open.code, 1, 'exit 1 while a must comment is open');
  assert.deepStrictEqual(open.lines, [
    'ui feedback verify: 1 comment of round 1',
    'fixed 0 (cell hash changed, 0 asserts pass)   open 1   question answered 0   withdrawn 0',
    'open: FD-001 must SC-014?state=default#total "Total must show the currency"  cell did not change',
  ]);
  assert.deepStrictEqual(await run(w, ['feedback', 'withdraw', 'FD-031', '--reason', 'the user said so']), { code: 1, lines: ['ui feedback withdraw: FD-031 is not a user comment.'], refused: true });
  assert.deepStrictEqual(await run(w, ['feedback', 'revert', 'SC-014?state=default']), { code: 1, lines: ['ui feedback revert: no round copy holds SC-014?state=default.'], refused: true });
  w.repo.write(UI + 'screens/SC-014-invoice-edit.html', fs.readFileSync(path.join(w.ui, 'screens', 'SC-014-invoice-edit.html'), 'utf8').replace('119.00', '119.00 EUR'));
  const fixed = await run(w, ['feedback', 'verify']);
  assert.strictEqual(fixed.code, 0);
  assert.strictEqual(fixed.lines[1], 'fixed 1 (cell hash changed, 0 asserts pass)   open 0   question answered 0   withdrawn 0');
  assert.deepStrictEqual((await run(w, ['feedback', 'cards'])).lines, ['ui feedback cards: 1 card for the next round', 'comment FD-001 fixed: SC-014?state=default "Total must show the currency"']);
  assert.strictEqual(feedback.openMust(w.ctx), 0);
});

test('ui-command: page with the real page and server modules', async (t) => {
  const w = world(t);
  w.gen();
  delete w.ctx.uiDeps['ui-page'];
  delete w.ctx.uiDeps['ui-server'];
  delete w.ctx.uiDeps.created;
  t.after(() => require('../scripts/ui-server').stop(w.control));
  const first = await run(w, ['page']);
  assert.strictEqual(first.code, 0);
  assert.match(first.lines[0], /^ui page: round 1 of gate ui-kit, \d+ cells, must look \d+$/);
  assert.ok(fs.existsSync(path.join(w.ui, 'review', 'index.html')));
  if (!first.lines[1].startsWith('open: ')) {
    assert.match(first.lines[1], /^ui page: cannot bind a loopback port \(/);
    return t.skip('no loopback port here: ' + first.lines[1]);
  }
  assert.match(first.lines[1], /^open: http:\/\/127\.0\.0\.1:\d+\/review\/index\.html\?t=[0-9a-f]{32} /);
  const record = JSON.parse(fs.readFileSync(path.join(w.control, 'server.json'), 'utf8'));
  const listed = require('../scripts/lib/created').list(w.ctx, { feature: 'inv' }).filter((item) => item.kind === 'process');
  assert.deepStrictEqual(listed.map((item) => [item.ref, item.scope, item.meta.stop]), [[String(record.pid), 'feature', 'forgectl ui page --stop']]);
  assert.deepStrictEqual((await run(w, ['page', '--stop'])).lines, ['ui page: stop sent to the review server']);
  for (let i = 0; i < 100 && JSON.parse(fs.readFileSync(path.join(w.control, 'server.json'), 'utf8')).pid !== null; i += 1) await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepStrictEqual((await run(w, ['page', '--stop'])).lines, ['ui page: the review server is already stopped']);
  return undefined;
});

test('ui-command: init after a spec approval without the UI track says that /forge:change is needed', async (t) => {
  const w = world(t);
  packet.setUi(w.ctx, { mode: null });
  w.ctx.uiDeps['ui-init'] = INIT;
  store.append(w.ctx, 'gate.approved', { gate: 'spec', hashes: w.ctx.feature.control.gates.spec.approved.hashes, tree: null, ui: false });
  w.ctx.reload();
  assert.strictEqual(w.ctx.feature.control.ui, false);
  const done = await run(w, ['init']);
  assert.strictEqual(done.code, 0);
  assert.deepStrictEqual(done.lines.slice(-2), [
    'The spec was approved without the UI track, so the gates ui-kit and ui-flows are not in this feature.',
    'next: the user types /forge:change "add the UI track", then approves the spec again',
  ]);
});

const PRODUCT = { v: 1, tokens: 'src/Web/wwwroot/css/forge-tokens.css', copy: 'src/Web/wwwroot/i18n/{locale}.json', roots: ['src/Web'] };
const TOKENS_CSS = ':root {\n  --color-accent: #006b73;\n  --space-2: 8px;\n}\n[data-theme="dark"] {\n  --color-accent: #4fd1db;\n  --color-text: #f5f5f5;\n}\n';

const COPY_SCREEN = '<!doctype html>\n<html lang="en-GB">\n<body data-screen="SC-012">\n<h1 data-ui="title" data-copy="invoice.title">Invoices</h1>\n<button data-ui="save" data-copy="save">Save</button>\n</body>\n</html>\n';

/** A world with the gate plan approved, kit/tokens.css, generated files (copy.json from the screens, handoff) and a product.json. */
function productWorld(t, config) {
  const w = world(t);
  w.setMap((map) => { map.locales = ['en-GB', 'de-DE', 'pseudo']; });
  w.repo.write(UI + 'kit/tokens.css', TOKENS_CSS);
  w.repo.write(UI + 'screens/SC-012-invoice-list.html', COPY_SCREEN);
  w.regen = () => {
    handoffLib.generate(w.ctx);
    handoffLib.handoff(w.ctx);
  };
  w.regen();
  if (config !== null) w.repo.write(UI + 'product.json', JSON.stringify(config || PRODUCT));
  w.repo.write('docs/inv/plan.md', '# Plan\n');
  w.commit();
  approveFixture(w.ctx, 'plan', ['docs/inv/plan.md']);
  w.ctx.reload();
  return w;
}

function designShort(w) {
  return require('../scripts/lib/ui-hash').designHash(w.ui).slice(0, 11) + '..';
}

test('ui-command: gen --product write, check, hand edit, foreign file, no product.json', async (t) => {
  const w = productWorld(t);
  const tokensFile = path.join(w.repo.top, 'src', 'Web', 'wwwroot', 'css', 'forge-tokens.css');
  const design = require('../scripts/lib/ui-hash').designHash(w.ui);
  const written = await run(w, ['gen', '--product']);
  assert.deepStrictEqual(written, { code: 0, lines: [
    `ui gen --product: 3 files written, 0 unchanged (design ${designShort(w)})`,
    'tokens: src/Web/wwwroot/css/forge-tokens.css (3 variables, light and dark)',
    'texts: src/Web/wwwroot/i18n/en-GB.json (2 keys), de-DE.json (0 keys)',
  ] });
  assert.strictEqual(fs.readFileSync(tokensFile, 'utf8'), `/* forge-ui-tokens ${design} generated by "forgectl ui gen --product". Do not edit. */\n${TOKENS_CSS}`);
  assert.strictEqual(w.repo.read('src/Web/wwwroot/i18n/en-GB.json'), '{\n  "invoice.title": "Invoices",\n  "save": "Save"\n}\n');
  assert.strictEqual(w.repo.read('src/Web/wwwroot/i18n/de-DE.json'), '{}\n');
  assert.ok(!fs.existsSync(path.join(w.repo.top, 'src', 'Web', 'wwwroot', 'i18n', 'pseudo.json')), 'no file for the pseudo locale');
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.generated').data, { form: 'product', files: 3, cells: 0, check: false, stale: 0, designHash: design });

  assert.deepStrictEqual((await run(w, ['gen', '--product'])).lines[0], `ui gen --product: 0 files written, 3 unchanged (design ${designShort(w)})`);
  assert.deepStrictEqual(await run(w, ['gen', '--product', '--check']), { code: 0, lines: ['ui gen --product --check: 3 files up to date'] });
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.generated').data, { form: 'product', files: 3, cells: 0, check: true, stale: 0, designHash: design });

  fs.writeFileSync(tokensFile, fs.readFileSync(tokensFile, 'utf8').replace('#006b73', '#006b74'));
  assert.deepStrictEqual(await run(w, ['gen', '--product', '--check']), { code: 1, lines: ['ui gen --product --check: stale or hand-edited: src/Web/wwwroot/css/forge-tokens.css. Run: forgectl ui gen --product'] });
  assert.strictEqual(store.lastEvent(w.ctx, 'ui.generated').data.stale, 1);
  fs.rmSync(path.join(w.repo.top, 'src', 'Web', 'wwwroot', 'i18n', 'de-DE.json'));
  assert.deepStrictEqual((await run(w, ['gen', '--product', '--check'])).lines, ['ui gen --product --check: stale or hand-edited: src/Web/wwwroot/css/forge-tokens.css (+1 more). Run: forgectl ui gen --product']);
  assert.strictEqual((await run(w, ['gen', '--product'])).lines[0], `ui gen --product: 2 files written, 1 unchanged (design ${designShort(w)})`);
  assert.strictEqual((await run(w, ['gen', '--product', '--check'])).code, 0);

  w.setMap((map) => { map.now = '2026-04-01T10:00:00Z'; });
  w.regen();
  assert.deepStrictEqual((await run(w, ['gen', '--product', '--check'])).lines, ['ui gen --product --check: stale or hand-edited: src/Web/wwwroot/css/forge-tokens.css. Run: forgectl ui gen --product'], 'a new design hash makes the tokens file stale');
  await run(w, ['gen', '--product']);
  w.repo.write(UI + 'kit/tokens/base.tokens.json', JSON.stringify({ color: { bg: { $type: 'color', $value: '#fefefe' } } }));
  w.regen();
  assert.deepStrictEqual((await run(w, ['gen', '--product', '--check'])).lines, ['ui gen --product --check: stale or hand-edited: src/Web/wwwroot/css/forge-tokens.css. Run: forgectl ui gen --product'], 'a token change alone moves line 1');
  await run(w, ['gen', '--product']);

  fs.writeFileSync(tokensFile, ':root { --own: 1px; }\n');
  assert.deepStrictEqual(await run(w, ['gen', '--product']), { code: 1, lines: ['ui gen --product: src/Web/wwwroot/css/forge-tokens.css exists and is not a forge file (no forge-ui-tokens line). Move it or name another path.'], refused: true });
  assert.strictEqual(fs.readFileSync(tokensFile, 'utf8'), ':root { --own: 1px; }\n', 'a foreign file is never overwritten');
  fs.rmSync(tokensFile);
  w.repo.write('src/Web/wwwroot/i18n/de-DE.json', '{ "save": "Speichern", "own": "Eigener Text" }\n');
  assert.deepStrictEqual(await run(w, ['gen', '--product']), { code: 1, lines: ['ui gen --product: src/Web/wwwroot/i18n/de-DE.json exists and is not a forge file (it holds keys that are not in copy.json). Move it or name another path.'], refused: true });
  assert.ok(!fs.existsSync(tokensFile), 'a refusal writes no file');
  w.repo.write('src/Web/wwwroot/i18n/de-DE.json', '{}\n');
  w.repo.write('src/Web/wwwroot/i18n/en-GB.json', '{ "save": "Sichern" }\n');
  assert.strictEqual((await run(w, ['gen', '--product'])).code, 0, 'a forge copy file with a changed text is overwritten');
  assert.strictEqual(w.repo.read('src/Web/wwwroot/i18n/en-GB.json'), '{\n  "invoice.title": "Invoices",\n  "save": "Save"\n}\n');

  w.repo.write(UI + 'product.json', JSON.stringify(Object.assign({}, PRODUCT, { tokens: 'docs/inv/tokens.css' })));
  assert.deepStrictEqual(await run(w, ['gen', '--product']), { code: 1, lines: ['ui gen --product: product.json: "tokens" must be a repo path outside docs/: docs/inv/tokens.css'], refused: true });
  w.repo.write(UI + 'product.json', '{ not json');
  assert.match((await run(w, ['gen', '--product'])).lines[0], /^ui gen --product: docs\/inv\/ui\/product\.json is not JSON: /);
  w.repo.write(UI + 'product.json', JSON.stringify(Object.assign({}, PRODUCT, { copy: null })));
  const noCopy = await run(w, ['gen', '--product']);
  assert.strictEqual(noCopy.code, 0);
  assert.deepStrictEqual(noCopy.lines.slice(1), ['tokens: src/Web/wwwroot/css/forge-tokens.css (3 variables, light and dark)', 'texts: not written ("copy" is null in product.json)']);
  fs.rmSync(path.join(w.ui, 'product.json'));
  assert.match((await run(w, ['gen', '--product'])).lines[0], /^ui gen --product: no docs\/inv\/ui\/product\.json\. Write it in the plan step\./);
  assert.strictEqual((await run(w, ['gen', '--product', 'extra'])).code, 2);
});

test('BK-058: gen --product and gen --product --check refuse hand-edited generated UI files', async (t) => {
  const w = productWorld(t);
  w.ctx.uiDeps['ui-tokens'] = Object.assign({}, w.ctx.uiDeps['ui-tokens'], { build: () => ({ css: TOKENS_CSS, vars: 3, contrast: [], errors: [] }) });
  w.regen();
  assert.strictEqual((await run(w, ['gen', '--product'])).code, 0);
  const tokensFile = path.join(w.repo.top, 'src', 'Web', 'wwwroot', 'css', 'forge-tokens.css');
  const before = fs.readFileSync(tokensFile, 'utf8');
  const tail = 'is stale or hand-edited, so it does not match the approved UI sources. No file is written. Change the source, not the generated file, and run: forgectl ui gen';
  fs.appendFileSync(path.join(w.ui, 'kit', 'tokens.css'), ':root { --color-accent: #ff00ff; }\n');
  assert.deepStrictEqual(await run(w, ['gen', '--product']), { code: 1, lines: [`ui gen --product: docs/inv/ui/kit/tokens.css ${tail}`], refused: true });
  assert.deepStrictEqual(await run(w, ['gen', '--product', '--check']), { code: 1, lines: [`ui gen --product --check: docs/inv/ui/kit/tokens.css ${tail}`], refused: true });
  assert.strictEqual(fs.readFileSync(tokensFile, 'utf8'), before, 'the unapproved colour does not reach the product');
  w.regen();
  w.json = JSON.parse(fs.readFileSync(path.join(w.ui, 'copy.json'), 'utf8'));
  w.json['en-GB'].save = 'UNAPPROVED TEXT';
  fs.writeFileSync(path.join(w.ui, 'copy.json'), JSON.stringify(w.json, null, 2) + '\n');
  assert.deepStrictEqual(await run(w, ['gen', '--product']), { code: 1, lines: [`ui gen --product: docs/inv/ui/copy.json ${tail}`], refused: true });
  assert.ok(!w.repo.read('src/Web/wwwroot/i18n/en-GB.json').includes('UNAPPROVED TEXT'));
  w.regen();
  fs.appendFileSync(path.join(w.ui, 'handoff', 'trace.md'), 'hand edit\n');
  assert.deepStrictEqual(await run(w, ['gen', '--product', '--check']), { code: 1, lines: [`ui gen --product --check: docs/inv/ui/handoff/trace.md ${tail} --handoff`], refused: true });
  w.regen();
  assert.strictEqual((await run(w, ['gen', '--product', '--check'])).code, 0);
});

test('ui-command: gen --product refuses a locale that is not a language tag and writes no file outside the repo', async (t) => {
  const w = productWorld(t);
  for (const bad of ['../../../../../../escaped-by-locale', '/etc/x', 'C:/x', 'en/../..']) {
    w.setMap((map) => { map.locales = ['en-GB', bad]; });
    assert.deepStrictEqual(await run(w, ['gen', '--product']), { code: 1, lines: [`ui gen --product: map.json: the locale ${bad} is not a language tag like en-GB. No file is written.`], refused: true }, bad);
  }
  assert.ok(!fs.existsSync(path.join(w.repo.top, '..', 'escaped-by-locale.json')));
  assert.ok(!fs.existsSync(path.join(w.repo.top, 'src')), 'a refusal writes no file');
  w.setMap((map) => { map.locales = ['en-GB', 'zh-Hant-TW', 'pseudo']; });
  w.regen();
  assert.strictEqual((await run(w, ['gen', '--product'])).code, 0);
  assert.ok(fs.existsSync(path.join(w.repo.top, 'src', 'Web', 'wwwroot', 'i18n', 'zh-Hant-TW.json')));
});

test('ui-command: check --product P01, P02, P03, media query allowed, dynamic class skipped, git failure', async (t) => {
  const w = productWorld(t);
  assert.deepStrictEqual(await run(w, ['check', '--product']), { code: 0, lines: ['ui check --product: GREEN  0 files changed under the roots'] });
  assert.strictEqual(store.lastEvent(w.ctx, 'ui.checked').data.files, 0);
  w.repo.write('src/Web/wwwroot/css/site.scss', '.total {\n  color: #e11d48;\n  padding: 14px;\n  margin: 0px;\n  width: var(--size-4, 12px);\n}\n@media (min-width: 768px) {\n  .a { display: block; }\n}\n.kit-buton { color: var(--color-text); }\n');
  w.repo.write('src/Web/Pages/Invoices.cshtml', '<span class="kit-button kit-badge--warnning" style="color: #fff">x</span>\n<div class="@Model.Css">y</div>\n');
  w.repo.commit('product code');
  w.repo.write('src/Web/App/List.tsx', 'export const L = () => <div className={x} style={{ padding: \'8px\' }} />;\n');
  w.repo.write('src/Web/wwwroot/css/forge-tokens.css', ':root { --a: #fff; }\n');
  w.repo.write('src/Web/wwwroot/lib/bootstrap.css', '.a { color: #fff; }\n');
  w.repo.write('src/Web/wwwroot/css/site.min.css', '.a{color:#fff}\n');
  w.repo.write('src/Web/node_modules/x/a.css', '.a { color: #fff; }\n');
  w.repo.write('src/Web/app.js', 'const c = "#fff";\n');
  w.repo.write('other/a.css', '.a { color: #fff; }\n');
  w.repo.write('src/Web/.gitignore', 'ignored.css\n');
  w.repo.write('src/Web/ignored.css', '.a { color: #fff; }\n');
  const red = await run(w, ['check', '--product']);
  assert.strictEqual(red.code, 1);
  assert.match(red.lines[0], /^ui check --product: RED {2}6 problems in 3 files \(3 files checked, \d+\.\d s\)$/);
  assert.deepStrictEqual(red.lines.slice(1, -1), [
    'P02 src/Web/App/List.tsx:1 size literal "8px" in a style attribute (use a token)',
    'P03 src/Web/Pages/Invoices.cshtml:1 class "kit-badge--warnning" is not in the approved kit',
    'P01 src/Web/Pages/Invoices.cshtml:1 colour literal "#fff" in a style attribute (use a token: var(--color-...))',
    'P01 src/Web/wwwroot/css/site.scss:2 colour literal "#e11d48" in "color" (use a token: var(--color-...))',
    'P02 src/Web/wwwroot/css/site.scss:3 size literal "14px" in "padding" (use a token)',
    'P03 src/Web/wwwroot/css/site.scss:10 class "kit-buton" is not in the approved kit',
    'skipped: 2 class lists built at run time (not checked)',
  ]);
  assert.match(red.lines[red.lines.length - 1], /^log: .+ui-check-\d+\.log$/);
  const event = store.lastEvent(w.ctx, 'ui.checked').data;
  assert.deepStrictEqual([event.scope, event.ok, event.problems, event.cells, event.views, event.notRun, event.files, event.skipped, event.byRule], ['product', false, 6, 0, 0, [], 3, 2, { P01: 2, P02: 2, P03: 2 }]);
  assert.match(event.tree, /^[0-9a-f]{40}$/);
  const json = await run(w, ['check', '--product', '--json']);
  assert.strictEqual(json.code, 1);
  assert.deepStrictEqual(Object.keys(JSON.parse(json.lines[0])), ['scope', 'ok', 'problems', 'files', 'skipped', 'notRun']);

  w.repo.write('src/Web/wwwroot/css/site.scss', '.total { color: var(--color-text); }\n@media (min-width: 768px) { .a { display: block; } }\n');
  w.repo.write('src/Web/Pages/Invoices.cshtml', '<span class="kit-button">x</span>\n');
  w.repo.write('src/Web/App/List.tsx', 'export const L = () => <div className="kit-button" />;\n');
  const green = await run(w, ['check', '--product']);
  assert.strictEqual(green.code, 0);
  assert.match(green.lines[0], /^ui check --product: GREEN {2}0 problems \(3 files checked, \d+\.\d s\)$/);
  assert.strictEqual(green.lines.length, 1);

  fs.rmSync(path.join(w.repo.top, 'src', 'Web', 'App', 'List.tsx'));
  assert.match((await run(w, ['check', '--product'])).lines[0], /\(2 files checked, /, 'a deleted file is left out');

  w.ctx.feature.control.base.sha = '0123456789abcdef0123456789abcdef01234567';
  const broken = await run(w, ['check', '--product']);
  assert.strictEqual(broken.code, 1);
  assert.match(broken.lines[0], /^ui check --product: not run: git diff failed: \S.*$/);
  assert.strictEqual(broken.lines.length, 1);
  const notRun = store.lastEvent(w.ctx, 'ui.checked').data;
  assert.strictEqual(notRun.ok, false);
  assert.match(notRun.notRun[0], /^git diff failed: /);
});

test('ui-command: check --product needs product.json', async (t) => {
  const w = productWorld(t, null);
  assert.match((await run(w, ['check', '--product'])).lines[0], /^ui check --product: no docs\/inv\/ui\/product\.json\. Write it in the plan step\./);
});

async function chromeOrSkip(t, w) {
  const dir = w.repo.root || w.repo.top;
  const { realBrowsers } = require('./helpers/ui-browser');
  const found = realBrowsers();
  if (found.length === 0) { t.skip('no Chrome-family browser on this machine'); return false; }
  const profileDir = path.join(dir, 'check-profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const result = await require('../scripts/lib/ui-cdp').probeBrowser(found[0].path, { profileDir, timeoutMs: 8000 });
  if (!result.ok) { t.skip('the browser did not start here: ' + result.reason); return false; }
  w.ctx.env = Object.assign({}, w.ctx.env, { FORGE_UI_BROWSER: found[0].path });
  return true;
}

function b08Lines(result) {
  return result.lines.filter((line) => line.startsWith('B08 '));
}

test('ui-command: check --kit and --files run B08 through the CLI; sabotage 1 (no :hover selector) is red; ran and byRule are recorded', { timeout: 120000 }, async (t) => {
  const real = require('./fixtures/10-frontend-track/real-world');
  const w = real.makeWorld(t);
  if (!(await chromeOrSkip(t, w))) return;
  w.gen();
  const clean = await run(w, ['check', '--kit']);
  assert.deepStrictEqual(b08Lines(clean), [], clean.lines.join('\n'));
  const cleanEvent = store.lastEvent(w.ctx, 'ui.checked').data;
  assert.ok(cleanEvent.ran.includes('B08'), 'B08 runs from check --kit: ' + JSON.stringify(cleanEvent.ran));
  assert.strictEqual(cleanEvent.byRule.B08, undefined);
  const css = path.join(w.ui, 'kit', 'components', 'button.css');
  fs.writeFileSync(css, fs.readFileSync(css, 'utf8').replace('.kit-button:hover,\n', ''));
  w.gen();
  const kit = await run(w, ['check', '--kit']);
  assert.strictEqual(kit.code, 1);
  assert.strictEqual(store.lastEvent(w.ctx, 'ui.checked').data.byRule.B08, 12);
  const files = await run(w, ['check', '--files', 'docs/inv/ui/kit/components/button.html']);
  assert.strictEqual(files.code, 1);
  assert.match(files.lines[0], /^ui check --files: RED {2}12 problems \(0 cells, 2 views, \d+\.\d s\)$/);
  assert.deepStrictEqual(b08Lines(files).slice(0, 2), [
    'B08 kit/components/button.html#button.primary.hover@1280/light the real :hover differs from the drawn state in 1 of 21 properties: box-shadow none / rgba(0, 0, 0, 0.2) 0px 1px 2px 0px',
    'B08 kit/components/button.html#button.primary.hover@1280/light :hover changes none of the 21 properties',
  ]);
  const event = store.lastEvent(w.ctx, 'ui.checked').data;
  assert.deepStrictEqual([event.scope, event.ran, event.byRule], ['files', ['B08'], { B08: 12 }]);
});

test('ui-command: the untouched seed kit passes B08 (every hover, focus and active state changes a checked property)', { timeout: 120000 }, async (t) => {
  const real = require('./fixtures/10-frontend-track/real-world');
  const w = real.makeWorld(t);
  if (!(await chromeOrSkip(t, w))) return;
  fs.cpSync(path.join(__dirname, '..', 'templates', 'ui', 'seed-kit'), path.join(w.ui, 'kit'), { recursive: true });
  w.gen();
  const result = await run(w, ['check', '--kit']);
  const event = store.lastEvent(w.ctx, 'ui.checked').data;
  assert.ok(event.ran.includes('B08'), JSON.stringify(event.ran) + '\n' + result.lines.join('\n'));
  assert.deepStrictEqual(b08Lines(result), []);
  assert.strictEqual(event.byRule.B08, undefined, result.lines.join('\n'));
  assert.ok(event.views > 40, 'all seed kit files are views: ' + event.views);
});

test('ui-command: check passes the scope and the files to the probe and keeps its ran and byRule', async (t) => {
  const w = world(t);
  const calls = [];
  w.ctx.uiDeps['ui-probe'] = { probe: async (ctx, cells, opts) => {
    calls.push([cells.length, opts]);
    return { views: 1, problems: [], notRun: [], measures: {}, browser: 'Chrome 158', ran: ['B08'], byRule: {} };
  } };
  await run(w, ['check', '--kit']);
  const files = await run(w, ['check', '--files', 'docs/inv/ui/kit/components/button.html']);
  assert.ok(!files.lines.join('\n').includes('no cell to check'), files.lines.join('\n'));
  assert.deepStrictEqual(calls.map((item) => item[1]), [{ scope: 'kit' }, { scope: 'files', files: ['kit/components/button.html'] }]);
  assert.strictEqual(calls[1][0], 0, 'a kit gallery file is no cell, the probe still runs');
  assert.deepStrictEqual(store.lastEvent(w.ctx, 'ui.checked').data.ran, ['B08']);
  const none = await run(w, ['check', '--files', 'docs/inv/ui/screens/nothing.html']);
  assert.ok(none.lines.some((line) => line.includes('not run: browser checks B01-B12: no cell to check')), none.lines.join('\n'));
  assert.strictEqual(calls.length, 2);
});
