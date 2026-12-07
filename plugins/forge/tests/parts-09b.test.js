'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'templates', 'parts');
const FILES = ['spec-rules.md', 'design-quality.md', 'design-security.md'];
const CATEGORIES = ['authz-vertical', 'authz-horizontal', 'state-skip', 'replay', 'race', 'limit-bypass', 'value-tamper', 'enumeration', 'data-leak', 'time', 'reversal', 'audit-gap'];
const ACTORS = ['user', 'careless-user', 'insider', 'competitor'];
const CHECKS = ['format', 'lint', 'build-warnings', 'complexity', 'architecture', 'unit-tests', 'coverage', 'mutation', 'dependencies', 'audit', 'secrets', 'schema'];

function raw(name) {
  return fs.readFileSync(path.join(DIR, name), 'utf8');
}

function linesOf(name) {
  return raw(name).split('\n');
}

function cells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
}

function sectionOf(lines, heading) {
  const start = lines.indexOf(heading);
  assert.ok(start >= 0, 'heading not found: ' + heading);
  const level = heading.indexOf(' ');
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    const m = /^(#+) /.exec(lines[i]);
    if (m && m[1].length <= level) { end = i; break; }
  }
  return lines.slice(start + 1, end);
}

function tables(body) {
  const out = [];
  for (let i = 0; i < body.length; i++) {
    if (!body[i].startsWith('|') || !/^\|(?:\s*-{3,}\s*\|)+$/.test(body[i + 1] || '')) continue;
    const header = cells(body[i]);
    const rows = [];
    for (i += 2; i < body.length && body[i].startsWith('|'); i++) rows.push(cells(body[i]));
    for (const r of rows) assert.strictEqual(r.length, header.length, 'cell count in row: ' + r[0]);
    out.push({ header, rows, label: '' });
  }
  return out;
}

