'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const rules = require('../scripts/lib/rules');

const FIX = path.join(__dirname, 'fixtures', '09b');
const SPEC = fs.readFileSync(path.join(FIX, 'rules-spec.md'), 'utf8');
const TAGS = { 'BR-001': ['money'], 'BR-002': ['state'], 'BR-003': [] };
const ANSWERED = new Set(['D-014']);

function lint(text, extra) {
  return rules.lint(text, Object.assign({ domainTags: TAGS, answered: ANSWERED }, extra));
}

function messages(result) {
  return result.errors.map((error) => `${error.id}: ${error.msg}`);
}

function has(result, pattern) {
  return messages(result).some((line) => pattern.test(line));
}

function swap(from, to) {
  assert.ok(SPEC.includes(from), 'fixture holds: ' + from);
  return SPEC.replace(from, to);
}

test('the good spec is green: 2 rules, 8 rows, 3 generated rows', () => {
  const result = lint(SPEC);
  assert.deepStrictEqual(messages(result), []);
  assert.deepStrictEqual(result.rules.map((rule) => `${rule.id} ${rule.kind}`), ['BR-001 decision', 'BR-002 state']);
  assert.strictEqual(result.rules.reduce((sum, rule) => sum + rule.rows.length, 0), 8);
  assert.deepStrictEqual(result.rules[1].generated.map((row) => `${row.id} ${row.from} ${row.event}`), [
    'BR-002.101 sent send', 'BR-002.102 closed send', 'BR-002.103 closed close',
  ]);
  assert.deepStrictEqual(result.touched, ['BR-001', 'BR-002', 'BR-003']);
  assert.deepStrictEqual(result.tags, ['money', 'state']);
});

test('the tags select the abuse categories; the rest is n/a by itself', () => {
  const result = lint(SPEC);
  assert.deepStrictEqual(result.selected, ['state-skip', 'replay', 'race', 'limit-bypass', 'value-tamper', 'time', 'reversal', 'audit-gap']);
  assert.deepStrictEqual(result.abuse.rows.map((row) => row.id), ['AB-001', 'AB-002', 'AB-003', 'AB-004']);
  assert.deepStrictEqual(result.abuse.na, ['limit-bypass', 'time', 'reversal', 'audit-gap']);
  assert.deepStrictEqual(result.abuse.generatedNa, ['authz-vertical', 'authz-horizontal', 'enumeration', 'data-leak']);
  assert.deepStrictEqual(result.abuse.risks, ['AB-004 -> D-014']);
});

test('CRLF and a BOM change nothing', () => {
  const result = lint('﻿' + SPEC.replace(/\n/g, '\r\n'));
  assert.deepStrictEqual(messages(result), []);
  assert.strictEqual(result.rules.length, 2);
});

