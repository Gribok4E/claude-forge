'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const drafts = require('../scripts/lib/drafts');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge drafts test ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

let n = 0;
function personal() {
  n += 1;
  return path.join(root, 'personal ' + n);
}

const T0 = new Date('2026-12-06T10:00:00Z');
function later(hours) {
  return { now: new Date(T0.getTime() + hours * 3600 * 1000) };
}

test('save writes cache/drafts/<session>.json with the fixed fields', () => {
  const dir = personal();
  const file = drafts.save(dir, 'sess-1', { skill: 'start', text: 'add the export', cwd: '/work/shop' }, { now: T0 });
  assert.strictEqual(file, path.join(dir, 'cache', 'drafts', 'sess-1.json'));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')),
    { schema: 1, skill: 'start', text: 'add the export', time: '2026-12-06T10:00:00.000Z', cwd: '/work/shop' });
});

test('take gives the text once and deletes the file', () => {
  const dir = personal();
  const file = drafts.save(dir, 'sess-1', { skill: 'start', text: 'idea', cwd: root }, { now: T0 });
  assert.deepStrictEqual(drafts.take(dir, 'sess-1', 'start', later(1)), { text: 'idea', time: '2026-12-06T10:00:00.000Z', cwd: root });
  assert.strictEqual(fs.existsSync(file), false);
  assert.strictEqual(drafts.take(dir, 'sess-1', 'start', later(1)), null);
});

test('take keeps quotes, backticks, $( and line breaks as they were typed', () => {
  const dir = personal();
  const text = 'it\'s a "test" & $(echo X) `id`\nsecond line; rm -rf\nä中';
  drafts.save(dir, 'sess-1', { skill: 'fix', text, cwd: root });
  assert.strictEqual(drafts.take(dir, 'sess-1', 'fix').text, text);
});

test('take for another command gives null and keeps the draft', () => {
  const dir = personal();
  const file = drafts.save(dir, 'sess-1', { skill: 'change', text: 'tax column', cwd: root }, { now: T0 });
  assert.strictEqual(drafts.take(dir, 'sess-1', 'start', later(1)), null);
  assert.strictEqual(fs.existsSync(file), true);
  assert.strictEqual(drafts.take(dir, 'sess-1', 'change', later(1)).text, 'tax column');
});

test('take of a draft older than 24 hours gives null and deletes it', () => {
  const dir = personal();
  const file = drafts.save(dir, 'sess-1', { skill: 'start', text: 'old idea', cwd: root }, { now: T0 });
  assert.strictEqual(drafts.take(dir, 'sess-1', 'start', later(24)), null);
  assert.strictEqual(fs.existsSync(file), false);
});

test('a draft just under 24 hours is still given out', () => {
  const dir = personal();
  drafts.save(dir, 'sess-1', { skill: 'start', text: 'idea', cwd: root }, { now: T0 });
  assert.strictEqual(drafts.take(dir, 'sess-1', 'start', later(23.9)).text, 'idea');
});

test('two sessions do not clash and a new draft replaces the old one of its session', () => {
  const dir = personal();
  drafts.save(dir, 'sess-a', { skill: 'start', text: 'a1', cwd: root });
  drafts.save(dir, 'sess-b', { skill: 'start', text: 'b1', cwd: root });
  drafts.save(dir, 'sess-a', { skill: 'start', text: 'a2', cwd: root });
  assert.strictEqual(drafts.take(dir, 'sess-b', 'start').text, 'b1');
  assert.strictEqual(drafts.take(dir, 'sess-a', 'start').text, 'a2');
});

test('take: missing folder, missing session and a broken file give null; the broken file is removed', () => {
  const dir = personal();
  assert.strictEqual(drafts.take(dir, 'sess-1', 'start'), null);
  assert.strictEqual(drafts.take(dir, null, 'start'), null);
  assert.strictEqual(drafts.take(dir, '../x', 'start'), null);
  const file = path.join(dir, 'cache', 'drafts', 'sess-1.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{ "schema": 1, "skill": ');
  assert.strictEqual(drafts.take(dir, 'sess-1', 'start'), null);
  assert.strictEqual(fs.existsSync(file), false);
});

test('save refuses a bad session id, a missing command, an empty and a too long text', () => {
  const dir = personal();
  const good = { skill: 'start', text: 'x', cwd: root };
  for (const id of [null, '', '..', '.', 'a/b', 'a\\b', 'x'.repeat(129)]) {
    assert.throws(() => drafts.save(dir, id, good), { code: 'ESESSION' }, String(id));
  }
  assert.throws(() => drafts.save(dir, 's', { text: 'x' }), { code: 'ESKILL' });
  assert.throws(() => drafts.save(dir, 's', { skill: 'start', text: '' }), { code: 'ETEXT' });
  assert.throws(() => drafts.save(dir, 's', { skill: 'start', text: 'x'.repeat(8001) }), { code: 'ETEXT' });
  assert.strictEqual(fs.existsSync(path.join(dir, 'cache', 'drafts')), false, 'nothing was written');
  drafts.save(dir, 's', { skill: 'start', text: 'x'.repeat(8000) });
});

test('sweep removes only drafts older than 7 days and counts them', () => {
  const dir = personal();
  drafts.save(dir, 'old-1', { skill: 'start', text: 'a', cwd: root }, { now: T0 });
  drafts.save(dir, 'old-2', { skill: 'fix', text: 'b', cwd: root }, { now: T0 });
  drafts.save(dir, 'new-1', { skill: 'start', text: 'c', cwd: root }, later(24 * 6));
  fs.writeFileSync(path.join(dir, 'cache', 'drafts', 'note.txt'), 'not a draft');
  assert.strictEqual(drafts.sweep(dir, 7, later(24 * 7 + 1)), 2);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'cache', 'drafts')).sort(), ['new-1.json', 'note.txt']);
  assert.strictEqual(drafts.sweep(dir, undefined, later(24 * 7 + 1)), 0);
});

test('sweep: a broken old file is removed by its file time; a missing folder gives 0', () => {
  const dir = personal();
  assert.strictEqual(drafts.sweep(dir), 0);
  const file = path.join(dir, 'cache', 'drafts', 'broken.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'no json');
  assert.strictEqual(drafts.sweep(dir, 7), 0, 'a fresh broken file stays');
  const old = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  fs.utimesSync(file, old, old);
  assert.strictEqual(drafts.sweep(dir, 7), 1);
});
