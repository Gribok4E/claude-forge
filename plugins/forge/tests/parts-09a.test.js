'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'templates', 'parts');
const FILES = ['local-stack.md', 'observability.md', 'tools-downloads.md', 'gap-table.md', 'readme-run-locally.md'];

function raw(name) {
  return fs.readFileSync(path.join(DIR, name), 'utf8');
}

function linesOf(name) {
  return raw(name).split('\n');
}

function cells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim());
}

function tableAfter(lines, heading) {
  const start = lines.indexOf(heading);
  assert.ok(start >= 0, 'heading not found: ' + heading);
  let i = start + 1;
  while (i < lines.length && !lines[i].startsWith('|')) {
    assert.ok(!lines[i].startsWith('#'), 'no table under: ' + heading);
    i++;
  }
  assert.ok(i < lines.length, 'no table under: ' + heading);
  assert.match(lines[i + 1], /^\|(?:\s*-{3,}\s*\|)+$/, 'separator row under: ' + heading);
  const header = cells(lines[i]);
  const rows = [];
  for (i += 2; i < lines.length && lines[i].startsWith('|'); i++) rows.push(cells(lines[i]));
  for (const r of rows) assert.strictEqual(r.length, header.length, 'cell count in row: ' + r[0]);
  return { header, rows };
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
    assert.ok(text.split('\n').length - 1 <= 60, name + ': more than 60 lines');
  }
});

test('no part holds a home path, an e-mail address or the old folder name', () => {
  for (const name of FILES) {
    const text = raw(name);
    assert.ok(!/\/Users\/|\/home\/|[A-Za-z]:\\Users\\/.test(text), name + ': home path');
    assert.ok(!/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(text), name + ': e-mail address');
    assert.ok(!text.includes('templates/sections'), name + ': old folder name');
  }
});

test('local-stack: headings, runner line and the two tables', () => {
  const lines = linesOf('local-stack.md');
  assert.deepStrictEqual(headings(lines), ['## DS-nn Local stack', '### External services', '### Cannot run locally', '### Exceptions']);
  assert.ok(lines.includes('Runner: compose'));
  const stack = tableAfter(lines, '## DS-nn Local stack');
  assert.deepStrictEqual(stack.header, ['Component', 'Role', 'Local form', 'Image and tag', 'Health check', 'Emulated']);
  const roles = stack.rows.map((r) => r[1]);
  assert.deepStrictEqual(roles, ['app', 'dependency', 'fake', 'telemetry', 'monitor-ui']);
  const ext = tableAfter(lines, '### External services');
  assert.deepStrictEqual(ext.header, ['Service', 'Contract file', 'Fake', 'Error case covered']);
  assert.ok(lines.some((l) => l.includes('Exception: SLnn <file>:<line> <reason>')));
});

test('local-stack: no image row uses the tag latest', () => {
  assert.ok(!/:latest\b/.test(raw('local-stack.md')));
});

test('observability: at most 40 lines, mode line, headings in order', () => {
  const lines = linesOf('observability.md');
  assert.ok(lines.length - 1 <= 40, 'section has ' + (lines.length - 1) + ' lines');
  assert.deepStrictEqual(headings(lines), ['## DS-nn Observability', '### Health', '### Signals', '### Alerts', '### Not verified']);
  assert.ok(lines.includes('Mode: build | adopt'));
});

test('observability: health and signal tables have the lint columns', () => {
  const lines = linesOf('observability.md');
  assert.deepStrictEqual(tableAfter(lines, '### Health').header, ['Service', 'Live', 'Ready', 'Hard dependencies']);
  const signals = tableAfter(lines, '### Signals');
  assert.deepStrictEqual(signals.header, ['ID', 'Kind', 'Name', 'Attributes', 'For', 'Alert', 'e2e']);
  assert.ok(signals.rows.length >= 4);
  for (const r of signals.rows) {
    assert.strictEqual(r[0], 'S-nnn');
    assert.ok(['metric', 'log', 'span'].includes(r[1]), 'kind: ' + r[1]);
  }
  assert.deepStrictEqual([...new Set(signals.rows.map((r) => r[1]))].sort(), ['log', 'metric', 'span']);
  assert.strictEqual(new Set(signals.rows.map((r) => r[2])).size, signals.rows.length, 'names are unique');
  assert.ok(signals.rows.some((r) => r[4].startsWith('service:')), 'a service row');
  assert.ok(signals.rows.some((r) => r[4] === 'R-nnn'), 'a requirement row');
  for (const r of signals.rows.filter((x) => x[1] === 'metric')) assert.match(r[3], /^[a-z_.]+\{[a-z0-9_]+(\\\|[a-z0-9_]+)+\}$/, 'closed list: ' + r[3]);
  assert.ok(lines.some((l) => l.includes('ops/alerts/')));
});

