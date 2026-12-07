'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const cdp = require('../scripts/lib/ui-cdp');
const probe = require('../scripts/lib/ui-probe');
const page = require('../scripts/lib/ui-page');
const { makeRepo } = require('./helpers/repo');
const { realBrowsers } = require('./helpers/ui-browser');
const { armFixture, isolateGit } = require('./helpers/store');

isolateGit();

const MAP = {
  widths: [375, 1280], themes: ['light', 'dark'], roles: [{ id: 'clerk', phone: true }],
  objects: [{ id: 'invoice', attributes: [{ id: 'total', br: ['BR-004'] }] }, { id: 'note', attributes: [] }],
  rules: [],
  screens: [{ id: 'SC-012', kind: 'screen', object: 'note' }, { id: 'SC-014', kind: 'screen', object: 'invoice' }, { id: 'SC-020', kind: 'email', object: 'note' }, { id: 'SC-030', kind: 'screen', object: 'note' }],
  flows: [{ id: 'FL-001', top: true, steps: [] }, { id: 'FL-002', top: false, steps: [] }],
};
const CELLS = [
  { id: 'SC-012?state=default', screen: 'SC-012', state: 'default', role: null, file: 'screens/SC-012-list.html', kind: 'screen', top: true },
  { id: 'SC-012?state=empty', screen: 'SC-012', state: 'empty', role: null, file: 'screens/SC-012-list.html', kind: 'screen', top: false },
  { id: 'SC-012?state=empty&role=clerk', screen: 'SC-012', state: 'empty', role: 'clerk', file: 'screens/SC-012-list.html', kind: 'screen', top: false },
  { id: 'SC-014?state=default', screen: 'SC-014', state: 'default', role: null, file: 'screens/SC-014-edit.html', kind: 'screen', top: false },
  { id: 'SC-014?state=error', screen: 'SC-014', state: 'error', role: null, file: 'screens/SC-014-edit.html', kind: 'screen', top: false },
  { id: 'SC-020?state=default', screen: 'SC-020', state: 'default', role: null, file: 'emails/SC-020.html', kind: 'email', top: false },
  { id: 'SC-030?state=default', screen: 'SC-030', state: 'default', role: null, file: 'screens/SC-030-about.html', kind: 'screen', top: false },
  { id: 'SC-030?state=loading', screen: 'SC-030', state: 'loading', role: null, file: 'screens/SC-030-about.html', kind: 'screen', top: false },
];
const OPTS = { map: MAP, cells: CELLS };

function cellHtml(id) {
  return `<!doctype html><html lang="en" data-screen="${id}"><head><meta charset="utf-8"><title>${id}</title></head><body><main><h1 data-ui="title">${id}</h1></main></body></html>\n`;
}

function setup(t) {
  const repo = makeRepo();
  t.after(() => repo.cleanup());
  const ctx = armFixture(repo, { feature: 'feat' });
  const uiDir = path.join(repo.top, 'docs', 'feat', 'ui');
  for (const dir of ['screens', 'emails', path.join('kit', 'components')]) fs.mkdirSync(path.join(uiDir, dir), { recursive: true });
  for (const cell of CELLS) fs.writeFileSync(path.join(uiDir, ...cell.file.split('/')), cellHtml(cell.screen));
  fs.writeFileSync(path.join(uiDir, 'map.json'), JSON.stringify(MAP));
  fs.writeFileSync(path.join(uiDir, 'brief.md'), '# Brief\n');
  fs.writeFileSync(path.join(uiDir, 'kit', 'components', 'button.css'), '.btn { color: red; }\n');
  return { repo, ctx, uiDir };
}

function dataOf(file) {
  const text = fs.readFileSync(file, 'utf8');
  return JSON.parse(/<script type="application\/json" id="forge-data">(.*?)<\/script>/s.exec(text)[1]);
}

test('ui-page: must-look list names top flows, non-screens, business rules, states of top screens and open findings', (t) => {
  const { ctx, uiDir } = setup(t);
  assert.deepStrictEqual(page.mustLook(ctx, OPTS), ['SC-012?state=default', 'SC-012?state=empty', 'SC-014?state=default', 'SC-020?state=default']);
  const list = page.mustLookList(ctx, MAP, CELLS, { changed: ['SC-030?state=loading'], findings: [{ severity: 'major', cell: 'SC-014?state=error' }, { severity: 'minor', cell: 'SC-030?state=default' }, { severity: 'blocker', cell: 'SC-030?state=default', state: 'fixed' }] });
  assert.deepStrictEqual(list, [
    { id: 'SC-012?state=default', why: ['top flow', 'state of a top-flow screen'] },
    { id: 'SC-012?state=empty', why: ['state of a top-flow screen'] },
    { id: 'SC-014?state=default', why: ['business rule'] },
    { id: 'SC-014?state=error', why: ['open finding'] },
    { id: 'SC-020?state=default', why: ['email'] },
    { id: 'SC-030?state=loading', why: ['changed since the last round'] },
  ]);
  fs.mkdirSync(path.join(uiDir, 'review', 'round-1'), { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'review', 'round-1', 'findings.json'), JSON.stringify({ round: 1, findings: [{ severity: 'major', cell: 'SC-014?state=error', anchor: 'save', text: 'Save is below the fold' }] }));
  assert.ok(page.mustLook(ctx, OPTS).includes('SC-014?state=error'));
});

