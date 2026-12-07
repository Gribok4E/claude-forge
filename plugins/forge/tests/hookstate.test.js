'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const hookstate = require('../scripts/lib/hookstate');

const DAY = 24 * 60 * 60 * 1000;
let root;
let n = 0;
test.before(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'forge hookstate ')); });
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });
const dir = () => path.join(root, 'feature ' + (n += 1));

test('read: a missing or broken file gives the empty form', () => {
  const featureDir = dir();
  assert.deepStrictEqual(hookstate.read(featureDir), { v: 1, sessions: {}, reported: {} });
  fs.mkdirSync(featureDir, { recursive: true });
  for (const text of ['{ "v": 1, "sess', '[]', '"x"', '{"sessions":[],"reported":7}']) {
    fs.writeFileSync(path.join(featureDir, 'hookstate.json'), text);
    assert.deepStrictEqual(hookstate.read(featureDir), { v: 1, sessions: {}, reported: {} }, text);
  }
});

test('update: changes the data under the lock and returns the value of fn', () => {
  const featureDir = dir();
  const got = hookstate.update(featureDir, (data) => {
    assert.ok(fs.existsSync(path.join(featureDir, 'hookstate.lock')));
    data.reported['src/Routes.cs'] = 'sha256:aa';
    hookstate.sessionOf(data, 's1', 1000).noteReminded = true;
    return 'done';
  }, 1000);
  assert.strictEqual(got, 'done');
  assert.ok(!fs.existsSync(path.join(featureDir, 'hookstate.lock')));
  const data = hookstate.read(featureDir);
  assert.deepStrictEqual(data.reported, { 'src/Routes.cs': 'sha256:aa' });
  assert.deepStrictEqual(data.sessions.s1, { firstSeen: 1000, lastStop: null, noteReminded: true, denies: {}, lastSeen: 1000 });
  assert.deepStrictEqual(fs.readdirSync(featureDir), ['hookstate.json']);
});

test('update: a held lock gives ELOCKED and the file stays as it was', () => {
  const featureDir = dir();
  hookstate.countDeny(featureDir, 's1', 'p1');
  const lock = path.join(featureDir, 'hookstate.lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, time: Date.now(), token: 't' }));
  assert.throws(() => hookstate.countDeny(featureDir, 's1', 'p1'), { code: 'ELOCKED' });
  fs.rmSync(lock, { recursive: true });
  assert.strictEqual(hookstate.read(featureDir).sessions.s1.denies.p1, 1);
});

test('countDeny: counts per session and per prompt', () => {
  const featureDir = dir();
  assert.strictEqual(hookstate.countDeny(featureDir, 's1', 'p1'), 1);
  assert.strictEqual(hookstate.countDeny(featureDir, 's1', 'p1'), 2);
  assert.strictEqual(hookstate.countDeny(featureDir, 's1', 'p1'), 3);
  assert.strictEqual(hookstate.countDeny(featureDir, 's1', 'p2'), 1);
  assert.strictEqual(hookstate.countDeny(featureDir, 's2', 'p1'), 1);
  assert.strictEqual(hookstate.countDeny(featureDir, undefined, undefined), 1);
  assert.deepStrictEqual(hookstate.read(featureDir).sessions.s1.denies, { p1: 3, p2: 1 });
});

test('countDeny: only the last 20 prompts of a session are kept', () => {
  const featureDir = dir();
  for (let i = 1; i <= 25; i += 1) hookstate.countDeny(featureDir, 's1', 'p' + i);
  hookstate.countDeny(featureDir, 's1', 'p10');
  const keys = Object.keys(hookstate.read(featureDir).sessions.s1.denies);
  assert.strictEqual(keys.length, 20);
  assert.ok(!keys.includes('p5') && keys.includes('p10') && keys.includes('p25'));
});

test('sessions older than 14 days are dropped on write', () => {
  const featureDir = dir();
  const now = 100 * DAY;
  hookstate.countDeny(featureDir, 'old', 'p', now - 15 * DAY);
  hookstate.countDeny(featureDir, 'recent', 'p', now - 13 * DAY);
  hookstate.update(featureDir, (data) => {
    data.sessions.stopped = { firstSeen: now - 30 * DAY, lastStop: { time: now - DAY, head: 'ab12', statusHash: 'sha256:x' }, noteReminded: false, denies: {} };
    data.sessions.junk = 'not an object';
  }, now - 13 * DAY);
  hookstate.countDeny(featureDir, 'new', 'p', now);
  assert.deepStrictEqual(Object.keys(hookstate.read(featureDir).sessions).sort(), ['new', 'recent', 'stopped']);
});
