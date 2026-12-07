'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const alive = require('../scripts/lib/alive');

let dir;
let n = 0;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge alive ')); });
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const root = () => path.join(dir, 'repo ' + (n += 1), '.git', 'forge');
const INFO = { event: 'PreToolUse', session: '0b7c', permission_mode: 'acceptEdits', node: 'v22.11.0', nodePath: '/opt/node/bin/node', forge: '1.0.0' };

function setBack(file, ms) {
  const when = new Date(Date.now() - ms);
  fs.utimesSync(file, when, when);
}

test('fresh: touch makes the folder and writes one JSON line', () => {
  const controlRoot = root();
  assert.strictEqual(alive.touch(controlRoot, INFO), true);
  const text = fs.readFileSync(path.join(controlRoot, 'alive'), 'utf8');
  assert.strictEqual(text.split('\n').length, 2);
  const got = alive.read(controlRoot);
  assert.strictEqual(got.fresh, true);
  assert.ok(got.ageMs >= -1000 && got.ageMs < 5000);
  assert.deepStrictEqual(Object.assign({}, got.info, { t: null }), Object.assign({ t: null }, INFO));
  assert.match(got.info.t, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.strictEqual(alive.isFresh(controlRoot), true);
});

test('touch without info records the Node of this process', () => {
  const controlRoot = root();
  alive.touch(controlRoot);
  const info = alive.read(controlRoot).info;
  assert.strictEqual(info.node, process.version);
  assert.strictEqual(info.nodePath, process.execPath);
});

test('61 s old is not fresh, 59 s old is', () => {
  const controlRoot = root();
  alive.touch(controlRoot, INFO);
  setBack(path.join(controlRoot, 'alive'), 61000);
  const old = alive.read(controlRoot);
  assert.strictEqual(old.fresh, false);
  assert.ok(old.ageMs >= 61000);
  assert.strictEqual(old.info.permission_mode, 'acceptEdits');
  assert.strictEqual(alive.isFresh(controlRoot), false);
  setBack(path.join(controlRoot, 'alive'), 55000);
  assert.strictEqual(alive.read(controlRoot).fresh, true);
  assert.strictEqual(alive.isFresh(controlRoot), true);
  alive.touch(controlRoot, INFO);
  assert.ok(alive.read(controlRoot).ageMs < 5000);
});

test('missing: not fresh, no age, no info', () => {
  const controlRoot = root();
  assert.deepStrictEqual(alive.read(controlRoot), { fresh: false, ageMs: null, info: null });
  assert.strictEqual(alive.isFresh(controlRoot), false);
  assert.deepStrictEqual(alive.read(null), { fresh: false, ageMs: null, info: null });
});

test('half-written content: the mtime still counts, info is null', () => {
  const controlRoot = root();
  fs.mkdirSync(controlRoot, { recursive: true });
  fs.writeFileSync(path.join(controlRoot, 'alive'), '{"t":"2026-12-07T10:02:11.120Z","event":"PreTo');
  assert.deepStrictEqual([alive.read(controlRoot).fresh, alive.read(controlRoot).info], [true, null]);
  fs.writeFileSync(path.join(controlRoot, 'alive'), '');
  assert.deepStrictEqual([alive.read(controlRoot).fresh, alive.read(controlRoot).info], [true, null]);
  setBack(path.join(controlRoot, 'alive'), 120000);
  assert.strictEqual(alive.read(controlRoot).fresh, false);
});

test('touch never throws and prints nothing, also when the folder cannot be made', () => {
  const blocker = path.join(dir, 'a-file');
  fs.writeFileSync(blocker, 'x');
  assert.strictEqual(alive.touch(path.join(blocker, 'forge'), INFO), false);
  assert.strictEqual(alive.touch(undefined, INFO), false);
  assert.strictEqual(alive.touch(null, null, null), false);
});

test('the form by repo: inside a repo the control folder, outside it the personal cache', () => {
  const repo = { commonDir: path.join(dir, 'repo x', '.git') };
  const personal = path.join(dir, 'personal');
  assert.strictEqual(alive.alivePath(repo, dir, personal), path.join(repo.commonDir, 'forge', 'alive'));
  assert.strictEqual(alive.touch(repo, dir, personal, INFO), true);
  assert.strictEqual(alive.isAlive(repo, dir, personal).alive, true);
  assert.strictEqual(alive.read(path.join(repo.commonDir, 'forge')).info.event, 'PreToolUse');
  const outside = alive.alivePath(null, dir, personal);
  assert.match(path.basename(outside), /^alive-[0-9a-f]{12}$/);
  assert.strictEqual(path.dirname(outside), path.join(personal, 'cache'));
  assert.deepStrictEqual(alive.isAlive(null, dir, personal), { alive: false, fresh: false, ageMs: null, info: null });
  assert.strictEqual(alive.touch(null, dir, personal), true);
  assert.strictEqual(alive.isAlive(null, dir, personal).alive, true);
  setBack(outside, 61000);
  assert.strictEqual(alive.isAlive(null, dir, personal).alive, false);
  assert.strictEqual(alive.isAlive(null, dir, personal, 120000).alive, true);
  assert.notStrictEqual(alive.alivePath(null, os.tmpdir(), personal), outside);
});
