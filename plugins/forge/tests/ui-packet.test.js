'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture } = require('./helpers/store');
const store = require('../scripts/lib/store');
const packet = require('../scripts/lib/ui-packet');

const SCREEN = (id, title) => [
  '<!doctype html>', '<html lang="en-GB">', '<head><title>' + title + '</title></head>', `<body data-screen="${id}">`,
  '<!-- designer note: the user asked for a calm look -->',
  `<h1 data-ui="title">${title}</h1>`,
  '<label for="total" data-ui="total-label">Total</label>',
  '<input id="total" data-ui="total">',
  '<button type="submit" class="kit-button kit-button--primary" data-ui="save">Save invoice</button>',
  '</body>', '</html>', '',
].join('\n');

function world(t, options) {
  const repo = makeRepo();
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo, { feature: 'inv', ui: true });
  const ui = 'docs/inv/ui/';
  const cells = [];
  const count = (options && options.screens) || 3;
  for (let i = 1; i <= count; i += 1) {
    const id = 'SC-0' + String(10 + i);
    const file = `screens/${id}-page.html`;
    repo.write(ui + file, SCREEN(id, 'Invoice ' + i) + ((options && options.pad) ? '<!-- pad -->' + 'x'.repeat(options.pad) : ''));
    cells.push({ id: `${id}?state=default&role=clerk`, file, kind: 'screen', flows: [i === count ? 'FL-002' : 'FL-001'], top: i === 1, br: [], mustLook: true });
  }
  repo.write(ui + 'cells.json', JSON.stringify({ designHash: 'sha256:00', cells }));
  repo.write(ui + 'brief.md', '# UI brief\n');
  repo.write('docs/inv/decisions.md', '| D-001 | ui | accent colour | teal |\n| D-002 | data | keep 7 years |\n');
  ctx.uiDeps = { 'ui-hash': null, 'ui-map': null, 'ui-render': null, 'ui-probe': null };
  return { repo, ctx, cells, roundDir: path.join(repo.top, 'docs', 'inv', 'ui', 'review', 'round-1') };
}

test('ui-packet: comments stripped, common files, no pictures without a browser', async (t) => {
  const w = world(t);
  const packets = await packet.build(w.ctx, { round: 1, canary: false });
  assert.strictEqual(packets.length, 1);
  assert.strictEqual(packets[0].cells.length, 3);
  assert.strictEqual(packets[0].pictures, 0);
  const dir = packets[0].dir;
  for (const name of ['brief.md', 'flows.md', 'rubric.md', 'report.txt', 'decisions.md', 'measure.json', 'packet.json']) assert.ok(fs.existsSync(path.join(dir, name)), name);
  const html = fs.readFileSync(path.join(dir, 'cells', 'SC-011_state_default_role_clerk.html'), 'utf8');
  assert.ok(!html.includes('designer note'), 'comments are stripped');
  assert.ok(html.includes('data-ui="save"'));
  const decisions = fs.readFileSync(path.join(dir, 'decisions.md'), 'utf8');
  assert.ok(decisions.includes('D-001') && !decisions.includes('D-002'), 'only rows tagged ui');
  assert.strictEqual(packets[0].rel, 'docs/inv/ui/review/round-1/packet-1');
});

test('ui-packet: size cap splits packets', async (t) => {
  const w = world(t, { screens: 4, pad: 40000 });
  const packets = await packet.build(w.ctx, { round: 1, canary: false, cap: 25000 });
  assert.ok(packets.length >= 2, 'more than one packet');
  for (const item of packets) assert.ok(item.tokens <= 25000 || item.cells.length === 1, `packet of ${item.tokens} tokens`);
  assert.strictEqual(packets.reduce((sum, item) => sum + item.cells.length, 0), 4, 'every cell is in one packet');
});

