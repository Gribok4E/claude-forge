'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const specdoc = require('../scripts/lib/specdoc');
const live = require('../scripts/lib/live');
const rulesHasher = require('../scripts/hashers/rules');
const mutations = require('./fixtures/03-intake-discover-spec/mutations');
const forms = require('./fixtures/03-intake-discover-spec/forms');
const { makeWorld } = require('./fixtures/03-intake-discover-spec/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

const base = mutations.base();
const specS = fs.readFileSync(path.join(__dirname, 'fixtures', '03-intake-discover-spec', 'sample-s', 'spec.md'), 'utf8');
const crlf = (text) => '\uFEFF' + text.replace(/\n/g, '\r\n');

test('parseSpec: the sample document', () => {
  const spec = specdoc.parseSpec(base.spec);
  assert.strictEqual(spec.hasMarker, true);
  assert.deepStrictEqual(spec.sections, ['Summary', 'Goals', 'Non-goals', 'Users', 'Requirements', 'Rule changes', 'Rules by example', 'State machines',
    'Abuse cases', 'Personal data and secrets', 'Assumptions', 'Not yet specified']);
  assert.deepStrictEqual(spec.shape, { features: '1', areas: '2', data: 'none', contract: 'add', component: 'no', ui: 'existing', routes: 'yes' });
  assert.deepStrictEqual(spec.reqs.map((req) => `${req.id} ${req.acs.length} ${req.visible}`), ['R-001 3 yes', 'R-002 3 yes', 'R-003 2 yes', 'R-004 3 yes', 'R-005 1 no']);
  assert.deepStrictEqual(spec.reqs[0].source, ['D-001', 'FIN-1234']);
  assert.strictEqual(spec.reqs[0].title, 'Export one month as CSV');
  assert.strictEqual(spec.reqs[0].signals, 'ok=export created (rows, office); fail=export failed (reason)');
  assert.deepStrictEqual(spec.reqs[3].acs[2], {
    id: 'AC-004.3', tags: ['perm', 'fail'], withdrawn: false,
    text: 'Given an accountant of office A, when he asks for office B, then the request is refused with "Not allowed" and nothing is exported. Example: row BR-017.2.',
  });
  assert.deepStrictEqual(spec.changes, [{ id: 'BR-014', how: 'new' }, { id: 'BR-015', how: 'relied on' }, { id: 'BR-016', how: 'new' }, { id: 'BR-017', how: 'new' }]);
  assert.deepStrictEqual(spec.rules.map((table) => `${table.id} ${table.calc} ${table.rows.length}`), ['BR-014 false 5', 'BR-015 true 4', 'BR-016 false 4', 'BR-017 false 5']);
  assert.deepStrictEqual(spec.rules[0].conds, [{ name: 'status', parts: ['Draft', 'Issued', 'Paid', 'Voided'] }, { name: 'includeVoided', parts: ['yes', 'no'] }]);
  assert.deepStrictEqual(spec.rules[0].head, ['row', 'status', 'includeVoided', 'result', 'kind']);
  assert.deepStrictEqual(spec.rules[0].rows[1], ['BR-014.2', 'Voided', 'yes', 'exported, status "Voided"', 'edge']);
  assert.deepStrictEqual(spec.states.map((st) => [st.field, st.initial, st.states, st.events, st.rows.length]),
    [['Export.status', 'Requested', ['Requested', 'Running', 'Done', 'Failed'], ['start', 'finish', 'fail'], 3]]);
  assert.deepStrictEqual(spec.abuse[1], { id: 'AB-002', category: 'data-leak', actor: 'careless-user', scenario: 'The file holds customer names and is left in a shared folder.', end: 'risk D-007' });
  assert.deepStrictEqual(spec.personal, [{ field: 'customer name', mark: 'pii' }, { field: 'tax number', mark: 'pii' }]);
  assert.deepStrictEqual(spec.assumptions.map((item) => item.id), ['A-001']);
  assert.deepStrictEqual(spec.open.map((item) => [item.id, item.owner, item.due]), [['N-001', 'compliance officer', 'plan']]);
  assert.strictEqual(spec.decisionsText, null);
  assert.strictEqual(spec.planText, null);
});

test('parseSpec: withdrawn items, bad lines, "none" sections, a heading inside a code fence', () => {
  const text = ['<!-- forge:doc spec v1 -->', '## Requirements', '### R-001 (withdrawn)', '### R-002 Kept', 'source: idea', '- AC-002.1 (withdrawn)',
    '- AC-002.2 [manual: no test tool, fail]: Given a, when b, then c.', '```', '## Not a section', '```', '## Rule changes', 'none', '- BR-1 new',
    '## Personal data and secrets', 'none', '## Assumptions', 'none'].join('\n');
  const spec = specdoc.parseSpec(text);
  assert.deepStrictEqual(spec.sections, ['Requirements', 'Rule changes', 'Personal data and secrets', 'Assumptions']);
  assert.deepStrictEqual(spec.reqs.map((req) => [req.id, req.withdrawn]), [['R-001', true], ['R-002', false]]);
  assert.deepStrictEqual(spec.reqs[1].acs.map((ac) => [ac.id, ac.withdrawn, ac.tags]), [['AC-002.1', true, []], ['AC-002.2', false, ['manual: no test tool', 'fail']]]);
  assert.deepStrictEqual(spec.changes, [{ bad: '- BR-1 new' }]);
  assert.deepStrictEqual([spec.personal, spec.personalNone], [[], true]);
  assert.strictEqual(specdoc.parseSpec('## Summary\ntext\n').hasMarker, false);
});

test('parseSpec: the heading form of templates/parts/spec-rules.md gives the same model', () => {
  const comment = specdoc.parseSpec(base.spec);
  const heading = specdoc.parseSpec(forms.headingSpec(base.spec).replace(/## State machines\n[\s\S]*?(?=\n## )\n/, forms.STATES));
  const pick = (table) => ({ id: table.id, conds: table.conds.map((cond) => [cond.name, cond.parts]), head: table.head, rows: table.rows });
  for (const id of ['BR-014', 'BR-016', 'BR-017']) {
    assert.deepStrictEqual(pick(heading.rules.find((table) => table.id === id)), pick(comment.rules.find((table) => table.id === id)), id);
  }
  assert.deepStrictEqual(heading.noTable, [{ id: 'BR-015', reason: 'a calculation: the values are in AC-003.1' }]);
  assert.deepStrictEqual(heading.rules.find((table) => table.id === 'BR-016').properties, [{ id: 'BR-016.90', text: 'a file never holds more than 10000 rows' }]);
  assert.deepStrictEqual(heading.abuse.map((row) => [row.id, row.category, row.actor, row.end]),
    [['AB-001', 'authz-horizontal', 'insider', 'BR-017.2'], ['AB-002', 'data-leak', 'careless-user', 'risk D-007'], ['AB-003', 'enumeration', 'insider', 'R-005']]);
  assert.deepStrictEqual(heading.abuseNa, [{ category: 'state-skip', reason: 'the export changes no invoice state' }]);
  const st = heading.states[0];
  assert.deepStrictEqual([st.id, st.field, st.initial, st.states, st.events, st.head], ['BR-020', 'Export.status', 'Requested', ['Requested', 'Running', 'Done', 'Failed'], ['start', 'finish', 'fail'], ['from', 'event', 'to']]);
  assert.deepStrictEqual(st.rows[3], ['Done', 'start', 'REJECT']);
});

test('parseDecisions: the sample log', () => {
  const dec = specdoc.parseDecisions(base.decisions);
  assert.strictEqual(dec.hasMarker, true);
  assert.match(dec.idea, /^Export the invoices of one month/);
  assert.strictEqual(dec.context.length, 2);
  assert.strictEqual(dec.coverage.length, 12);
  assert.deepStrictEqual(dec.coverage[4], { line: 'data-lifecycle', end: 'open (N-001)' });
  assert.deepStrictEqual(dec.items.map((item) => item.id), ['D-001', 'D-002', 'D-003', 'D-004', 'D-005', 'D-006', 'D-007', 'D-008', 'A-001', 'N-001']);
  const d2 = dec.items[1];
  assert.deepStrictEqual([d2.kind, d2.state, d2.date, d2.origin], ['rule', 'decided', '2026-12-05', 'round-2']);
  assert.deepStrictEqual(d2.f, { picked: 'other', rec: 'a', basis: 'src/Reports/ReportBuilder.cs:3', check: 'verified', carrier: 'R-002, BR-014', 'changes-today': 'yes' });
  assert.match(d2.q, /^Q: Are voided invoices exported\?/);
  assert.strictEqual(d2.checked, 'domain none (voided, storno); code src/Reports/ReportBuilder.cs:3 conflicts; ticket FIN-1234 description 2026-12-01 agrees');
  assert.strictEqual(d2.resolved, 'user 2026-12-05 (over: code src/Reports/ReportBuilder.cs:3)');
  assert.deepStrictEqual(dec.items[8].f, { by: 'user-delegated', state: 'open' });
  assert.deepStrictEqual([dec.items[9].kind, dec.items[9].state, dec.items[9].f.state], ['N', 'open', 'open']);
  assert.strictEqual(dec.items[2].f.carrier, 'no effect (non-goals only)');
});

test('parseDecisions: a broken head line is kept as bad; the optional keys topic and needed-by are read', () => {
  const dec = specdoc.parseDecisions(['## Log', '- D-1 rule decided', '- D-009 scope decided 2026-12-06 chat', '  Q: x? A: y; with a semicolon: here',
    '  picked: free; basis: none; check: n/a; carrier: R-001; topic: export; needed-by: plan'].join('\n'));
  assert.deepStrictEqual(dec.items[0], { bad: '- D-1 rule decided' });
  assert.deepStrictEqual(dec.items[1].f, { picked: 'free', basis: 'none', check: 'n/a', carrier: 'R-001', topic: 'export', 'needed-by': 'plan' });
});

test('parseDomain: glossary, rules, tags, status and area', () => {
  const dom = specdoc.parseDomain(base.domain);
  assert.strictEqual(dom.hasMarker, true);
  assert.deepStrictEqual(dom.glossary.map((item) => item.term), ['invoice', 'voided', 'branch office']);
  assert.deepStrictEqual(dom.rules.map((rule) => [rule.id, rule.tags, rule.status, rule.statusRef, rule.area]), [
    ['BR-014', ['state'], 'confirmed', 'D-002, 2026-12-05', 'invoicing'],
    ['BR-015', ['money'], 'confirmed', 'D-004, 2026-12-05', 'invoicing'],
    ['BR-016', ['state'], 'confirmed', 'D-001, 2026-12-05', 'invoicing'],
    ['BR-017', ['permissions', 'personal-data'], 'confirmed', 'D-005, 2026-12-05', 'permissions'],
  ]);
  assert.strictEqual(dom.rules[0].line, 15);
  assert.strictEqual(dom.rules[0].block.length, 2);
  const loose = specdoc.parseDomain('- BR-020 A rule without tags.\n- BR-021 [money] No status.\n');
  assert.deepStrictEqual(loose.rules.map((rule) => [rule.id, rule.tags, rule.status]), [['BR-020', [], null], ['BR-021', ['money'], null]]);
});

test('CRLF and BOM copies give the same parse result', () => {
  assert.deepStrictEqual(specdoc.parseSpec(crlf(base.spec)), specdoc.parseSpec(base.spec));
  assert.deepStrictEqual(specdoc.parseDecisions(crlf(base.decisions)), specdoc.parseDecisions(base.decisions));
  assert.deepStrictEqual(specdoc.parseDomain(crlf(base.domain)), specdoc.parseDomain(base.domain));
  assert.strictEqual(specdoc.rulesHash(crlf(base.domain), ['BR-014']), specdoc.rulesHash(base.domain, ['BR-014']));
  assert.strictEqual(specdoc.proseLines(crlf(base.spec)), specdoc.proseLines(base.spec));
});

test('proseLines: empty lines, table rows, code fences and HTML comments do not count', () => {
  const text = ['# Title', '', '<!-- marker -->', 'one', '| a | b |', '|---|---|', '```', 'code', '```', '- two', '<!-- forge:tasks -->', 'below'].join('\n');
  assert.strictEqual(specdoc.proseLines(text), 4);
  assert.strictEqual(specdoc.proseLines(text, { untilMarker: '<!-- forge:tasks -->' }), 3);
  assert.strictEqual(specdoc.proseLines(''), 0);
});

test('proseLines: the structure lines of the templates do not count, so a withdrawn item lowers the count', () => {
  const rule = ['### BR-009 Cut at a word', 'conditions:', 'examples:', 'A word is cut at the last space.', '## Goals'];
  const stubs = ['### R-002 (withdrawn)', '- AC-002.1 (withdrawn)', '- BR-011 withdrawn', '- BR-012 (withdrawn)'];
  assert.strictEqual(specdoc.proseLines(rule.concat(stubs).join('\n')), 2, 'another heading is still counted');
  const live = ['### R-002 Export', '- AC-002.1: Given a value, when exported, then the file has it.', 'More text.'];
  assert.ok(specdoc.proseLines(live.join('\n')) > specdoc.proseLines(['### R-002 (withdrawn)', '- AC-002.1 (withdrawn)'].join('\n')));
  assert.strictEqual(specdoc.proseLines('conditions: total and tier\n- AC-002.1 (withdrawn) because of D-004'), 2, 'a label or stub with more text is prose');
});

test('rulesHash: stable when another rule or the glossary changes; changes with a touched block or a missing rule', () => {
  const ids = ['BR-014', 'BR-017'];
  const before = specdoc.rulesHash(base.domain, ids);
  assert.match(before, /^sha256:[0-9a-f]{64}$/);
  assert.strictEqual(specdoc.rulesHash(base.domain, ['BR-017', 'BR-014', 'BR-014']), before, 'order and repeats do not count');
  assert.strictEqual(specdoc.rulesHash(base.domain.replace('half up, to 2 decimals', 'half even'), ids), before, 'another rule changed');
  assert.strictEqual(specdoc.rulesHash(base.domain.replace('- invoice: a bill', '- invoice: one bill'), ids), before, 'the glossary changed');
  assert.notStrictEqual(specdoc.rulesHash(base.domain.replace('### Area: permissions', '### Area: access'), ids), before, 'the area of a touched rule');
  assert.notStrictEqual(specdoc.rulesHash(base.domain.replace('Drafts are never exported.', 'Drafts are exported.'), ids), before, 'the text of a touched rule');
  assert.notStrictEqual(specdoc.rulesHash(base.domain.replace('status: confirmed (D-005', 'status: proposed (D-005'), ids), before, 'the status line of a touched rule');
  assert.notStrictEqual(specdoc.rulesHash(base.domain.replace(/- BR-017[^\n]*\n[^\n]*\n/, ''), ids), before, 'a touched rule is gone');
  assert.notStrictEqual(specdoc.rulesHash(base.domain + '- BR-014 [money] A second rule with the same id.\n', ids), before, 'a second block with the id');
  assert.notStrictEqual(specdoc.rulesHash(base.domain, ['BR-014']), before);
});

test('BK-059: the area name and every line that Markdown joins to the rule are part of the hash', () => {
  const rule = '- BR-001 [money] Round half up.\n  status: confirmed (D-001); area: invoicing\n';
  const text = `## Rules\n### Area: invoicing\n${rule}\n### Area: permissions\n- BR-002 Admins only.\n`;
  const of = (domain) => specdoc.rulesHash(domain, ['BR-001']);
  const before = of(text);
  const after = (line) => of(text.replace(rule, rule + line + '\n'));
  for (const line of [
    'Exception: round credit notes down.', '\tException: round credit notes down.', ' Exception: round credit notes down.', '  Exception: round credit notes down.',
    '2. Credit notes are rounded down.', '#except credit notes', '\n  Exception: round credit notes down.', '\n\tException: round credit notes down.',
    '  <!-- note -->\n  Exception: round credit notes down.',
  ]) assert.notStrictEqual(after(line), before, JSON.stringify(line));
  for (const line of ['- another item', '1. another list', '# Heading', '\nA new paragraph.', '\n Another paragraph.', '<!-- note -->', '']) {
    assert.strictEqual(after(line), before, JSON.stringify(line));
  }
  const moved = text.replace(rule, '').replace('### Area: permissions\n', '### Area: permissions\n' + rule);
  assert.notStrictEqual(of(moved), before, 'the rule moved to another area, its own text did not change');
});

test('hasher "rules": live.hashKey reads the key form docs/domain.md#rules:<ids>', () => {
  const w = world();
  const key = 'docs/domain.md#rules:BR-014,BR-017';
  const before = live.hashKey(w.repo.top, key);
  assert.strictEqual(before, specdoc.rulesHash(base.domain, ['BR-014', 'BR-017']));
  w.edit('domain', 'half up, to 2 decimals', 'half even');
  assert.strictEqual(live.hashKey(w.repo.top, key), before, 'an untouched rule does not change the hash');
  w.edit('domain', 'Drafts are never exported.', 'Drafts are exported.');
  assert.notStrictEqual(live.hashKey(w.repo.top, key), before, 'a touched rule changes it');
  assert.strictEqual(rulesHasher.name, 'rules');
  assert.strictEqual(rulesHasher.hash(w.repo.top, 'docs/none.md', 'BR-014'), null, 'a missing file');
  for (const arg of ['', 'BR-14', 'BR-014,', 'BR-014;rm', undefined]) assert.strictEqual(rulesHasher.hash(w.repo.top, 'docs/domain.md', arg), null, String(arg));
  assert.strictEqual(live.hashKey(w.repo.top, 'docs/domain.md#rules:x'), null);
});

test('hasher "rules": an id with no block in the file gives null, so a key of a deleted rule locks', () => {
  const w = world();
  const key = 'docs/domain.md#rules:BR-014,BR-017';
  assert.match(live.hashKey(w.repo.top, key), /^sha256:/);
  assert.strictEqual(live.hashKey(w.repo.top, 'docs/domain.md#rules:BR-999'), null, 'an unknown id');
  assert.strictEqual(rulesHasher.hash(w.repo.top, 'docs/domain.md', 'BR-014,BR-999'), null, 'one known and one unknown id');
  fs.writeFileSync(path.join(w.repo.top, 'docs', 'domain.md'), base.domain.replace(/- BR-017[^\n]*\n[^\n]*\n/, ''));
  assert.strictEqual(live.hashKey(w.repo.top, key), null, 'a deleted rule');
});

test('diffIds: added, removed and changed IDs', () => {
  const next = base.spec
    .replace('### R-002 Voided invoices', '### R-002 Voided and cancelled invoices')
    .replace('| BR-014.5 | Paid | * | exported | normal |', '| BR-014.5 | Paid | * | exported | normal |\n| BR-014.6 | Paid | no | exported | edge |')
    .replace(/- AC-005\.1:[^\n]*\n/, '')
    .replace('| AB-004 | state-skip | user |', '| AB-004 | state-skip | insider |')
    .replace('risk: low.', 'risk: high.');
  assert.deepStrictEqual(specdoc.diffIds(base.spec, next), { added: ['BR-014.6'], removed: ['AC-005.1'], changed: ['A-001', 'AB-004', 'R-002'] });
  assert.deepStrictEqual(specdoc.diffIds(base.spec, base.spec), { added: [], removed: [], changed: [] });
});

test('diffIds: a rule row moved away stays as a line "- BR-nnn.n (withdrawn)" (run 2: rule split)', () => {
  const row = '| BR-014.5 | Paid | * | exported | normal |\n';
  assert.ok(base.spec.includes(row));
  const gone = base.spec.replace(row, '');
  assert.deepStrictEqual(specdoc.diffIds(base.spec, gone).removed, ['BR-014.5']);
  const marked = gone.replace(/(\| BR-014\.4 [^\n]*\n)/, '$1\n- BR-014.5 (withdrawn)\n');
  assert.deepStrictEqual(specdoc.diffIds(base.spec, marked).removed, []);
  assert.deepStrictEqual(specdoc.diffIds(base.spec, marked).changed, ['BR-014.5']);
});

test('fromTexts: tier S reads the decisions from the "Decisions" part of spec.md', () => {
  const docs = specdoc.fromTexts({ spec: specS, decisions: null, domain: base.domain }, 'S');
  assert.deepStrictEqual(docs.missing, []);
  assert.strictEqual(docs.decisionsIn, 'spec');
  assert.strictEqual(docs.decisions.idea, 'Round VAT per line in the monthly report.');
  assert.deepStrictEqual(docs.decisions.coverage.map((item) => item.line), ['goal', 'main-flow', 'errors', 'out-of-scope']);
  assert.deepStrictEqual(docs.decisions.items.map((item) => [item.id, item.f.check]), [['D-001', 'verified']]);
  assert.match(docs.spec.planText, /T-001/);
  assert.deepStrictEqual(specdoc.fromTexts({ spec: null, decisions: null, domain: null }, 'M').missing, ['spec', 'decisions', 'domain']);
});

test('loadDocs, decisions and domainTags read the files of the armed feature', () => {
  const w = world();
  const docs = specdoc.loadDocs(w.ctx);
  assert.strictEqual(docs.tier, 'M');
  assert.deepStrictEqual(docs.missing, []);
  assert.deepStrictEqual(docs.rel, { spec: 'docs/fin-1234-invoice-export/spec.md', decisions: 'docs/fin-1234-invoice-export/decisions.md', domain: 'docs/domain.md' });
  assert.strictEqual(docs.paths.domain, path.join(w.repo.top, 'docs', 'domain.md'));
  assert.strictEqual(docs.spec.reqs.length, 5);
  const list = specdoc.decisions(w.ctx);
  assert.deepStrictEqual(list[1], { id: 'D-002', state: 'decided', kind: 'rule', picked: 'other' });
  assert.deepStrictEqual(list[7], { id: 'D-008', state: 'decided', kind: 'default', picked: 'default' });
  assert.deepStrictEqual(list[9], { id: 'N-001', state: 'open', kind: 'N', picked: null });
  assert.deepStrictEqual(specdoc.domainTags(w.ctx), { 'BR-014': ['state'], 'BR-015': ['money'], 'BR-016': ['state'], 'BR-017': ['permissions', 'personal-data'] });
  fs.rmSync(docs.paths.decisions);
  assert.deepStrictEqual(specdoc.loadDocs(w.ctx).missing, ['decisions']);
});

test('loadDocs: tier S has one document; no feature gives ENOFEATURE', () => {
  const w = world({ tier: 'S' });
  const docs = specdoc.loadDocs(w.ctx);
  assert.deepStrictEqual([docs.tier, docs.missing, docs.decisionsIn], ['S', [], 'spec']);
  assert.ok(!fs.existsSync(docs.paths.decisions));
  assert.deepStrictEqual(specdoc.decisions(w.ctx), [{ id: 'D-001', state: 'decided', kind: 'rule', picked: 'recommended' }]);
  assert.throws(() => specdoc.loadDocs({ feature: null, repo: null }), { code: 'ENOFEATURE' });
});
