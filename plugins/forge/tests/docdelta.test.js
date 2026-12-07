'use strict';
const test = require('node:test');
const assert = require('node:assert');
const docdelta = require('../scripts/lib/docdelta');
const docs = require('./fixtures/04-design-plan-tiers/docs');

const SPEC = [
  '# Spec', '', 'Intro text.', '',
  '## Requirements', '',
  '### R-001 Export', 'source: D-001',
  '- AC-001.1: Given a, when b, then c.',
  '  More about the first criterion.',
  '- AC-001.2: Given d, when e, then f.',
  '- AC-001.10: Given g, when h, then i.',
  '',
  '### R-002 Filter',
  '- AC-002.1: Given j, when k, then l.',
  '',
  '## Abuse cases', '',
  '| id | category |', '|---|---|', '| AB-001 | tenant |',
  '',
  '## Verify', '', '```forge-verify', 'task: ./dev test', '```', '',
].join('\n');

function sorted(delta) {
  const out = {};
  for (const key of Object.keys(delta)) out[key] = delta[key].slice().sort();
  return out;
}

const NONE = { added: [], changed: [], removed: [], editorial: [], blocks: [] };

test('docdelta: blocks cuts a document by ID, prose section and forge block', () => {
  const cut = docdelta.blocks(SPEC);
  assert.deepStrictEqual([...cut.text.keys()].sort(), ['AB-001', 'AC-001.1', 'AC-001.10', 'AC-001.2', 'AC-002.1', 'R-001', 'R-002', 'block:forge-verify',
    'prose:Spec', 'prose:Spec > Abuse cases', 'prose:Spec > Requirements', 'prose:Spec > Verify']);
  assert.strictEqual(cut.text.get('AC-001.1'), '- AC-001.1: Given a, when b, then c.\n  More about the first criterion.\n');
  assert.strictEqual(cut.text.get('R-001'), '### R-001 Export\nsource: D-001\n');
  assert.strictEqual(cut.text.get('block:forge-verify'), '```forge-verify\ntask: ./dev test\n```\n');
  assert.match(cut.hash.get('R-001'), /^[0-9a-f]{64}$/);
  assert.deepStrictEqual([...docdelta.blocks(SPEC.replace(/\n/g, '\r\n')).hash], [...cut.hash], 'CRLF gives the same blocks');
  assert.deepStrictEqual([...docdelta.blocks('﻿' + SPEC).hash], [...cut.hash], 'a BOM gives the same blocks');
  assert.strictEqual(docdelta.blocks(null).text.size, 0);
});

test('docdelta: changed, added and removed IDs; equal texts give an empty delta', () => {
  assert.deepStrictEqual(docdelta.delta(SPEC, SPEC), NONE);
  assert.ok(docdelta.isEmpty(docdelta.delta(SPEC, SPEC)));
  const changed = SPEC.replace('then f.', 'then F.');
  assert.deepStrictEqual(docdelta.delta(SPEC, changed), Object.assign({}, NONE, { changed: ['AC-001.2'] }));
  const added = SPEC.replace('- AC-002.1: Given j, when k, then l.', '- AC-002.1: Given j, when k, then l.\n- AC-002.2: Given m, when n, then o.');
  assert.deepStrictEqual(docdelta.delta(SPEC, added), Object.assign({}, NONE, { added: ['AC-002.2'] }));
  assert.deepStrictEqual(docdelta.delta(added, SPEC), Object.assign({}, NONE, { removed: ['AC-002.2'] }));
  const row = SPEC.replace('| AB-001 | tenant |', '| AB-001 | tenant of another user |\n| AB-002 | replay |');
  assert.deepStrictEqual(sorted(docdelta.delta(SPEC, row)), Object.assign({}, NONE, { changed: ['AB-001'], added: ['AB-002'] }));
  assert.ok(!docdelta.isEmpty(docdelta.delta(SPEC, row)));
});

test('docdelta: nested IDs: a child change does not change its parent, a parent change does not change its children', () => {
  const child = SPEC.replace('More about the first criterion.', 'More about it.');
  assert.deepStrictEqual(docdelta.delta(SPEC, child).changed, ['AC-001.1']);
  const parent = SPEC.replace('source: D-001', 'source: D-002');
  assert.deepStrictEqual(docdelta.delta(SPEC, parent).changed, ['R-001']);
  const title = SPEC.replace('### R-002 Filter', '### R-002 Filter by customer');
  assert.deepStrictEqual(docdelta.delta(SPEC, title), Object.assign({}, NONE, { changed: ['R-002'], editorial: [] }));
});