test('ui-packet: pictures come from the probe and count 1,600 tokens each', async (t) => {
  const w = world(t);
  w.ctx.uiDeps['ui-probe'] = { async shoot(ctx, view, file) { fs.writeFileSync(file, 'png'); } };
  const packets = await packet.build(w.ctx, { round: 1, canary: false });
  assert.strictEqual(packets[0].pictures, 4, 'top cell at 1280 and 375, the others at 1280');
  const text = await packet.build(w.ctx, { round: 1, canary: false, pictures: false });
  assert.strictEqual(packets[0].tokens - text[0].tokens, 4 * 1600);
});

test('ui-packet: one browser serves all pictures; no browser means no picture', async (t) => {
  const w = world(t);
  const calls = { acquire: 0, release: 0, shared: 0 };
  const cdp = { id: 'one' };
  w.ctx.uiDeps['ui-probe'] = {
    async acquire() { calls.acquire += 1; return { cdp, label: 'Chrome 158', release: async () => { calls.release += 1; } }; },
    async shoot(ctx, view, file, opts) { if (opts.cdp === cdp) calls.shared += 1; fs.writeFileSync(file, 'png'); return { ok: true, file }; },
  };
  const packets = await packet.build(w.ctx, { round: 1, canary: false });
  assert.deepStrictEqual(calls, { acquire: 1, release: 1, shared: packets[0].pictures });
  assert.strictEqual(packets[0].pictures, 4);
  const listed = JSON.parse(fs.readFileSync(path.join(packets[0].dir, 'packet.json'), 'utf8')).cells;
  for (const cell of listed) assert.ok(cell.source.startsWith('docs/inv/ui/') && fs.existsSync(path.join(w.repo.top, ...cell.source.split('/'))), 'packet.json names the source file of each cell');
  w.ctx.uiDeps['ui-probe'] = { async acquire() { return { notRun: 'no Chrome-family browser found' }; }, async shoot() { throw new Error('must not be called'); } };
  assert.strictEqual((await packet.build(w.ctx, { round: 1, canary: false }))[0].pictures, 0);
  w.ctx.uiDeps['ui-probe'] = { async shoot(ctx, view, file) { fs.writeFileSync(file, 'png'); return { ok: false, notRun: 'the page did not load' }; } };
  assert.strictEqual((await packet.build(w.ctx, { round: 1, canary: false }))[0].pictures, 0, 'a "not run" answer is no picture');
});

test('ui-packet: canary planted in the packet, recorded only in the control folder', async (t) => {
  const w = world(t);
  const packets = await packet.build(w.ctx, { round: 1 });
  assert.strictEqual(packets[0].canary, 2);
  const record = JSON.parse(fs.readFileSync(path.join(w.ctx.feature.dir, 'ui', 'rounds', '1', 'canary.json'), 'utf8'));
  assert.strictEqual(record['packet-1'].length, 2);
  const all = fs.readdirSync(packets[0].dir).filter((name) => !fs.statSync(path.join(packets[0].dir, name)).isDirectory()).map((name) => fs.readFileSync(path.join(packets[0].dir, name), 'utf8')).join('\n');
  assert.ok(!/canary|planted|empty-name|second-primary/.test(all), 'the packet does not name its seeded defects');
  const planted = record['packet-1'][0];
  const html = fs.readFileSync(path.join(packets[0].dir, 'cells', packet.safeName(planted.cell) + '.html'), 'utf8');
  assert.notStrictEqual(html, SCREEN(planted.cell.slice(0, 6), 'x'), 'the copy differs');
  assert.ok(fs.readFileSync(path.join(w.repo.top, 'docs', 'inv', 'ui', 'screens', 'SC-012-page.html'), 'utf8').includes('>Save invoice<'), 'the source file is untouched');
});

test('ui-packet: plant kinds', () => {
  const html = SCREEN('SC-011', 'Invoice');
  assert.ok(packet.plant(html, 'empty-name').html.includes('data-ui="save"></button>'));
  assert.strictEqual(packet.plant(html, 'empty-name').anchor, 'save');
  assert.strictEqual(packet.plant(html, 'second-primary').html.split('kit-button--primary').length, 3);
  assert.ok(!packet.plant(html, 'lost-label').html.includes('<label'));
  assert.ok(packet.plant(html, 'empty-heading').html.includes('<h1 data-ui="title"></h1>'));
  assert.strictEqual(packet.plant('<p>text</p>', 'empty-name'), null);
  assert.throws(() => packet.plant(html, 'nope'), { code: 'EUIPLANT' });
});

