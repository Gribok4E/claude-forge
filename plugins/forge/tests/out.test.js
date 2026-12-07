'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOutput } = require('../scripts/lib/out');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'forge out test '));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function fakeStream() {
  const chunks = [];
  return { write: (text) => chunks.push(text), lines: () => chunks.join('').split('\n').slice(0, -1), text: () => chunks.join('') };
}

function numbered(count) {
  return Array.from({ length: count }, (_, i) => `line ${i + 1}`);
}

test('under the limit: every line is printed', () => {
  const stream = fakeStream();
  const out = createOutput({ maxLines: 5, stream });
  out.line('a');
  out.lines(['b', 'c']);
  assert.deepStrictEqual(out.finish(), { printed: 3, total: 3 });
  assert.strictEqual(stream.text(), 'a\nb\nc\n');
});

test('exactly at the limit: every line is printed, no summary line', () => {
  const stream = fakeStream();
  const out = createOutput({ maxLines: 5, stream });
  out.lines(numbered(5));
  assert.deepStrictEqual(out.finish(), { printed: 5, total: 5 });
  assert.deepStrictEqual(stream.lines(), numbered(5));
});

test('over the limit without a log file', () => {
  const stream = fakeStream();
  const out = createOutput({ maxLines: 5, stream });
  out.lines(numbered(12));
  assert.deepStrictEqual(out.finish(), { printed: 5, total: 12 });
  assert.deepStrictEqual(stream.lines(), [...numbered(4), '... 8 more lines']);
});

test('over the limit with a log file: the log holds every line', () => {
  const stream = fakeStream();
  const logFile = path.join(tmp, 'new folder', 'deep', 'run.log');
  const out = createOutput({ maxLines: 5, stream, logFile });
  out.lines(numbered(6));
  assert.deepStrictEqual(out.finish(), { printed: 5, total: 6 });
  assert.deepStrictEqual(stream.lines(), [...numbered(4), `... 2 more lines: ${logFile}`]);
  assert.strictEqual(fs.readFileSync(logFile, 'utf8'), numbered(6).join('\n') + '\n');
});

test('under the limit with a log file: the log holds the same lines', () => {
  const stream = fakeStream();
  const logFile = path.join(tmp, 'small.log');
  const out = createOutput({ maxLines: 5, stream, logFile });
  out.line('only');
  out.finish();
  assert.strictEqual(fs.readFileSync(logFile, 'utf8'), 'only\n');
  assert.strictEqual(stream.text(), 'only\n');
});

test('multi-line text counts as several lines, CRLF too', () => {
  const stream = fakeStream();
  const out = createOutput({ maxLines: 4, stream });
  out.line('a\nb\r\nc');
  out.line('d\ne\n');
  assert.deepStrictEqual(out.finish(), { printed: 4, total: 5 });
  assert.deepStrictEqual(stream.lines(), ['a', 'b', 'c', '... 2 more lines']);
});

test('an empty string is one empty line and a trailing newline adds none', () => {
  const stream = fakeStream();
  const out = createOutput({ stream });
  out.line('');
  out.line('x\n');
  assert.deepStrictEqual(out.finish(), { printed: 2, total: 2 });
  assert.strictEqual(stream.text(), '\nx\n');
});

test('default limit is 40 lines', () => {
  const stream = fakeStream();
  const out = createOutput({ stream });
  out.lines(numbered(100));
  assert.deepStrictEqual(out.finish(), { printed: 40, total: 100 });
  assert.strictEqual(stream.lines().length, 40);
  assert.strictEqual(stream.lines()[39], '... 61 more lines');
});

test('finish is safe to call twice', () => {
  const stream = fakeStream();
  const out = createOutput({ maxLines: 3, stream });
  out.lines(numbered(9));
  const first = out.finish();
  assert.deepStrictEqual(out.finish(), first);
  assert.strictEqual(stream.lines().length, 3);
});
