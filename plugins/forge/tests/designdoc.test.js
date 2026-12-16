'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const designdoc = require('../scripts/lib/designdoc');
const docs = require('./fixtures/04-design-plan-tiers/docs');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

/** A fake of envcheck.check: a command is here when its name is in the list. It records every call. */
function resolver(present, calls) {
  return (rows) => {
    if (calls) calls.push(rows.map((row) => row.name));
    return rows.map((row) => (row.kind === 'command' || row.kind === 'image'
      ? Object.assign({}, row, { here: present.includes(row.name), found: null })
      : Object.assign({}, row, { here: row.here === true, found: null, unchecked: true })));
  };
}

function lintWith(edit, options, present) {
  const w = makeWorld(options);
  worlds.push(w);
  edit(w);
  return designdoc.lintDesign(w.ctx, { check: resolver(present || ['node']) }).map((item) => `${item.id} ${item.msg}`);
}

const NODE_ROW = '| node | command | 22.11.0 | 80 MB | nothing | MIT | yes | installed by the user | must | the tests |';

test('designdoc: SECTIONS lists 14 sections; the architecture profile has 10', () => {
  assert.strictEqual(designdoc.SECTIONS.length, 14);
  assert.deepStrictEqual(designdoc.SECTIONS.map((row) => row.id), Array.from({ length: 14 }, (_, i) => `DS-${String(i + 1).padStart(2, '0')}`));
  assert.deepStrictEqual(designdoc.SECTIONS.filter((row) => row.profiles.includes('architecture')).map((row) => row.id),
    ['DS-01', 'DS-02', 'DS-05', 'DS-06', 'DS-07', 'DS-08', 'DS-10', 'DS-11', 'DS-13', 'DS-14']);
  assert.strictEqual(designdoc.ALWAYS_ASK.length, 11);
});

test('designdoc: parse reads sections, n/a, inherits and tables; CRLF gives the same result', () => {
  const parsed = designdoc.parse(docs.DESIGN);
  assert.strictEqual(parsed.order.length, 14);
  assert.deepStrictEqual([parsed.sections['DS-05'].na, parsed.sections['DS-01'].na, parsed.sections['DS-01'].title], ['no new component', null, 'Context and components']);
  assert.deepStrictEqual(parsed.sections['DS-13'].tables[0], { head: ['risk', 'likelihood', 'impact', 'answer'], rows: [['a large month', 'low', 'medium', 'the export runs in pages']] });
  assert.deepStrictEqual(designdoc.parse(docs.DESIGN.replace(/\n/g, '\r\n')), parsed);
  const other = designdoc.parse('## DS-05 Local stack\ninherits: architecture\n- one more container\n\n## Notes\ntext\n## DS-05 Again\nx\n```\n## DS-09 in a fence\n```\n');
  assert.deepStrictEqual([other.order, other.twice, other.sections['DS-05'].inherits, other.sections['DS-05'].lines], [['DS-05'], ['DS-05'], true, 2]);
  assert.deepStrictEqual(designdoc.stats(docs.DESIGN).sections, 14);
  assert.deepStrictEqual([designdoc.stats(docs.DESIGN).na, designdoc.stats(docs.DESIGN).inherits], [4, 0]);
});

test('designdoc: costly, vetoList, toolsList and dataChanges read their tables', () => {
  assert.deepStrictEqual(designdoc.costly(docs.DESIGN), [
    { d: 'D-006', decision: 'storage of an export', options: 'SQL table; blob store', choice: 'SQL table', why: 'it follows the patterns', undo: 'a data migration' }]);
  assert.deepStrictEqual(designdoc.vetoList(docs.DESIGN), [{ d: 'D-008', detail: 'file name pattern', chosen: 'export-<date>.csv', undo: '1 line' }]);
  assert.deepStrictEqual(designdoc.dataChanges(docs.DESIGN), [{ change: 'new table Export', kind: 'additive', rollback: 'drop the table', loses: 'the export rows', d: null }]);
  const tools = designdoc.toolsList(docs.DESIGN);
  assert.deepStrictEqual(tools[0], { name: 'node', kind: 'command', version: '22.11.0', size: '80 MB', sendsOut: 'nothing', licence: 'MIT', here: true, install: 'installed by the user', needed: 'must', for: 'the tests' });
  assert.deepStrictEqual([tools[1].kind, tools[1].here, tools[1].needed], ['browser', false, 'optional']);
  const part = '## DS-11 Tools and downloads\n| Tool or image | Version (pinned) | Size | Needed for | Sends out | Licence or EULA | Install command | If declined |\n|---|---|---|---|---|---|---|---|\n'
    + '| postgres:17-alpine | 17-alpine | 90 MB | database | nothing | PostgreSQL Licence | docker pull postgres:17-alpine | no proof |\n';
  assert.deepStrictEqual(designdoc.toolsList(part), [{ name: 'postgres:17-alpine', kind: 'image', version: '17-alpine', size: '90 MB', sendsOut: 'nothing',
    licence: 'PostgreSQL Licence', here: null, install: 'docker pull postgres:17-alpine', needed: 'must', for: 'database' }], 'the table form of templates/parts is read too');
});