test('docdelta: AC-001.1 against AC-001.10, M1 against M10, FL and FD against F', () => {
  const ten = SPEC.replace('then i.', 'then I.');
  assert.deepStrictEqual(docdelta.delta(SPEC, ten).changed, ['AC-001.10']);
  const plan = '### M1 First\n- demo: via http: a\n\n### M10 Tenth\n- demo: via http: b\n';
  assert.deepStrictEqual(docdelta.delta(plan, plan.replace('via http: b', 'via cli: b')).changed, ['M10']);
  assert.deepStrictEqual(docdelta.delta(plan, plan.replace('via http: a', 'via cli: a')).changed, ['M1']);
  const road = '| F-01 | invoices |\n| FL-001 | flow |\n| FD-001 | finding |\n';
  assert.deepStrictEqual([...docdelta.blocks(road).text.keys()], ['F-01', 'FL-001', 'FD-001']);
  assert.deepStrictEqual(docdelta.delta(road, road.replace('| flow |', '| flow two |')).changed, ['FL-001']);
  assert.deepStrictEqual([...docdelta.blocks('- AC-001.1x: no id\n- R-0011 no id\n').text.keys()], ['prose:(top)']);
});

test('docdelta: ranges in a first cell are expanded; a cell that is no ID stays prose', () => {
  const plan = '## Milestones\n### M1 Go\n| Covers | Level |\n|---|---|\n| AC-001.1..3 | e2e |\n| S-001, AB-001 | unit |\n';
  const cut = docdelta.blocks(plan);
  assert.deepStrictEqual([...cut.text.keys()], ['prose:Milestones', 'M1', 'AC-001.1', 'AC-001.2', 'AC-001.3', 'S-001', 'AB-001']);
  assert.deepStrictEqual(docdelta.delta(plan, plan.replace('| e2e |', '| unit |')).changed, ['AC-001.1', 'AC-001.2', 'AC-001.3']);
  assert.deepStrictEqual(docdelta.expandIds('AC-001.1..3, S-001, `BR-014`, nonsense, AC-002.2..AC-002.3'), ['AC-001.1', 'AC-001.2', 'AC-001.3', 'S-001', 'BR-014', '?nonsense', 'AC-002.2', 'AC-002.3']);
  assert.deepStrictEqual(docdelta.expandIds('AC-001.5..2'), ['?AC-001.5..2']);
  assert.strictEqual(docdelta.expandIds('AC-001.1..500').length, 1, 'a huge range is not expanded');
});

test('docdelta: prose changes are editorial; a forge block change is listed under blocks', () => {
  assert.deepStrictEqual(docdelta.delta(SPEC, SPEC.replace('Intro text.', 'Intro text, longer.')), Object.assign({}, NONE, { editorial: ['prose:Spec'] }));
  assert.deepStrictEqual(docdelta.delta(SPEC, SPEC.replace('task: ./dev test', 'task: ./dev check')), Object.assign({}, NONE, { blocks: ['block:forge-verify'] }));
  assert.deepStrictEqual(docdelta.delta(SPEC, SPEC.replace('```forge-verify\ntask: ./dev test\n```\n', '')).blocks, ['block:forge-verify']);
  const fenced = '## Notes\n```\n### R-009 not a heading\n- AC-009.1: not an item\n```\n';
  assert.deepStrictEqual([...docdelta.blocks(fenced).text.keys()], ['prose:Notes'], 'IDs inside a plain code fence define nothing');
});

test('docdelta: the delta of the fixture plan names the changed coverage row and the verify block', () => {
  const next = docs.swap(docs.swap(docs.PLAN, '| AB-001 | integration | |', '| AB-001 | e2e | |'), 'final: ./dev verify', 'final: ./dev verify --all');
  assert.deepStrictEqual(docdelta.delta(docs.PLAN, next), Object.assign({}, NONE, { changed: ['AB-001'], blocks: ['block:forge-verify'] }));
});

test('docdelta: summaryLines prints the delta in the fixed order', () => {
  assert.deepStrictEqual(docdelta.summaryLines(null), ['first proposal']);
  assert.deepStrictEqual(docdelta.summaryLines(docdelta.delta(SPEC, SPEC)), ['no change']);
  const d = { changed: ['AC-003.2'], added: ['AC-003.4'], removed: [], editorial: ['prose:a', 'prose:b'], blocks: ['block:forge-verify'] };
  assert.deepStrictEqual(docdelta.summaryLines(d), ['changed: AC-003.2; added: AC-003.4; removed: none; editorial: 2 sections; blocks: forge-verify']);
  assert.deepStrictEqual(docdelta.summaryLines(Object.assign({}, NONE, { editorial: ['prose:a'] })), ['changed: none; added: none; removed: none; editorial: 1 section']);
  const many = Object.assign({}, NONE, { changed: Array.from({ length: 11 }, (_, i) => `AC-001.${i + 1}`) });
  assert.deepStrictEqual(docdelta.summaryLines(many, { max: 2 }), ['changed: AC-001.1, AC-001.2 (+9 more); added: none; removed: none']);
});