test('a rule that is not in the domain file, or has no table, is an error', () => {
  assert.ok(has(rules.lint(SPEC, { domainTags: { 'BR-001': ['money'], 'BR-002': ['state'] }, answered: ANSWERED }), /^BR-003: is not in the domain file/));
  const bare = swap('no table: BR-003 (a fact without conditions)', '');
  assert.ok(has(lint(bare.replace('- BR-003 relied on', '- BR-003 new')), /^BR-003: has no table and no "no table: BR-003/));
  assert.ok(has(lint(bare.replace('## Rule changes', '## Notes')), /^BR-003: has no table and no "no table: BR-003/), 'no section "Rule changes": every named rule needs a table');
  assert.deepStrictEqual(messages(lint(bare)), [], 'a rule that is only relied on needs no table');
});

test('decision table: a missing combination and two results are named', () => {
  const missing = lint(swap('| BR-001.3 | false | 100 | 0% | edge |\n', ''));
  assert.ok(has(missing, /^BR-001: no row for: member=false, total=100\.\.$/));
  const twice = lint(swap('| BR-001.2 | * | 99 | 0% | edge |', '| BR-001.2 | * | 99 | 1% | edge |'));
  assert.ok(has(twice, /^BR-001: two results for: member=true, total=0\.\.99 \(BR-001\.1, BR-001\.2\)$/));
});

test('decision table: every finite bound of a range needs a row', () => {
  const result = lint(swap('| BR-001.2 | * | 99 | 0% | edge |', '| BR-001.2 | * | 50 | 0% | edge |'));
  assert.ok(has(result, /^BR-001: no row at the bound total = 99$/));
});

test('decision table: range partitions with a gap or an overlap', () => {
  assert.ok(has(lint(swap('0..99, 100..', '0..98, 100..')), /gap between 98 and 100 \(step 1\)/));
  assert.ok(has(lint(swap('0..99, 100..', '0..100, 100..')), /partitions 0\.\.100 and 100\.\. overlap/));
  assert.ok(has(lint(swap('0..99, 100..', '0-99, 100+')), /a range partition is "low\.\.high"/));
});

test('decision table: a decimal step has no gap at 99.99 to 100', () => {
  const text = swap('range(1) | 0..99, 100..', 'range(0.01) | 0..99.99, 100..').replace('| BR-001.2 | * | 99 |', '| BR-001.2 | * | 99.99 |');
  assert.deepStrictEqual(messages(lint(text)), []);
});

test('decision table: row ids, kinds, values and the type are checked', () => {
  assert.ok(has(lint(swap('| BR-001.5 | true', '| BR-001.90 | true')), /row id "BR-001\.90" must be BR-001\.1 to BR-001\.89/));
  assert.ok(has(lint(swap('| BR-001.5 | true', '| BR-001.4 | true')), /row id BR-001\.4 is used twice/));
  assert.ok(has(lint(swap('5% | abuse |', '5% | strange |')), /BR-001\.5: kind must be normal, edge or abuse/));
  assert.ok(has(lint(swap('| BR-001.3 | false | 100 |', '| BR-001.3 | maybe | 100 |')), /BR-001\.3: member = "maybe" is in no partition/));
  assert.ok(has(lint(swap('| BR-001.1 | * | 0 |', '| BR-001.1 | * | -5 |')), /BR-001\.1: total = "-5" is in no partition/));
  assert.ok(has(lint(swap('| member | bool |', '| member | text |')), /condition member: type must be enum, bool or range\(step\)/));
  assert.ok(has(lint(swap('examples:\n', 'samples:\n')), /needs a "conditions:" table and an "examples:" table/));
});

test('decision table: more than 16 rows asks for a split', () => {
  const extra = Array.from({ length: 12 }, (_, i) => `| BR-001.${i + 6} | true | ${200 + i} | 5% | normal |`).join('\n');
  const result = lint(swap('| BR-001.5 | true | 900000 | 5% | abuse |', '| BR-001.5 | true | 900000 | 5% | abuse |\n' + extra));
  assert.ok(has(result, /^BR-001: 17 rows; the limit is 16: split the rule$/));
});

test('a money rule needs a property line with an id from .90 to .99', () => {
  const bare = lint(swap('property BR-001.90: the discount is never below 0% and never above 5%', ''));
  assert.deepStrictEqual(messages(bare), [], 'the spec lint of area 03 asks for no property line, so it is a warning');
  assert.deepStrictEqual(bare.warnings.map((item) => `${item.id}: ${item.msg}`), ['BR-001: money rule needs a line "property BR-001.90: <invariant>"']);
  assert.deepStrictEqual(lint(SPEC).warnings, []);
  assert.ok(has(lint(swap('property BR-001.90:', 'property BR-001.12:')), /property id must be BR-001\.90 to BR-001\.99/));
});

test('state table: initial, reach, dead end, final and unknown names', () => {
  assert.ok(has(lint(swap('draft (initial), sent', 'draft, sent')), /exactly one state must be marked \(initial\); found 0/));
  assert.ok(has(lint(swap('sent, closed (final)', 'sent, closed (final), lost (final)')), /state "lost" cannot be reached/));
  const dead = lint(swap('closed (final)', 'closed'));
  assert.deepStrictEqual(messages(dead), []);
  assert.deepStrictEqual(dead.warnings.map((item) => `${item.id}: ${item.msg}`), ['BR-002: state "closed" is a dead end; mark it (final)']);
  assert.ok(has(lint(swap('| BR-002.3 | draft | close | REJECT | - | abuse |', '| BR-002.3 | closed | send | sent | - | abuse |')), /final state "closed" has an outgoing row/));
  assert.ok(has(lint(swap('| BR-002.2 | sent | close | closed |', '| BR-002.2 | sent | close | gone |')), /BR-002\.2: unknown state "gone"/));
  assert.ok(has(lint(swap('| BR-002.2 | sent | close |', '| BR-002.2 | sent | shut |')), /BR-002\.2: unknown event "shut"/));
});

test('state table: a pair is listed once unless both rows have a guard', () => {
  const twice = lint(swap('| BR-002.3 | draft | close | REJECT | - | abuse |', '| BR-002.3 | draft | send | REJECT | - | abuse |'));
  assert.ok(has(twice, /BR-002\.3: the pair \(draft, send\) is listed twice without guards/));
  const guarded = lint(swap('| BR-002.3 | draft | close | REJECT | - | abuse |', '| BR-002.3 | draft | send | REJECT | no line | abuse |').replace('BR-002 | BR-002.3 |', 'BR-002 | BR-002.2 |'));
  assert.ok(!has(guarded, /listed twice/));
});

test('abuse register: a selected category needs a row or an n/a line with a reason of 3 words', () => {
  assert.deepStrictEqual(messages(lint(swap('n/a: time (no deadline in this feature)\n', ''))), [], 'one row per tag is enough');
  const personal = { domainTags: Object.assign({}, TAGS, { 'BR-003': ['personal-data'] }) };
  assert.deepStrictEqual(messages(lint(SPEC, personal)), [], 'a rule that is only relied on gives no tag');
  const touched = lint(SPEC.replace('- BR-003 relied on', '- BR-003 changed'), personal);
  assert.deepStrictEqual(messages(touched), ['AB: the feature touches "personal-data" and has no abuse row for it (categories: authz-horizontal, enumeration, data-leak). Add an AB row or a line "n/a: <category> (reason)"']);
  assert.deepStrictEqual(touched.tags, ['money', 'personal-data', 'state']);
  assert.deepStrictEqual(messages(lint(SPEC.replace('- BR-003 relied on', '- BR-003 changed') + 'n/a: enumeration (no id is shown)\n', personal)), []);
  assert.ok(has(lint(swap('n/a: time (no deadline in this feature)', 'n/a: time (not needed)')), /n\/a for time needs a reason of 3 words or more/));
  assert.ok(has(lint(swap('n/a: time (', 'n/a: clock (')), /unknown category "clock"/));
  const none = lint(SPEC.slice(0, SPEC.indexOf('## Abuse cases')));
  assert.ok(has(none, /section "Abuse cases" is missing; categories needed: state-skip, replay/));
});

test('abuse register: id, category, actor and the end of a row are checked', () => {
  assert.ok(has(lint(swap('| AB-003 | replay | careless-user |', '| AB-003 | replay | hacker |')), /AB-003: actor must be one of: user, careless-user, insider, competitor/));
  assert.ok(has(lint(swap('| AB-003 | replay |', '| AB-003 | magic |')), /AB-003: unknown category "magic"/));
  assert.ok(has(lint(swap('| AB-002 | value-tamper', '| AB-2 | value-tamper')), /AB-2: id must be AB-nnn/));
  assert.ok(has(lint(swap('| BR-002 | R-001 |', '| BR-002 | R-009 |')), /AB-003: ends as "R-009": no such requirement, criterion or rule row/));
  assert.deepStrictEqual(messages(lint(swap('| BR-002 | R-001 |', '| BR-002 | AC-001.1 |'))), []);
  assert.ok(has(lint(swap('risk D-014', 'risk D-015')), /AB-004: accepted risk needs an answered D-015/));
});

test('"open" is an error, but not with --draft', () => {
  const text = swap('| BR-002 | R-001 |', '| BR-002 | open |');
  assert.ok(has(lint(text), /AB-003: ends as "open": must end as/));
  assert.deepStrictEqual(messages(lint(text, { draft: true })), []);
});

test('export: one file per rule, "*" expands to one case per partition', () => {
  const out = rules.exportRules(lint(SPEC).rules);
  assert.deepStrictEqual(out.files.map((file) => `${file.name} ${file.cases}`), ['BR-001.json 7', 'BR-002.json 6']);
  assert.strictEqual(out.cases, 13);
  assert.deepStrictEqual(out.tooLarge, []);
  const decision = JSON.parse(out.files[0].json);
  assert.deepStrictEqual(Object.keys(decision), ['forge', 'id', 'title', 'kind', 'conditions', 'rows', 'properties']);
  assert.deepStrictEqual(decision.conditions, [
    { name: 'member', type: 'bool', partitions: ['true', 'false'] },
    { name: 'total', type: 'range', step: 1, partitions: ['0..99', '100..'] },
  ]);
  assert.deepStrictEqual(decision.rows[0], { id: 'BR-001.1', kind: 'edge', result: '0%', cases: [{ member: true, total: 0 }, { member: false, total: 0 }] });
  assert.deepStrictEqual(decision.rows[2].cases, [{ member: false, total: 100 }]);
  assert.deepStrictEqual(decision.properties, [{ id: 'BR-001.90', text: 'the discount is never below 0% and never above 5%' }]);
  const state = JSON.parse(out.files[1].json);
  assert.strictEqual(state.initial, 'draft');
  assert.deepStrictEqual(state.states, ['draft', 'sent', 'closed']);
  assert.deepStrictEqual(state.rows[0], { id: 'BR-002.1', from: 'draft', event: 'send', to: 'sent', guard: 'at least one line', kind: 'normal' });
  assert.deepStrictEqual(state.rows[3], { id: 'BR-002.101', from: 'sent', event: 'send', to: 'REJECT', guard: '-', kind: 'generated' });
});

test('export: the text is stable, ends with one LF and has no CR', () => {
  const a = rules.exportRules(lint(SPEC).rules);
  const b = rules.exportRules(lint(SPEC.replace(/\n/g, '\r\n')).rules.reverse());
  assert.deepStrictEqual(a.files, b.files);
  for (const file of a.files) {
    assert.ok(file.json.endsWith('}\n') && !file.json.includes('\r'));
  }
});

test('export: a rule above 64 cases is reported, and lint already says so (run 2)', () => {
  const conds = ['a', 'b', 'c', 'd'].map((name) => `| ${name} | enum | x, y, z |`).join('\n');
  const text = [
    '## Rules by example', '', '### BR-001 Big', 'conditions:', '| condition | type | partitions |', '|---|---|---|', conds, '',
    'examples:', '| id | a | b | c | d | result | kind |', '|---|---|---|---|---|---|---|', '| BR-001.1 | * | * | * | * | ok | normal |', '',
  ].join('\n');
  const result = rules.lint(text, { domainTags: { 'BR-001': [] } });
  assert.deepStrictEqual(messages(result), ['BR-001: expands to 81 cases (limit 64). Split the rule or replace "*" by values']);
  assert.deepStrictEqual(rules.exportRules(result.rules).tooLarge, [{ id: 'BR-001', cases: 81 }]);
});

test('a line "- BR-nnn.n (withdrawn)" below a table changes nothing in the rules lint (run 2: rule split)', () => {
  const text = swap('| BR-001.5 | true | 900000 | 5% | abuse |\n', '| BR-001.5 | true | 900000 | 5% | abuse |\n\n- BR-001.9 (withdrawn)\n');
  assert.deepStrictEqual(messages(lint(text)), messages(lint(SPEC)));
  assert.deepStrictEqual(lint(text).rules.find((rule) => rule.id === 'BR-001').rows.map((row) => row.id), lint(SPEC).rules.find((rule) => rule.id === 'BR-001').rows.map((row) => row.id));
});

test('the categories and actors come from rules/abuse.json', () => {
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'rules', 'abuse.json'), 'utf8'));
  assert.deepStrictEqual(rules.CATEGORIES.map((item) => item.id), data.categories.map((item) => item.id));
  assert.strictEqual(rules.CATEGORIES.length, 12);
  assert.deepStrictEqual(rules.ACTORS, ['user', 'careless-user', 'insider', 'competitor']);
});

test('the template part of the spec lints green', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'templates', 'parts', 'spec-rules.md'), 'utf8');
  const result = rules.lint(text, { domainTags: { 'BR-001': ['money'], 'BR-002': ['state'], 'BR-003': [] } });
  const other = messages(result).filter((line) => !/^AB: category/.test(line));
  assert.deepStrictEqual(other, []);
});

