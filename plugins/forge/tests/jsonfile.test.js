'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readJson, writeJsonAtomic, appendLine } = require('../scripts/lib/jsonfile');

let dir;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge json ')); });
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

test('readJson: a missing file is null', () => {
  assert.strictEqual(readJson(path.join(dir, 'none.json')), null);
  assert.strictEqual(readJson(path.join(dir, 'no-folder', 'none.json')), null);
});

test('readJson: BOM and CRLF are removed', () => {
  const file = path.join(dir, 'bom.json');
  fs.writeFileSync(file, '\uFEFF{\r\n "a": 1,\r\n "b": "x"\r\n}\r\n');
  assert.deepStrictEqual(readJson(file), { a: 1, b: 'x' });
});

test('readJson: a broken file throws EDAMAGED and never gives an empty object', () => {
  const file = path.join(dir, 'broken.json');
  fs.writeFileSync(file, '{ "a": 1, "b": ');
  assert.throws(() => readJson(file), (err) => err.code === 'EDAMAGED' && /broken\.json/.test(err.message));
  fs.writeFileSync(file, '');
  assert.throws(() => readJson(file), { code: 'EDAMAGED' });
});

test('readJson: retries once, so a file that is fixed during the wait is read', async () => {
  const file = path.join(dir, 'slow.json');
  fs.writeFileSync(file, '{ "half": ');
  const { spawn } = require('node:child_process');
  const code = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(file)}, '{"done":true}'), 5)`;
  const child = spawn(process.execPath, ['-e', code], { stdio: 'ignore' });
  const closed = new Promise((resolve) => child.on('close', resolve));
  let value = null;
  for (let i = 0; i < 100 && value === null; i += 1) {
    try { value = readJson(file); } catch (err) { value = null; }
  }
  await closed;
  assert.deepStrictEqual(readJson(file), { done: true });
});

test('writeJsonAtomic: makes the folder, writes LF text, leaves no temp file', () => {
  const file = path.join(dir, 'deep folder', 'x', 'value.json');
  writeJsonAtomic(file, { a: [1, 2], b: 'text' });
  writeJsonAtomic(file, { a: [3], b: 'next' });
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.endsWith('}\n'));
  assert.ok(!text.includes('\r'));
  assert.deepStrictEqual(JSON.parse(text), { a: [3], b: 'next' });
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)), ['value.json']);
});

test('writeJsonAtomic: file mode is 600 where modes exist', { skip: process.platform === 'win32' }, () => {
  const file = path.join(dir, 'mode', 'value.json');
  writeJsonAtomic(file, {});
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  assert.strictEqual(fs.statSync(path.dirname(file)).mode & 0o077, 0);
});

test('appendLine: one line per call, with exactly one line end', () => {
  const file = path.join(dir, 'lines', 'log.jsonl');
  appendLine(file, '{"n":1}');
  appendLine(file, '{"n":2}\n', { fsync: true });
  appendLine(file, '{"n":3}\r\n');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{"n":1}\n{"n":2}\n{"n":3}\n');
});