test('designdoc: lintDesign is green for the good design and throws EDESIGN_NOFILE without the file', () => {
  const w = makeWorld();
  worlds.push(w);
  assert.deepStrictEqual(designdoc.lintDesign(w.ctx, { check: resolver(['node']) }), []);
  fs.rmSync(path.join(w.repo.top, w.rel('design')));
  assert.throws(() => designdoc.lintDesign(w.ctx), (err) => err.code === 'EDESIGN_NOFILE');
  assert.throws(() => designdoc.lintDesign({}), (err) => err.code === 'ENOFEATURE');
});

test('designdoc: D1 fixed sections, order, n/a, inherits', () => {
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '## DS-09 External calls\n\nn/a: no external call\n\n', '')),
    ['D1 section "## DS-09 External calls" is missing (a section that does not apply holds one line "n/a: <reason>")']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'n/a: no external call', '<!-- later -->')), ['D1 DS-09 is empty: write the content or one line "n/a: <reason>"']);
  const swapped = lintWith((w) => {
    w.edit('design', '## DS-08 Dependency rules\n\nn/a: no new project\n\n', '');
    w.edit('design', '## DS-10 Security', '## DS-08 Dependency rules\n\nn/a: no new project\n\n## DS-10 Security');
  });
  assert.deepStrictEqual(swapped, ['D1 the sections are out of order: DS-01, DS-02, DS-03, DS-04, DS-05, DS-06, DS-07, DS-09, DS-08, DS-10, DS-11, DS-12, DS-13, DS-14']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'n/a: no external call', 'inherits: architecture')), ['D1 DS-09 says "inherits: architecture", but the feature belongs to no program']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'n/a: no external call', 'inherits: architecture\n- one more queue'), { program: 'billing' }), []);
  assert.deepStrictEqual(lintWith((w) => w.write('design', w.read('design') + '\n## DS-15 Extra\n\ntext\n\n## DS-13 Risks\n\nagain\n')),
    ['D1 DS-13 is there twice', 'D1 DS-15 is not a section of design.md', 'D9 T02: DS-13 is defined twice in design.md (lines 86 and 102)']);
  const w = makeWorld();
  worlds.push(w);
  w.edit('design', '## DS-13 Risks', '## DS-13 Risk list');
  assert.deepStrictEqual(designdoc.lintDesign(w.ctx, { check: resolver(['node']) }), [{ id: 'D1', level: 'warn', msg: 'DS-13 has the title "Risk list", expected "Risks"' }]);
});

test('designdoc: D2 prose budget, table rows and the size of DS-06', () => {
  const filler = (n) => Array.from({ length: n }, (_, i) => `- line ${i}`).join('\n');
  assert.match(lintWith((w) => w.edit('design', 'Only an accountant may call the export.', filler(200)))[0], /^D2 design\.md has \d+ prose lines, budget 200\./);
  const rows = Array.from({ length: 17 }, (_, i) => `| risk ${i} | low | low | none |`).join('\n');
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| a large month | low | medium | the export runs in pages |', rows)).map((line) => line.replace(/line \d+/, 'line N')),
    ['D2 the table at line N has 17 rows, at most 16']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'Mode: adopt', filler(40))), ['D2 DS-06 has 48 lines, at most 40']);
});