test('a pathological line does not hang the parser', () => {
  const long = '| ' + 'a |'.repeat(2000) + ' '.repeat(4000);
  const started = Date.now();
  lint(SPEC + '\n' + long + '\n' + '<!--'.repeat(1000) + '\n');
  assert.ok(Date.now() - started < 500);
});

const MARKED = [
  '## Rules by example', '',
  '<!-- forge:rule BR-001 -->', '- member: yes | no', '- total: 0..99.99 | 100..', '',
  '| row | member | total | result | kind |', '|---|---|---|---|---|',
  '| BR-001.1 | * | 0 | 0% | edge |', '| BR-001.2 | * | 99.99 | 0% | edge |',
  '| BR-001.3 | no | 100 | 0% | edge |', '| BR-001.4 | yes | 100 | 5% | edge |', '',
  'property BR-001.90: the discount is never above 5%', '',
  '## Abuse cases', '',
  '| id | category | actor | scenario | end |', '|---|---|---|---|---|',
  '| AB-001 | value-tamper | user | Sends a huge total | BR-001.4 |',
  ...['replay', 'race', 'limit-bypass', 'time', 'reversal', 'audit-gap'].map((id) => `n/a: ${id} (one order, one owner)`), '',
].join('\n');

function lintMarked(text) {
  return rules.lint(text, { domainTags: { 'BR-001': ['money'] }, answered: new Set() });
}