test('ui-page: count line says what the user opened and what was accepted on script evidence', () => {
  const must = [{ id: 'a' }, { id: 'b' }];
  assert.strictEqual(page.countLine(must, CELLS, null), 'You opened 0 of 8 cells; 2 are on the must-look list.');
  assert.strictEqual(page.countLine(must, CELLS, { opened: ['SC-012?state=default', 'gone'], acceptedRest: true }),
    'You opened 1 of 8 cells; 7 accepted on script evidence (page record, not proof).');
});

test('ui-page: text page prints inventory, must-look list, findings and the count line', (t) => {
  const { ctx, uiDir } = setup(t);
  fs.mkdirSync(path.join(uiDir, 'review', 'round-1'), { recursive: true });
  fs.writeFileSync(path.join(uiDir, 'review', 'round-1', 'findings.json'), JSON.stringify({ findings: [{ severity: 'major', cell: 'SC-014?state=error', anchor: 'save', text: 'Save is below the fold' }] }));
  const lines = page.text(ctx, OPTS);
  assert.strictEqual(lines[0], 'ui page (text): round 1, 4 screens, 2 flows (1 top), 8 cells');
  assert.strictEqual(lines[1], 'Must look: 5 cells');
  assert.strictEqual(lines[2], '  SC-012?state=default (top flow, state of a top-flow screen)  ' + path.join(uiDir, 'screens', 'SC-012-list.html'));
  assert.ok(lines.includes('Also look at one dark cell per screen kind (add theme=dark to the link).'));
  assert.ok(lines.includes('Also look at 375 px for the role(s): clerk.'));
  assert.ok(lines.includes('Findings: 1'));
  assert.ok(lines.includes('  major | SC-014?state=error#save | Save is below the fold'));
  assert.ok(lines.includes('You opened 0 of 8 cells; 5 are on the must-look list.'));
  assert.ok(lines.length <= 40);
});

test('ui-page: build writes the page: cells in map = on page, must-look first, data cannot close the script', (t) => {
  const { ctx, uiDir } = setup(t);
  const odd = { id: 'SC-030?state=</script><b>', screen: 'SC-030', state: '</script><b>', role: null, file: 'screens/SC-030-about.html', kind: 'screen', top: false };
  const built = page.build(ctx, { map: MAP, cells: CELLS.concat([odd]), gate: 'ui-flows' });
  assert.strictEqual(built.file, path.join(uiDir, 'review', 'index.html'));
  assert.match(built.fileUrl, /^file:\/\/\/.*review\/index\.html$/);
  assert.strictEqual(fs.readFileSync(path.join(uiDir, 'review', '.gitignore'), 'utf8'), '*\n');
  assert.deepStrictEqual(built.cells, CELLS.concat([odd]).map((cell) => cell.id));
  assert.deepStrictEqual(built.mustLook, ['SC-012?state=default', 'SC-012?state=empty', 'SC-014?state=default', 'SC-020?state=default']);
  const text = fs.readFileSync(built.file, 'utf8');
  assert.strictEqual(text.split('</script>').length, 3, 'only the two own script ends');
  const data = dataOf(built.file);
  assert.deepStrictEqual([data.feature, data.gate, data.round, data.built], ['feat', 'ui-flows', 1, false]);
  assert.deepStrictEqual(data.cells.map((cell) => cell.id), built.cells);
  assert.deepStrictEqual(data.order.slice(0, 4), built.mustLook);
  assert.strictEqual(data.order.length, 9);
  assert.strictEqual(data.cells[2].url, '../screens/SC-012-list.html?state=empty&role=clerk');
  assert.deepStrictEqual([data.widths, data.themes, data.legend.length], [[375, 1280], ['light', 'dark'], 10]);
  assert.ok(text.includes('our business works differently') && text.includes('question'));
});