test('designdoc: D3 a costly decision needs a D the user answered and two options', () => {
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| D-006 | storage of an export |', '| D-008 | storage of an export |')),
    ['D3 DS-02: D-008 is not answered by the user (state decided, picked: default). Ask the user. Never pick a costly decision yourself.']);
  assert.deepStrictEqual(lintWith((w) => w.edit('decisions', '- D-006 rule decided', '- D-006 rule open')),
    ['D3 DS-02: D-006 is not answered by the user (state open). Ask the user. Never pick a costly decision yourself.']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| D-006 | storage of an export |', '| D-077 | storage of an export |')).slice(0, 1), ['D3 DS-02: D-077 is not in the decisions log']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| D-006 | storage of an export |', '| - | storage of an export |')), ['D3 DS-02 row "storage of an export" names no D-nnn']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'SQL table; blob store', 'SQL table')),
    ['D3 DS-02 D-006: the options cell needs 2 options or "no real alternative: follows <ID or file:line>"']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'SQL table; blob store', 'no real alternative: follows src/Orders/OrderHandler.cs:1')), []);
});

test('designdoc: D4 a forge-decided topic on the always-ask list fails; the undo cost is needed', () => {
  assert.deepStrictEqual(lintWith((w) => w.edit('decisions', 'picked: default; topic: file-name', 'picked: default; topic: key-type')),
    ['D4 DS-14: D-008 has the topic "key-type". Forge never decides this topic: ask the user and move the row to DS-02.']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| D-008 | file name pattern |', '| D-006 | file name pattern |')),
    ['D4 DS-14: D-006 is not a decision of forge (it needs state decided and "picked: default")']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| export-<date>.csv | 1 line |', '| export-<date>.csv | |')), ['D4 DS-14 D-008: the undo cost is empty']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| D-008 | file name pattern |', '| D-078 | file name pattern |')).slice(0, 1), ['D4 DS-14: D-078 is not in the decisions log']);
});

test('designdoc: D5 no open decision and no open spec item that the design needs', () => {
  const open = '- D-011 rule open 2026-12-03 round-3\n  Q: Which page size? A: open.\n  picked: recommended; topic: page-size; needed-by: design\n';
  assert.deepStrictEqual(lintWith((w) => w.write('decisions', w.read('decisions') + open)), ['D5 D-011 is open and needed by the design. Ask the user first.']);
  assert.deepStrictEqual(lintWith((w) => w.write('decisions', w.read('decisions') + open.replace('needed-by: design', 'needed-by: plan'))), []);
  const item = (w) => w.edit('spec', '## Not yet specified\n\nnone', '## Not yet specified\n\n- N-001: Which retention? owner: user. due: design');
  assert.deepStrictEqual(lintWith((w) => {
    item(w);
    w.write('decisions', w.read('decisions') + '- N-001 open 2026-12-03 round-3\n  Which retention? state: open\n');
  }), ['D5 N-001 of spec.md must be answered before the design']);
  assert.deepStrictEqual(lintWith((w) => {
    item(w);
    w.write('decisions', w.read('decisions') + '- N-001 open 2026-12-03 round-3\n  Which retention? state: answered\n');
  }), []);
});

test('designdoc: D6 tools list: a latest tag fails, cells are needed, the here cell must match the machine (fake resolver)', () => {
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| node | command | 22.11.0 |', '| node | command | latest |')), ['D6 DS-11 node: pin the version (never "latest")']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', NODE_ROW, '| node | command | 22.11.0 | 80 MB | | | maybe | | must | the tests |')), [
    'D6 DS-11 node: the cell "sends out" is empty', 'D6 DS-11 node: the cell "licence" is empty', 'D6 DS-11 node: the cell "install" is empty', 'D6 DS-11 node: the cell "here" must be yes or no']);
  assert.deepStrictEqual(lintWith(() => {}, {}, []), ['D6 DS-11 node: the cell "here" says yes, this machine says no. Run forgectl baseline env.']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| MIT | yes |', '| MIT | no |'), {}, ['node']), ['D6 DS-11 node: the cell "here" says no, this machine says yes. Run forgectl baseline env.']);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| Apache-2.0 | no |', '| Apache-2.0 | yes |')), [], 'a browser row is not checked on the machine');
  const image = (w) => w.edit('design', 'n/a: no new component', 'The cache is `redis:7.4.1`. See `src/Orders/OrderHandler.cs:1` and `http://localhost:8080`.');
  assert.deepStrictEqual(lintWith(image), ['D6 DS-05 names the image redis:7.4.1, which has no row in DS-11']);
  assert.deepStrictEqual(lintWith((w) => {
    image(w);
    w.edit('design', NODE_ROW, NODE_ROW + '\n| redis | image | 7.4.1 | 40 MB | nothing | BSD-3 | yes | docker pull redis:7.4.1 | must | cache |');
  }, {}, ['node', 'redis']), []);
  const calls = [];
  const w = makeWorld();
  worlds.push(w);
  designdoc.lintDesign(w.ctx, { check: resolver(['node'], calls) });
  assert.deepStrictEqual(calls, [['node', 'playwright chromium']], 'the machine is asked once, with all rows');
});