test('the marker form of a rule block is read like the heading form', () => {
  const result = lintMarked(MARKED);
  assert.deepStrictEqual(messages(result), []);
  assert.deepStrictEqual(result.rules[0].conditions, [
    { name: 'member', type: 'bool', partitions: ['true', 'false'] },
    { name: 'total', type: 'range', step: 0.01, partitions: ['0..99.99', '100..'] },
  ]);
  assert.deepStrictEqual(result.rules[0].rows.map((row) => row.given.member), ['*', '*', 'false', 'true']);
  assert.deepStrictEqual(result.abuse.rows.map((row) => `${row.id} ${row.text} ${row.ends}`), ['AB-001 Sends a huge total BR-001.4']);
  const file = rules.exportRules(result.rules).files[0];
  assert.deepStrictEqual(JSON.parse(file.json).rows[3].cases, [{ member: true, total: 100 }]);
});

test('the marker form keeps the checks: gap, missing combination, two results; "calc" allows several results', () => {
  assert.ok(has(lintMarked(MARKED.replace('0..99.99 | 100..', '0..99.5 | 100..')), /gap between 99\.5 and 100 \(step 0\.1\)/));
  assert.ok(has(lintMarked(MARKED.replace('| BR-001.3 | no | 100 | 0% | edge |\n', '')), /no row for: member=false, total=100\.\./));
  const two = MARKED.replace('| BR-001.4 | yes | 100 | 5% | edge |', '| BR-001.4 | yes | 100 | 5% | edge |\n| BR-001.5 | yes | 500 | 7% | normal |');
  assert.ok(has(lintMarked(two), /two results for: member=true, total=100\.\./));
  assert.deepStrictEqual(messages(lintMarked(two.replace('forge:rule BR-001 -->', 'forge:rule BR-001 calc -->'))), []);
  assert.ok(has(lintMarked(MARKED.replace('- member: yes | no\n- total: 0..99.99 | 100..\n', '')), /BR-001: has no condition line/));
});

