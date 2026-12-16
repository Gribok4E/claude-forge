'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const failfacts = require('../scripts/lib/failfacts');

const KEY = ['-----BEGIN', 'PRIVATE KEY-----'].join(' ');
const END = ['-----END', 'PRIVATE KEY-----'].join(' ');
const TOKEN = 'AKIA' + 'Q7ZK4M2XW9RT3VBN';

function failed(name, message) {
  return { name, className: 'shop', outcome: 'failed', message };
}

test('failedTests: names with the first lines of the message, other tests and repeated lines are left out', () => {
  const rows = [failed('b', 'one\none\n\n\u001b[31mtwo\u001b[0m\nthree'), failed('a', ''), { name: 'c', className: 'shop', outcome: 'passed', message: 'x' }];
  assert.deepStrictEqual(failfacts.failedTests(rows, { lines: 2 }), ['  shop :: a', '  shop :: b', '      one', '      two']);
});

test('failedTests: the output is bounded', () => {
  const rows = Array.from({ length: 30 }, (_, i) => failed(`case ${String(i).padStart(2, '0')}`, Array.from({ length: 50 }, (unused, k) => `${k} ${'x'.repeat(900)}`).join('\n')));
  const lines = failfacts.failedTests(rows);
  assert.strictEqual(lines.length, 5 * 6 + 1);
  assert.strictEqual(lines[lines.length - 1], '  ... and 25 more');
  assert.ok(lines.every((line) => line.length <= 210));
});

test('a secret and the body of a private key are never shown, also behind the cut', () => {
  const body = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASC';
  const text = ['before', `key ${TOKEN}`, KEY, body, END, 'after', `${'y'.repeat(150)} ${TOKEN}`].join('\n');
  assert.deepStrictEqual(failfacts.safeLines(text), ['before', '<SECRET>', '<SECRET>', 'after', '<SECRET>']);
  assert.ok(!failfacts.failedTests([failed(`login with ${TOKEN}`, text)]).join('\n').includes(TOKEN));
});

test('tail: the last lines of a file; a missing file gives no line', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-facts-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'r.log');
  fs.writeFileSync(file, Array.from({ length: 20000 }, (_, i) => `line ${i}`).join('\r\n') + `\n${TOKEN}\n\n`);
  assert.deepStrictEqual(failfacts.tail(file, { lines: 3 }), ['  line 19998', '  line 19999', '  <SECRET>']);
  assert.deepStrictEqual(failfacts.tail(path.join(dir, 'none.log')), []);
});