test('designdoc: D7 every approved screen is in a row of DS-04', () => {
  const w = makeWorld({ files: { 'docs/inv-export/ui/screens.md': '# Screens\n\n| SC-001 | Export page |\n| SC-002 | Result page |\n' } });
  worlds.push(w);
  require('./helpers/store').approveFixture(w.ctx, 'spec', {}, { ui: true });
  w.ctx.reload();
  const lint = () => designdoc.lintDesign(w.ctx, { check: resolver(['node']) }).filter((item) => item.id === 'D7').map((item) => item.msg);
  assert.deepStrictEqual(lint(), [], 'no approved screen list yet: nothing to check');
  const target = path.join(w.ctx.feature.paths.approved, 'ui-flows', 'docs', 'inv-export', 'ui', 'screens.md');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(path.join(w.repo.top, 'docs', 'inv-export', 'ui', 'screens.md'), target);
  require('./helpers/store').approveFixture(w.ctx, 'ui-flows', ['docs/inv-export/ui/screens.md']);
  w.ctx.reload();
  assert.deepStrictEqual(lint(), ['SC-001 of the approved screen list is in no row of DS-04', 'SC-002 of the approved screen list is in no row of DS-04']);
  w.edit('design', '| GET /export | http | docs/api.yaml | - |', '| GET /export | http | docs/api.yaml | SC-001, SC-002 |');
  assert.deepStrictEqual(lint(), []);
});

test('designdoc: D8 a destructive change without a D fails; the old-app line is needed', () => {
  const destructive = (d) => (w) => w.edit('design', '| new table Export | additive | drop the table | the export rows | - |', `| drop column Legacy | destructive | restore a backup | the column | ${d} |`);
  assert.deepStrictEqual(lintWith(destructive('-')), ['D8 DS-03 "drop column Legacy" is destructive: it needs a D-nnn that the user answered']);
  assert.deepStrictEqual(lintWith(destructive('D-008')), ['D8 DS-03 "drop column Legacy" is destructive: it needs a D-nnn that the user answered'], 'a decision of forge is not enough');
  const found = lintWith(destructive('D-006'));
  assert.strictEqual(found.length, 1);
  assert.match(found[0], /^D8 DS-03 "drop column Legacy" is destructive: D-006 is not recorded by the user\. .*: \/forge:approve D-006 [0-9a-f]{6}$/);
  assert.deepStrictEqual(lintWith((w) => {
    destructive('D-006')(w);
    require('./helpers/store').recordDecision(w.ctx, 'D-006');
  }), []);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', '| new table Export | additive |', '| new table Export | big |')), ['D8 DS-03 "new table Export": the kind must be additive, expand-contract, destructive']);
  const missing = 'D8 DS-03 has data changes: DS-12 needs the line "old app on new schema: yes|no (D-nnn)" or "old app on new schema: n/a (reason)"';
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'old app on new schema: yes (D-010)\n', '')), [missing]);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'old app on new schema: yes (D-010)', 'old app on new schema: yes')), [missing]);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'old app on new schema: yes (D-010)', 'old app on new schema: n/a (one deploy unit)')), []);
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'old app on new schema: yes (D-010)', 'old app on new schema: no (D-055)')).slice(0, 1),
    ['D8 DS-12: D-055 of the line "old app on new schema" is not a decided decision']);
  const noRows = lintWith((w) => {
    w.edit('design', '| Change | Kind | Rollback | Data lost on rollback | D |\n|---|---|---|---|---|\n| new table Export | additive | drop the table | the export rows | - |', 'n/a: no data change');
    w.edit('design', 'old app on new schema: yes (D-010)\n', '');
  });
  assert.deepStrictEqual(noRows, [], 'no data change: the line is not needed');
});