test('a bool cell may be yes or no; the heading form reads the column "row" as the id', () => {
  const text = swap('| id | member | total | result | kind |', '| row | member | total | result | kind |')
    .replace('| BR-001.3 | false | 100 |', '| BR-001.3 | no | 100 |').replace('| BR-001.4 | true | 100 |', '| BR-001.4 | yes | 100 |');
  assert.deepStrictEqual(messages(lint(text)), []);
  assert.ok(has(lint(swap('| BR-001.3 | false | 100 |', '| BR-001.3 | maybe | 100 |')), /member = "maybe" is in no partition/));
});

test('the abuse table needs no column "touches"; "case" and "ends as" stay required', () => {
  const header = '| id | category | actor | case | touches | ends as |';
  assert.ok(has(lint(swap(header, '| id | category | actor | case | touches | result |')), /AB: table has no column "ends as"/));
  assert.ok(has(lint(swap(header, '| id | category | actor | text | touches | ends as |')), /AB: table has no column "case"/));
  assert.deepStrictEqual(messages(lint(swap(header, '| id | category | actor | scenario | touches | end |'))), []);
});

const SAMPLE_03 = path.join(__dirname, 'fixtures', '03-intake-discover-spec');

function sample03() {
  const specdoc = require('../scripts/lib/specdoc');
  const speclint = require('../scripts/lib/speclint');
  const spec = fs.readFileSync(path.join(SAMPLE_03, 'sample', 'docs', 'fin-1234-invoice-export', 'spec.md'), 'utf8');
  const domain = specdoc.parseDomain(fs.readFileSync(path.join(SAMPLE_03, 'sample', 'docs', 'domain.md'), 'utf8'));
  const domainTags = {};
  for (const rule of domain.rules) domainTags[rule.id] = rule.tags;
  return { spec, domainTags, answered: new Set(['D-007']), specdoc, speclint };
}

