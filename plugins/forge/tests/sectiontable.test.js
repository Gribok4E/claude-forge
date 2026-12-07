'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { section, table } = require('../scripts/lib/sectiontable');

const DOC = [
  '# Design',
  '',
  '## DS-05 Local stack',
  '',
  'Runner: compose',
  '',
  '| Component | Role | Image and tag |',
  '|---|:---:|---|',
  '| api | app | built |',
  '| db | dependency | postgres:17-alpine |',
  '| odd \\| name | fake |',
  '',
  '### Exceptions',
  '',
  'Exception: SL03 compose.yaml:14 fixed port for the legacy client',
  '',
  '```',
  '## DS-99 Local stack',
  '```',
  '',
  '## DS-06 Observability',
  '',
  'Mode: build',
].join('\r\n');

test('sectiontable: a section is found by the end of its heading, at any level', () => {
  const found = section(DOC, 'local stack');
  assert.equal(found.startLine, 3);
  assert.equal(found.level, 2);
  assert.equal(found.lines[1], 'Runner: compose');
  assert.ok(found.lines.includes('### Exceptions'), 'a deeper heading stays inside');
  assert.ok(found.lines.includes('## DS-99 Local stack'), 'a heading in a code fence does not end the section');
  assert.ok(!found.lines.includes('Mode: build'));
  assert.equal(found.lines.length, 17);
  const sub = section(DOC, 'Exceptions');
  assert.equal(sub.startLine, 13);
  assert.equal(sub.level, 3);
  assert.ok(sub.lines.some((l) => l.startsWith('Exception: SL03')));
  assert.ok(!sub.lines.includes('Mode: build'));
  assert.deepEqual(section(DOC, 'Observability').lines, ['', 'Mode: build']);
});

test('sectiontable: a missing section, an empty heading and an empty text give null', () => {
  assert.equal(section(DOC, 'Tools and downloads'), null);
  assert.equal(section(DOC, ''), null);
  assert.equal(section('', 'x'), null);
  assert.equal(section(null, 'x'), null);
  assert.equal(section('```\n## Local stack\n```\n', 'Local stack'), null);
});

test('sectiontable: the first table is read with its line numbers', () => {
  const rows = table(section(DOC, 'Local stack').lines);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], { line: 6, cells: { Component: 'api', Role: 'app', 'Image and tag': 'built' } });
  assert.equal(rows[1].cells['Image and tag'], 'postgres:17-alpine');
  assert.deepEqual(rows[2].cells, { Component: 'odd | name', Role: 'fake', 'Image and tag': '' });
});

test('sectiontable: no table gives an empty list; text input works', () => {
  assert.deepEqual(table(['plain', '| a | b |', 'no rule row']), []);
  assert.deepEqual(table([]), []);
  assert.deepEqual(table('| A | B |\n|---|---|\n| 1 | 2 |\n\n| C |\n|---|\n| 3 |\n'), [{ line: 3, cells: { A: '1', B: '2' } }]);
});