test('tools-downloads: the eight columns and the nine standard rows', () => {
  const lines = linesOf('tools-downloads.md');
  assert.deepStrictEqual(headings(lines), ['## DS-nn Tools and downloads']);
  const t = tableAfter(lines, '## DS-nn Tools and downloads');
  assert.deepStrictEqual(t.header, ['Tool or image', 'Version (pinned)', 'Size', 'Needed for', 'Sends out', 'Licence or EULA', 'Install command', 'If declined']);
  assert.strictEqual(t.rows.length, 9);
  const first = t.rows.map((r) => r[0]).join('\n');
  for (const want of ['Docker engine with Compose', 'mcr.microsoft.com/mssql/server:2022-CU27-ubuntu-22.04', 'postgres:17-alpine',
    'otel/opentelemetry-collector:0.166.0', 'mcr.microsoft.com/aspire/dashboard:', 'Playwright with Chromium', 'wiremock/wiremock:', 'prom/prometheus:', 'npm audit']) {
    assert.ok(first.includes(want), 'row missing: ' + want);
  }
  for (const r of t.rows) for (const c of r) assert.notStrictEqual(c, '', 'empty cell in row: ' + r[0]);
});

test('tools-downloads: nothing is installed by a command with sudo, curl or a pipe, and no tag is latest', () => {
  const text = raw('tools-downloads.md');
  assert.ok(!/:latest\b/.test(text));
  const t = tableAfter(linesOf('tools-downloads.md'), '## DS-nn Tools and downloads');
  for (const r of t.rows) assert.ok(!/sudo|curl|wget|\\\|/.test(r[6]), 'install command: ' + r[6]);
  const mssql = t.rows.find((r) => r[0].includes('mssql'));
  assert.match(mssql.join(' '), /2\.34 GB/);
  assert.match(mssql.join(' '), /ACCEPT_EULA=Y/);
});

test('gap-table: level line, columns and the ten fixed rows in order', () => {
  const lines = linesOf('gap-table.md');
  assert.deepStrictEqual(headings(lines), ['### Gap table']);
  assert.ok(lines.includes('Launcher level today: <n>. Target: <m>.'));
  const t = tableAfter(lines, '### Gap table');
  assert.deepStrictEqual(t.header, ['Gap', 'Today', 'Cost (tasks)', 'Choice']);
  assert.deepStrictEqual(t.rows.map((r) => r[0]), ['one command start', 'dependencies in containers', 'seed and reset', 'fakes for external services',
    'e2e tests', 'liveness and readiness', 'OpenTelemetry wiring', 'trace id in logs and error responses', 'tap and dashboard', 'privacy markers in seed']);
  const text = raw('gap-table.md');
  for (const choice of ['now (M0)', 'touched parts only', 'not verified']) assert.ok(text.includes('`' + choice + '`'), 'choice: ' + choice);
});

test('readme-run-locally: two blocks, launcher commands in order, the forge-only line', () => {
  const lines = linesOf('readme-run-locally.md');
  assert.deepStrictEqual(headings(lines).filter((h) => h.startsWith('## ')), ['## Run locally', '## Runbook']);
  const text = raw('readme-run-locally.md');
  const order = ['./dev doctor', './dev up', '.dev/run.json', './dev e2e', './dev verify', './dev down'].map((s) => text.indexOf(s));
  assert.ok(order.every((n) => n >= 0), 'a launcher command is missing');
  assert.deepStrictEqual([...order].sort((a, b) => a - b), order);
  assert.ok(text.indexOf('./dev down') < text.indexOf('## Runbook'));
  assert.ok(text.includes('Checked by forge only: clean-clone start, stack rules, signals in the tap.'));
  assert.ok(text.includes('dev.cmd'));
  const runbook = text.slice(text.indexOf('## Runbook'));
  for (const word of ['Meaning:', 'First look:', 'Fix:']) assert.ok(runbook.includes(word), 'runbook entry: ' + word);
});