test('ui-page: the built page has the built picture and a live link per cell', (t) => {
  const { ctx, uiDir } = setup(t);
  const shot = path.join(uiDir, 'review', 'built', probe.shotName('SC-012?state=default', 1280));
  fs.mkdirSync(path.dirname(shot), { recursive: true });
  fs.writeFileSync(shot, 'png');
  const built = page.build(ctx, Object.assign({ built: true, baseUrl: 'http://127.0.0.1:5000' }, OPTS));
  const data = dataOf(built.file);
  assert.strictEqual(data.built, true);
  assert.deepStrictEqual([data.cells[0].shot, data.cells[0].live], ['built/SC-012_state_default-1280.png', 'http://127.0.0.1:5000/_cells/SC-012?state=default']);
  assert.strictEqual(data.cells[1].shot, null);
  assert.ok(!built.mustLook.includes('SC-030?state=default'));
  fs.mkdirSync(ctx.feature.paths.evidence, { recursive: true });
  fs.writeFileSync(path.join(ctx.feature.paths.evidence, 'parity-abc.json'), JSON.stringify({ v: 1, t: new Date().toISOString(), tree: 'abc', verdict: 'green', mustLook: ['SC-030?state=default'] }));
  const flagged = dataOf(page.build(ctx, Object.assign({ built: true }, OPTS)).file);
  assert.ok(flagged.mustLook.includes('SC-030?state=default'), 'a cell with a pixel flag goes to "Must look"');
  assert.deepStrictEqual(flagged.cells.find((cell) => cell.id === 'SC-030?state=default').why, ['the built picture differs']);
  assert.ok(!page.build(ctx, OPTS).mustLook.includes('SC-030?state=default'), 'the review page of a gate does not read the built compare');
});

test('ui-page: a round opens when the presented set changed; changed cells are cards on the page', (t) => {
  if (!probe.optional('./ui-hash')) return t.skip('ui-hash is not built yet');
  const { ctx, uiDir } = setup(t);
  const control = path.join(ctx.feature.dir, 'ui', 'rounds');
  const first = page.openRound(ctx, { gate: 'ui-flows' });
  assert.deepStrictEqual([first.round, first.opened], [1, true]);
  const manifest = JSON.parse(fs.readFileSync(path.join(control, '1', 'manifest.json'), 'utf8'));
  assert.deepStrictEqual([manifest.round, manifest.gate, manifest.setHash], [1, 'ui-flows', first.setHash]);
  assert.ok(manifest.files['screens/SC-012-list.html'].startsWith('sha256:') && manifest.files['kit/components/button.css']);
  assert.strictEqual(fs.readFileSync(path.join(control, '1', 'files', 'screens', 'SC-012-list.html'), 'utf8'), cellHtml('SC-012'));
  assert.deepStrictEqual(page.openRound(ctx, { gate: 'ui-flows' }), { round: 1, opened: false, setHash: first.setHash, changedFiles: [] });
  fs.appendFileSync(path.join(uiDir, 'screens', 'SC-014-edit.html'), '<!-- v2 -->\n');
  const second = page.openRound(ctx, { gate: 'ui-flows' });
  assert.deepStrictEqual([second.round, second.opened, second.changedFiles], [2, true, ['screens/SC-014-edit.html']]);
  const built = page.build(ctx, Object.assign({ round: 2 }, OPTS));
  assert.deepStrictEqual(built.changed, ['SC-014?state=default', 'SC-014?state=error']);
  assert.ok(built.mustLook.includes('SC-014?state=error'));
  assert.strictEqual(dataOf(built.file).cells.find((cell) => cell.id === 'SC-014?state=error').changed, true);
  fs.appendFileSync(path.join(uiDir, 'kit', 'components', 'button.css'), '.x{}\n');
  assert.strictEqual(page.openRound(ctx, { gate: 'ui-flows' }).round, 3);
  assert.strictEqual(page.build(ctx, Object.assign({ round: 3 }, OPTS)).changed.length, CELLS.length);
  return undefined;
});

test('ui-page: a real browser opens the page from the file link with no script error', async (t) => {
  const found = realBrowsers();
  if (found.length === 0) return t.skip('no Chrome-family browser on this machine');
  const { ctx, repo } = setup(t);
  const built = page.build(ctx, OPTS);
  const got = await probe.acquire(null, { browser: found[0].path });
  if (got.notRun) return t.skip('the browser did not start here: ' + got.notRun);
  try {
    const session = await probe.openSession(got.cdp);
    await session.open(built.fileUrl, 1280);
    const seen = JSON.parse(await session.evaluate(`new Promise((resolve) => setTimeout(() => resolve(JSON.stringify({
      nav: document.querySelectorAll('#nav button').length, title: document.getElementById('title').textContent,
      frame: (document.querySelector('#stage iframe') || {}).src || '', send: document.getElementById('send').textContent })), 300))`));
    assert.strictEqual(session.errors(), 0);
    assert.strictEqual(seen.nav, CELLS.length + 1);
    assert.strictEqual(seen.title, 'SC-012?state=default  (top flow, state of a top-flow screen)');
    assert.match(seen.frame, /screens\/SC-012-list\.html\?state=default&theme=light$/);
    assert.strictEqual(seen.send, 'Copy feedback (0)');
    await session.evaluate("document.getElementById('text').value = 'Total must show the currency'; document.getElementById('add').click(); document.getElementById('send').click(); 1");
    const block = JSON.parse(await session.evaluate("document.getElementById('block').value"));
    assert.deepStrictEqual([block.round, block.comments.length, block.comments[0].cell, block.comments[0].text, block.comments[0].weight], [1, 1, 'SC-012?state=default', 'Total must show the currency', 'should']);
    await session.close();
  } finally {
    await got.release();
  }
  assert.ok(repo.top);
  return undefined;
});