test('D-B: the sample spec of area 03 (marker form, yes/no, one abuse row per tag, an n/a row, marker states) is green', () => {
  const s = sample03();
  const result = rules.lint(s.spec, { domainTags: s.domainTags, answered: s.answered });
  assert.deepStrictEqual(messages(result), []);
  assert.deepStrictEqual(result.rules.map((rule) => `${rule.id} ${rule.rows.length}`), ['BR-014 5', 'BR-015 4', 'BR-016 4', 'BR-017 5']);
  assert.strictEqual(result.markerStates, 1);
  assert.deepStrictEqual(result.abuse.naRows.map((row) => row.id), ['AB-004']);
  assert.ok(result.abuse.na.includes('state-skip'));
  assert.ok(!result.tags.includes('money'), 'BR-015 is only relied on');
  assert.deepStrictEqual(result.warnings.map((item) => item.id), ['BR-015']);
  const ids = result.rules.flatMap((rule) => rule.rows.map((row) => row.id));
  const theirs = s.specdoc.parseSpec(s.spec).rules.flatMap((table) => table.rows.map((row) => row[0]));
  assert.deepStrictEqual(ids, theirs, 'the same row ids as specdoc.parseSpec');
});

test('D-B: the heading form of the area 03 fixture is green and gives the same row ids as the marker form', () => {
  const s = sample03();
  const forms = require('./fixtures/03-intake-discover-spec/forms');
  const text = forms.swap(forms.headingSpec(s.spec), 'State machines', forms.STATES);
  const tags = Object.assign({}, s.domainTags, { 'BR-020': ['state'] });
  const result = rules.lint(text, { domainTags: tags, answered: s.answered });
  assert.deepStrictEqual(messages(result), []);
  assert.deepStrictEqual(result.rules.map((rule) => `${rule.id} ${rule.kind}`), ['BR-014 decision', 'BR-016 decision', 'BR-017 decision', 'BR-020 state']);
});

test('D-B: a state table with only from, event, to is read; its rows have no id; "- states:" and "|" lists are read', () => {
  const text = swap('| id | from | event | to | guard | kind |\n|---|---|---|---|---|---|\n| BR-002.1 | draft | send | sent | at least one line | normal |\n| BR-002.2 | sent | close | closed | - | normal |\n| BR-002.3 | draft | close | REJECT | - | abuse |',
    '| from | event | to |\n|---|---|---|\n| draft | send | sent |\n| sent | close | closed |\n| draft | close | REJECT |')
    .replace('states: draft (initial), sent, closed (final)', '- states: draft (initial) | sent | closed (final)').replace('events: send, close', '- events: send | close')
    .replace('| BR-002 | BR-002.3 |', '| BR-002 | R-001 |');
  const result = lint(text);
  assert.deepStrictEqual(messages(result), []);
  const state = result.rules.find((rule) => rule.id === 'BR-002');
  assert.deepStrictEqual(state.rows.map((row) => [row.id, row.kind, row.guard]), [['', 'normal', '-'], ['', 'normal', '-'], ['', 'normal', '-']]);
  assert.strictEqual(state.generated.length, 3);
  assert.deepStrictEqual(JSON.parse(rules.exportRules([state]).files[0].json).rows[0], { id: null, from: 'draft', event: 'send', to: 'sent', guard: '-', kind: 'normal' });
  assert.ok(has(lint(text.replace('| sent | close | closed |', '| sent | close | gone |')), /sent \+ close: unknown state "gone"/));
});

test('D-B: an abuse row that ends as n/a needs "n/a (<reason>)" in the case cell; a number may hold commas', () => {
  const na = swap('| BR-002 | risk D-014 |\n', '| BR-002 | risk D-014 |\n| AB-005 | time | user | n/a (no deadline in this feature) | BR-002 | n/a |\n').replace('n/a: time (no deadline in this feature)\n', '');
  const result = lint(na);
  assert.deepStrictEqual(messages(result), []);
  assert.deepStrictEqual(result.abuse.rows.length, 4);
  assert.ok(result.abuse.na.includes('time'));
  assert.ok(has(lint(na.replace('n/a (no deadline in this feature)', 'not needed')), /AB-005: an n\/a row needs the reason in the case cell/));
  assert.deepStrictEqual(messages(lint(swap('| BR-001.5 | true | 900000 |', '| BR-001.5 | true | 900,000 |'))), []);
});