test('ui-packet: findings parse', () => {
  const parsed = packet.parseRows([
    'RANK: Y > X > Z',
    'major | SC-014?state=default&record=draft#save @375 | AC-002.1 | The Save button is below the fold (measured y=1180) | Keep the action bar fixed',
    'minor | SC-012?state=empty | none | The empty text does not say what to do | Add one sentence',
    'Great work overall!',
    'critical | SC-012 | none | bad severity | x',
  ].join('\r\n'));
  assert.deepStrictEqual(parsed.rank, ['Y', 'X', 'Z']);
  assert.strictEqual(parsed.rows.length, 2);
  assert.deepStrictEqual(parsed.rows[0], { severity: 'major', cell: 'SC-014?state=default&record=draft', anchor: 'save', width: 375, refs: ['AC-002.1'], problem: 'The Save button is below the fold (measured y=1180)', fix: 'Keep the action bar fixed', line: 2 });
  assert.deepStrictEqual(parsed.rows[1].refs, []);
  assert.strictEqual(parsed.rows[1].anchor, null);
  assert.deepStrictEqual(parsed.bad, [4, 5]);
  const many = packet.parseRows(Array.from({ length: 15 }, (v, i) => `minor | SC-0${10 + i} | none | p | f`).join('\n'));
  assert.strictEqual(many.rows.length, 12);
  assert.strictEqual(many.over, 3);
});

test('ui-packet: dropped finding, kept finding, canary found, refuted', async (t) => {
  const w = world(t);
  await packet.build(w.ctx, { round: 1, measures: { 'SC-011?state=default&role=clerk': { save: { 375: { y: 400 } } } } });
  const canary = JSON.parse(fs.readFileSync(path.join(w.ctx.feature.dir, 'ui', 'rounds', '1', 'canary.json'), 'utf8'))['packet-1'];
  fs.writeFileSync(path.join(w.roundDir, 'findings-review-1.txt'), [
    'major | SC-011?state=default&role=clerk#save @375 | none | Save is below the fold (measured y=1180) | Fix the bar',
    'major | SC-011?state=default&role=clerk#title @375 | none | The title wraps to 3 lines | Shorten it',
    'blocker | SC-011?state=default&role=clerk#total | none | The total shows no currency | Add the currency',
    'minor | SC-011?state=default&role=clerk#ghost | none | Ghost element | x',
    'minor | SC-099?state=default | none | No such cell | x',
    `major | ${canary[0].cell}${canary[0].anchor ? '#' + canary[0].anchor : ''} | none | Something is wrong here | fix`,
  ].join('\n'));
  fs.writeFileSync(path.join(w.roundDir, 'findings-refute-1.txt'), 'blocker | SC-011?state=default&role=clerk#total | none | REFUTED: the currency is in the column head | none\n');
  const result = packet.checkFindings(w.ctx, 1);
  assert.strictEqual(result.raised, 5);
  assert.strictEqual(result.kept, 2);
  assert.strictEqual(result.dropped, 3);
  assert.deepStrictEqual(result.drops.map((item) => item.line), [1, 4, 5]);
  assert.match(result.drops[0].reason, /measured y=400, the row says 1180/);
  assert.strictEqual(result.canary['packet-1'], '1 of 2');
  assert.deepStrictEqual(result.missed, []);
  const stored = JSON.parse(fs.readFileSync(path.join(w.roundDir, 'findings.json'), 'utf8'));
  assert.strictEqual(stored.findings.length, 2);
  assert.strictEqual(stored.findings[0].file, 'docs/inv/ui/screens/SC-011-page.html');
  assert.strictEqual(stored.findings[0].line, 6);
  assert.match(stored.findings[0].cellHash, /^sha256:/);
  assert.strictEqual(stored.findings[1].refuted, true);
  const open = packet.findings(w.ctx);
  assert.deepStrictEqual(open.map((item) => item.open), [true, false]);
  w.repo.write('docs/inv/ui/screens/SC-011-page.html', SCREEN('SC-011', 'Invoice one'));
  assert.strictEqual(packet.findings(w.ctx)[0].open, false, 'a changed cell closes its finding until the next review');
});