test('designdoc: D9 an ID that is defined nowhere, D11 patterns to follow in an existing repo', () => {
  assert.deepStrictEqual(lintWith((w) => w.edit('design', 'Only an accountant may call the export.', 'Only an accountant may call the export (BR-044).')).map((line) => line.replace(/:\d+\)/, ':N)')),
    ['D9 T01: BR-044 (design.md:N) is defined nowhere']);
  const noTable = (w) => w.edit('design', '| Concern | Standard | Example file:line |\n|---|---|---|\n| handler | one class per use case | src/Orders/OrderHandler.cs:1 |\n', '');
  assert.deepStrictEqual(lintWith(noTable), ['D11 an existing repo needs the table "Patterns to follow" in DS-01 (Concern | Standard | Example file:line) with one row or more']);
  assert.deepStrictEqual(lintWith(noTable, { repoType: 'new' }), []);
  const example = (to) => (w) => w.edit('design', 'src/Orders/OrderHandler.cs:1 |', to + ' |');
  assert.deepStrictEqual(lintWith(example('src/Orders/Missing.cs:1')), ['D11 pattern "handler": src/Orders/Missing.cs does not exist at HEAD']);
  assert.deepStrictEqual(lintWith(example('src/Orders/OrderHandler.cs:900')), ['D11 pattern "handler": src/Orders/OrderHandler.cs has no line 900']);
  assert.deepStrictEqual(lintWith(example('src/Orders/OrderHandler.cs')), ['D11 pattern "handler": the example must be file:line']);
});

test('designdoc: D10 the program documents at HEAD must equal the approved hashes', () => {
  const hash = require('../scripts/lib/hash');
  const files = { 'docs/billing/product.md': '# Product\n', 'docs/billing/architecture.md': '# Architecture\n' };
  const extra = { roadmapItem: 'F-01', programHashes: { product: hash.docHash('# Product\n'), architecture: hash.docHash('# Architecture\n') } };
  assert.deepStrictEqual(lintWith(() => {}, { program: 'billing', files, extra }), []);
  const drift = Object.assign({}, files, { 'docs/billing/architecture.md': '# Architecture\n\nchanged\n' });
  assert.deepStrictEqual(lintWith(() => {}, { program: 'billing', files: drift, extra }),
    ['D10 architecture.md of the program changed after its approval. Approve the gate product again on the program branch.']);
});

test('designdoc: the architecture profile lints its 10 sections and skips the feature rules', () => {
  const w = makeWorld();
  worlds.push(w);
  const text = ['DS-03', 'DS-04', 'DS-09', 'DS-12'].reduce((all, id) => all.replace(new RegExp(`## ${id} [\\s\\S]*?(?=## DS-)`), ''), docs.DESIGN);
  const file = w.repo.write('docs/billing/architecture.md', text);
  assert.deepStrictEqual(designdoc.lintDesign(w.ctx, { profile: 'architecture', file, check: resolver(['node']) }), []);
  fs.writeFileSync(file, docs.DESIGN);
  assert.deepStrictEqual(designdoc.lintDesign(w.ctx, { profile: 'architecture', file, check: resolver(['node']) }).map((item) => item.msg), [
    'DS-03 is not a section of architecture.md', 'DS-04 is not a section of architecture.md', 'DS-09 is not a section of architecture.md', 'DS-12 is not a section of architecture.md']);
});

test('designdoc: the shipped template has the 14 sections in order and the table heads the parsers read', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'templates', 'design.md'), 'utf8');
  const parsed = designdoc.parse(text);
  assert.deepStrictEqual(parsed.order, designdoc.SECTIONS.map((row) => row.id));
  for (const row of designdoc.SECTIONS) assert.strictEqual(parsed.sections[row.id].title, row.title);
  assert.strictEqual(designdoc.costly(text).length, 1);
  assert.strictEqual(designdoc.vetoList(text).length, 1);
  assert.strictEqual(designdoc.dataChanges(text)[0].kind, 'additive');
  assert.deepStrictEqual([designdoc.toolsList(text)[0].kind, designdoc.toolsList(text)[0].needed], ['command', 'must']);
  assert.ok(/^old app on new schema:/m.test(text) && !/[^\x00-\x7F]/.test(text) && !text.includes('\r'));
});
