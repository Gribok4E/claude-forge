'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const runner = require('./run.js');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge run test ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

const PASS = "const test = require('node:test');\ntest('one', () => {});\ntest('later', { skip: 'no tool here' }, () => {});\n";
const PASS_TWO = "const test = require('node:test');\ntest('two', () => {});\n";
const FAIL = "const test = require('node:test');\nconst assert = require('node:assert');\ntest('bad', () => assert.strictEqual(1, 2));\n";

function suite(name, files) {
  const dir = path.join(root, name, 'tests');
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, file), text);
  return dir;
}

function sink() {
  const chunks = [];
  return { write: (text) => chunks.push(String(text)), text: () => chunks.join('') };
}

test('listTests: only *.test.js of the folder, sorted, filtered by a part of the name', () => {
  const dir = suite('list', { 'b.test.js': PASS_TWO, 'a.test.js': PASS, 'helper.js': '', 'notes.test.md': '' });
  fs.mkdirSync(path.join(dir, 'fixtures'));
  fs.writeFileSync(path.join(dir, 'fixtures', 'deep.test.js'), FAIL);
  assert.deepStrictEqual(runner.listTests(dir), ['a.test.js', 'b.test.js']);
  assert.deepStrictEqual(runner.listTests(dir, ['b.']), ['b.test.js']);
  assert.deepStrictEqual(runner.listTests(dir, ['zz']), []);
  assert.deepStrictEqual(runner.listTests(path.join(dir, 'missing')), []);
});

test('counts: reads the spec form and the TAP form', () => {
  const spec = 'ℹ tests 943\nℹ suites 0\nℹ pass 941\nℹ fail 0\nℹ cancelled 0\nℹ skipped 2\n';
  assert.deepStrictEqual(runner.counts(spec), { tests: 943, pass: 941, fail: 0, skipped: 2 });
  const tap = '# tests 7\r\n# pass 5\r\n# fail 1\r\n# cancelled 0\r\n# skipped 1\r\n';
  assert.deepStrictEqual(runner.counts(tap), { tests: 7, pass: 5, fail: 1, skipped: 1 });
  assert.strictEqual(runner.counts('nothing here'), null);
});

test('run: a green suite gives exit 0 and one result line with the count of skipped tests', async () => {
  const dir = suite('green', { 'a.test.js': PASS, 'b.test.js': PASS_TWO });
  const out = sink();
  const result = await runner.run({ dir, out });
  assert.strictEqual(result.code, 0);
  assert.deepStrictEqual(result.counts, { tests: 3, pass: 2, fail: 0, skipped: 1 });
  assert.deepStrictEqual(result.files, ['a.test.js', 'b.test.js']);
  const lines = out.text().split(/\r?\n/).filter(Boolean);
  assert.strictEqual(lines[lines.length - 1], 'tests: 2 pass, 0 fail, 1 skipped (2 files)');
});

test('run: one failing test gives exit 1', async () => {
  const dir = suite('red', { 'a.test.js': PASS_TWO, 'bad.test.js': FAIL });
  const out = sink();
  const result = await runner.run({ dir, out });
  assert.strictEqual(result.code, 1);
  assert.strictEqual(result.counts.fail, 1);
  assert.match(out.text(), /tests: 1 pass, 1 fail, 0 skipped \(2 files\)\n$/);
});

test('run: a filter starts only the matching files', async () => {
  const dir = suite('filter', { 'a.test.js': PASS_TWO, 'bad.test.js': FAIL });
  const result = await runner.run({ dir, out: sink(), filters: ['a.test'] });
  assert.strictEqual(result.code, 0);
  assert.deepStrictEqual(result.files, ['a.test.js']);
});

test('run: no test file is exit 2 with a message, and nothing is started', async () => {
  const dir = suite('empty', { 'helper.js': '' });
  const out = sink();
  const result = await runner.run({ dir, out });
  assert.strictEqual(result.code, 2);
  assert.strictEqual(result.counts, null);
  assert.match(out.text(), /^tests: no test file found in /);
});

test('run: a file that ends before any test ran is not a pass', async () => {
  const dir = suite('crash', { 'boom.test.js': 'process.exit(3);\n' });
  const result = await runner.run({ dir, out: sink() });
  assert.strictEqual(result.code, 1);
});

test('main: returns the exit code and takes filters from the arguments', async () => {
  const dir = suite('main', { 'a.test.js': PASS_TWO, 'bad.test.js': FAIL });
  assert.strictEqual(await runner.main(['a.test'], { dir, out: sink() }), 0);
  assert.strictEqual(await runner.main([], { dir, out: sink() }), 1);
  const out = sink();
  assert.strictEqual(await runner.main(['--help'], { dir, out }), 0);
  assert.match(out.text(), /^usage: node tests\/run\.js \[part of a file name\]\.\.\.\n$/);
});