test('ui-packet: findings files of a walk per role, of the right-to-left run and of the refute of the whole round', async (t) => {
  const w = world(t);
  await packet.build(w.ctx, { round: 1 });
  const row = (anchor, problem) => `major | SC-011?state=default&role=clerk#${anchor} | none | ${problem} | fix\n`;
  fs.writeFileSync(path.join(w.roundDir, 'findings-walk-1-clerk.txt'), row('title', 'The title does not say where the user is'));
  fs.writeFileSync(path.join(w.roundDir, 'findings-walk-1-back-office.txt'), row('save', 'Save gives no sign that it worked'));
  fs.writeFileSync(path.join(w.roundDir, 'findings-rtl-1.txt'), row('total', 'The total stays on the left side'));
  fs.writeFileSync(path.join(w.roundDir, 'findings-refute-all.txt'), row('save', 'REFUTED: a toast is in the cell') + row('title', 'STANDS: no heading names the list'));
  fs.writeFileSync(path.join(w.roundDir, 'findings-review-all.txt'), row('title', 'Not a file name of a reviewer'));
  const result = packet.checkFindings(w.ctx, 1);
  assert.strictEqual(result.raised, 3);
  assert.deepStrictEqual(result.findings.map((item) => [item.mode, item.packet, item.anchor, Boolean(item.refuted)]), [
    ['rtl', 1, 'total', false], ['walk', 1, 'save', true], ['walk', 1, 'title', false],
  ]);
  assert.deepStrictEqual(result.noFile, []);
});

test('ui-packet: the rows of both reviewers of one packet are read', async (t) => {
  const w = world(t);
  await packet.build(w.ctx, { round: 1 });
  const row = (anchor, problem) => `major | SC-011?state=default&role=clerk#${anchor} | none | ${problem} | fix\n`;
  fs.writeFileSync(path.join(w.roundDir, 'findings-review-1.txt'), row('title', 'First reviewer'));
  fs.writeFileSync(path.join(w.roundDir, 'findings-review-1-second.txt'), row('save', 'Second reviewer'));
  const result = packet.checkFindings(w.ctx, 1);
  assert.deepStrictEqual(result.findings.map((item) => [item.mode, item.packet, item.problem]).sort(), [['review', 1, 'First reviewer'], ['review', 1, 'Second reviewer']]);
});

test('ui-packet: canary missed', async (t) => {
  const w = world(t);
  await packet.build(w.ctx, { round: 1 });
  fs.writeFileSync(path.join(w.roundDir, 'findings-review-1.txt'), 'minor | SC-011?state=default&role=clerk#title | none | The title is long | Shorten it\n');
  const result = packet.checkFindings(w.ctx, 1);
  assert.deepStrictEqual(result.missed, [1]);
  assert.strictEqual(result.canary['packet-1'], '0 of 2');
  const event = store.lastEvent(w.ctx, 'ui.canary-missed');
  assert.deepStrictEqual(event.data, { round: 1, packet: 1 });
  assert.throws(() => packet.checkFindings(w.ctx, 7), { code: 'EUIPACKET' });
});

test('ui-packet: a packet without a findings file is not called missed', async (t) => {
  const w = world(t);
  await packet.build(w.ctx, { round: 1 });
  const result = packet.checkFindings(w.ctx, 1);
  assert.deepStrictEqual(result.missed, []);
  assert.deepStrictEqual(result.noFile, ['packet-1']);
});