function headings(lines) {
  return lines.filter((l) => /^#{1,6} /.test(l));
}

test('each part is plain text: LF, ASCII, final newline, no tab, no trailing space, short', () => {
  for (const name of FILES) {
    const text = raw(name);
    assert.ok(!text.includes('\r'), name + ': CR found');
    assert.ok(!text.includes('\t'), name + ': tab found');
    assert.ok(/^[\x0a\x20-\x7e]*$/.test(text), name + ': non-ASCII character');
    assert.ok(text.endsWith('\n') && !text.endsWith('\n\n'), name + ': must end with one newline');
    assert.ok(!/ \n/.test(text), name + ': trailing space');
    assert.ok(text.split('\n').length - 1 <= 70, name + ': more than 70 lines');
  }
});

test('no part holds a home path or an e-mail address', () => {
  for (const name of FILES) {
    const text = raw(name);
    assert.ok(!/\/Users\/|\/home\/|[A-Za-z]:\\Users\\/.test(text), name + ': home path');
    assert.ok(!/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(text), name + ': e-mail address');
  }
});

test('spec-rules: the three sections in the order of spec.md', () => {
  const tops = headings(linesOf('spec-rules.md')).filter((h) => h.startsWith('## '));
  assert.deepStrictEqual(tops, ['## Rules by example', '## State machines', '## Abuse cases']);
});

test('spec-rules: the decision example has a conditions table, an examples table and a property line', () => {
  const body = sectionOf(linesOf('spec-rules.md'), '## Rules by example');
  assert.ok(body.some((l) => /^no table: BR-\d{3} \(.+\)$/.test(l)), 'a "no table" line');
  const blocks = body.filter((l) => /^### /.test(l));
  assert.strictEqual(blocks.length, 1);
  const id = /^### (BR-\d{3}) \S/.exec(blocks[0])[1];
  assert.ok(body.indexOf('conditions:') > 0 && body.indexOf('examples:') > body.indexOf('conditions:'));
  const [conds, examples] = tables(body);
  assert.deepStrictEqual(conds.header, ['condition', 'type', 'partitions']);
  for (const r of conds.rows) assert.match(r[1], /^(enum|bool|range\(\d+(\.\d+)?\))$/);
  assert.deepStrictEqual(examples.header, ['id', ...conds.rows.map((r) => r[0]), 'result', 'kind']);
  examples.rows.forEach((r, i) => {
    assert.strictEqual(r[0], id + '.' + (i + 1));
    assert.ok(['normal', 'edge', 'abuse'].includes(r[r.length - 1]), 'kind: ' + r[r.length - 1]);
  });
  assert.ok(examples.rows.length <= 16);
  assert.ok(body.some((l) => new RegExp('^property ' + id + '\\.90: \\S').test(l)), 'a property line');
});

test('spec-rules: every range bound of the example has a row and every combination has one result', () => {
  const body = sectionOf(linesOf('spec-rules.md'), '## Rules by example');
  const [conds, examples] = tables(body);
  const parts = conds.rows.map((r) => (r[1] === 'bool' ? ['true', 'false'] : r[2].split(',').map((p) => p.trim())));
  const fits = (ci, pi, v) => {
    if (v === '*') return true;
    if (!conds.rows[ci][1].startsWith('range')) return v === parts[ci][pi];
    const [lo, hi] = parts[ci][pi].split('..');
    return Number(v) >= (lo === '' ? -Infinity : Number(lo)) && Number(v) <= (hi === '' ? Infinity : Number(hi));
  };
  const combos = parts.reduce((acc, p) => acc.flatMap((a) => p.map((_, i) => [...a, i])), [[]]);
  for (const combo of combos) {
    const hit = examples.rows.filter((r) => combo.every((pi, ci) => fits(ci, pi, r[ci + 1])));
    assert.ok(hit.length >= 1, 'no row for combination ' + combo.join(','));
    assert.strictEqual(new Set(hit.map((r) => r[r.length - 2])).size, 1, 'two results for combination ' + combo.join(','));
  }
  conds.rows.forEach((c, ci) => {
    if (!c[1].startsWith('range')) return;
    for (const bound of parts[ci].flatMap((p) => p.split('..')).filter((b) => b !== '')) {
      assert.ok(examples.rows.some((r) => r[ci + 1] === bound), 'no row at the bound ' + c[0] + ' = ' + bound);
    }
  });
});

test('spec-rules: the state example has field, states, events and a consistent table', () => {
  const body = sectionOf(linesOf('spec-rules.md'), '## State machines');
  const id = /^### (BR-\d{3}) \S/.exec(body.find((l) => l.startsWith('### ')))[1];
  const get = (key) => body.find((l) => l.startsWith(key + ': ')).slice(key.length + 2);
  assert.ok(get('field'));
  const states = get('states').split(',').map((s) => s.trim());
  assert.strictEqual(states.filter((s) => s.endsWith('(initial)')).length, 1);
  assert.ok(states.some((s) => s.endsWith('(final)')));
  const names = states.map((s) => s.replace(/\s*\((initial|final)\)$/, ''));
  const events = get('events').split(',').map((s) => s.trim());
  const [t] = tables(body);
  assert.deepStrictEqual(t.header, ['id', 'from', 'event', 'to', 'guard', 'kind']);
  t.rows.forEach((r, i) => {
    assert.strictEqual(r[0], id + '.' + (i + 1));
    assert.ok(names.includes(r[1]), 'from: ' + r[1]);
    assert.ok(events.includes(r[2]), 'event: ' + r[2]);
    assert.ok(r[3] === 'REJECT' || names.includes(r[3]), 'to: ' + r[3]);
    assert.ok(['normal', 'edge', 'abuse'].includes(r[5]));
  });
  for (const s of names.slice(1)) assert.ok(t.rows.some((r) => r[3] === s), 'state not reached: ' + s);
});

test('spec-rules: the abuse example uses a known category, a known actor and an end that exists', () => {
  const lines = linesOf('spec-rules.md');
  const body = sectionOf(lines, '## Abuse cases');
  const [t] = tables(body);
  assert.deepStrictEqual(t.header, ['id', 'category', 'actor', 'case', 'touches', 'ends as']);
  assert.ok(t.rows.length >= 1);
  const rowIds = lines.filter((l) => /^\| BR-\d{3}\.\d+ /.test(l)).map((l) => cells(l)[0]);
  for (const r of t.rows) {
    assert.match(r[0], /^AB-\d{3}$/);
    assert.ok(CATEGORIES.includes(r[1]), 'category: ' + r[1]);
    assert.ok(ACTORS.includes(r[2]), 'actor: ' + r[2]);
    assert.ok(rowIds.includes(r[5]), 'ends as: ' + r[5]);
  }
  const na = body.map((l) => /^n\/a: ([a-z-]+) \((.+)\)$/.exec(l)).filter(Boolean);
  assert.ok(na.length >= 1, 'an "n/a" line');
  for (const m of na) {
    assert.ok(CATEGORIES.includes(m[1]), 'category: ' + m[1]);
    assert.ok(m[2].trim().split(/\s+/).length >= 3, 'reason of 3 words or more');
  }
});

test('spec-rules: the category and actor lists equal rules/abuse.json when that file exists', (t) => {
  const file = path.join(__dirname, '..', 'rules', 'abuse.json');
  if (!fs.existsSync(file)) return t.skip('rules/abuse.json is not built yet');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(data.categories.map((c) => c.id), CATEGORIES);
  assert.deepStrictEqual(data.actors, ACTORS);
});

test('design-quality: three sections with their tables and the twelve check keys', () => {
  const lines = linesOf('design-quality.md');
  assert.deepStrictEqual(headings(lines), ['## DS-nn Quality profile', '## DS-nn Dependency rules', '## DS-nn External calls']);
  const [profile] = tables(sectionOf(lines, '## DS-nn Quality profile'));
  assert.deepStrictEqual(profile.header, ['check', 'tool', 'command', 'report', 'source', 'mode', 'threshold']);
  assert.deepStrictEqual(profile.rows.map((r) => r[0]), CHECKS);
  assert.deepStrictEqual(tables(sectionOf(lines, '## DS-nn Dependency rules'))[0].header, ['rule', 'enforced by (test or lint rule)']);
  assert.deepStrictEqual(tables(sectionOf(lines, '## DS-nn External calls'))[0].header, ['call', 'timeout', 'retries', 'idempotent', 'fake']);
});

test('design-quality: the allowed values of source and mode are named; coverage asks for a number', () => {
  const text = raw('design-quality.md');
  for (const word of ['`repo`', '`recipe`', '`user`', '`gate`', '`report`', '`none (reason)`']) assert.ok(text.includes(word), 'value: ' + word);
  const [profile] = tables(sectionOf(linesOf('design-quality.md'), '## DS-nn Quality profile'));
  const coverage = profile.rows.find((r) => r[0] === 'coverage');
  assert.match(coverage[6], /1-100/);
  assert.notStrictEqual(coverage[3], '-');
});

test('design-security: one Security section with the seven tables in order', () => {
  const lines = linesOf('design-security.md');
  assert.deepStrictEqual(headings(lines), ['## DS-nn Security', '### Trust boundaries', '### Authorization matrix', '### Secrets', '### Personal data',
    '### Supply chain', '### Critical operations', '### Server-set fields']);
  const head = (h) => tables(sectionOf(lines, h))[0].header;
  assert.deepStrictEqual(head('### Trust boundaries'), ['boundary', 'who crosses', 'check']);
  assert.deepStrictEqual(head('### Authorization matrix').slice(0, 2), ['operation', 'anonymous']);
  assert.ok(head('### Authorization matrix').length >= 3, 'at least one role column');
  assert.deepStrictEqual(head('### Secrets'), ['secret', 'where it lives locally', 'where in production', 'never in']);
  assert.deepStrictEqual(head('### Personal data'), ['field', 'purpose', 'where stored', 'never in (logs, telemetry, errors)']);
  assert.deepStrictEqual(head('### Supply chain'), ['dependency or image', 'pinned version', 'source', 'audit']);
  assert.deepStrictEqual(head('### Critical operations'), ['operation', 'invariant', 'concurrency mechanism', 'idempotency key']);
  assert.deepStrictEqual(head('### Server-set fields'), ['field', 'set by', 'test']);
});

test('design-security: the n/a form, the cell values and the scope line are named', () => {
  const text = raw('design-security.md');
  assert.ok(text.includes('n/a: <table> (reason)'));
  for (const word of ['`allow`', '`deny`', '`own`', '`tenant`', '`METHOD /path`', '`scope: changed`']) assert.ok(text.includes(word), 'value: ' + word);
});
