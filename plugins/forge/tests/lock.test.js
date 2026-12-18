'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { withLockSync, withLock } = require('../scripts/lib/lock');

const LIB = path.join(__dirname, '..', 'scripts', 'lib', 'lock.js');
let dir;
let n = 0;
const nextLock = () => path.join(dir, 'lock ' + (n += 1));
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge lock-')); });
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

/** A pid that no process has: above the pid limit of Linux and macOS, and not a multiple of 4 as every Windows pid is. */
function deadPid() {
  return 2147483645;
}

function fakeLock(lockDir, pid, ageMs) {
  fs.mkdirSync(lockDir);
  const time = Date.now() - ageMs;
  fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid, time }));
  fs.utimesSync(lockDir, new Date(time), new Date(time));
}

test('sync: holds the lock while fn runs, returns its value and releases', () => {
  const lock = nextLock();
  const result = withLockSync(lock, () => {
    const owner = JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8'));
    assert.strictEqual(owner.pid, process.pid);
    assert.ok(Math.abs(Date.now() - owner.time) < 5000);
    return 42;
  });
  assert.strictEqual(result, 42);
  assert.strictEqual(fs.existsSync(lock), false);
  assert.strictEqual(withLockSync(lock, () => 'again'), 'again');
});

test('sync: releases after a throw and passes the error on', () => {
  const lock = nextLock();
  const boom = new Error('boom');
  assert.throws(() => withLockSync(lock, () => { throw boom; }), (err) => err === boom);
  assert.strictEqual(fs.existsSync(lock), false);
});

test('sync: creates missing parent folders', () => {
  const lock = path.join(dir, 'a', 'b c', 'lock');
  assert.strictEqual(withLockSync(lock, () => fs.existsSync(lock)), true);
  assert.strictEqual(fs.existsSync(lock), false);
});

test('sync: a live lock times out with ELOCKED and stays in place', () => {
  const lock = nextLock();
  withLockSync(lock, () => {
    const start = Date.now();
    assert.throws(() => withLockSync(lock, () => assert.fail('must not run'), { timeoutMs: 150, retryMs: 10 }), (err) => {
      assert.strictEqual(err.code, 'ELOCKED');
      assert.ok(err instanceof Error);
      assert.ok(err.message.includes(lock));
      return true;
    });
    const waited = Date.now() - start;
    assert.ok(waited >= 140 && waited < 3000, 'waited ' + waited + ' ms');
    assert.ok(fs.existsSync(path.join(lock, 'owner.json')));
  });
});

test('sync: an old lock of a live process that started before it is not broken', () => {
  const wait = 3500 - process.uptime() * 1000;
  if (wait > 0) sleep(wait);
  const lock = nextLock();
  fakeLock(lock, process.pid, 1500);
  assert.throws(() => withLockSync(lock, () => 1, { timeoutMs: 80, staleMs: 1000 }), { code: 'ELOCKED' });
  assert.ok(fs.existsSync(lock));
});

test('sync: a lock older than maxHoldMs is broken even when its pid is alive', { skip: process.platform === 'win32' }, () => {
  const young = nextLock();
  fakeLock(young, 1, 2000);
  assert.throws(() => withLockSync(young, () => 1, { timeoutMs: 80, staleMs: 1000 }), { code: 'ELOCKED' });
  const lock = nextLock();
  fakeLock(lock, 1, 5000);
  assert.strictEqual(withLockSync(lock, () => 'taken', { timeoutMs: 2000, staleMs: 100, maxHoldMs: 1000 }), 'taken');
  const old = nextLock();
  fakeLock(old, 1, 2 * 3600 * 1000);
  assert.strictEqual(withLockSync(old, () => 'taken', { timeoutMs: 2000 }), 'taken');
});

test('sync: a lock whose pid was reused by a younger process is broken', { skip: process.platform === 'win32' }, async () => {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' });
  try {
    const lock = nextLock();
    fakeLock(lock, child.pid, 60000);
    assert.strictEqual(withLockSync(lock, () => 'taken', { timeoutMs: 2000, staleMs: 1000 }), 'taken');
  } finally {
    child.kill();
  }
});

test('sync: a fresh lock of a dead process is not broken before staleMs', () => {
  const lock = nextLock();
  fakeLock(lock, deadPid(), 0);
  assert.throws(() => withLockSync(lock, () => 1, { timeoutMs: 80, staleMs: 60000 }), { code: 'ELOCKED' });
});

test('sync: a stale lock of a dead process is broken and taken', () => {
  const lock = nextLock();
  fakeLock(lock, deadPid(), 60000);
  const start = Date.now();
  assert.strictEqual(withLockSync(lock, () => 'taken', { staleMs: 1000, timeoutMs: 2000 }), 'taken');
  assert.ok(Date.now() - start < 1500);
  assert.strictEqual(fs.existsSync(lock), false);
});

test('sync: a stale lock folder without an owner file is broken', () => {
  const lock = nextLock();
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - 60000);
  fs.utimesSync(lock, old, old);
  assert.strictEqual(withLockSync(lock, () => 'taken', { staleMs: 1000, timeoutMs: 2000 }), 'taken');
});

test('sync: a second taker waits for a child process and then gets the lock', async () => {
  const lock = nextLock();
  const ready = path.join(dir, 'ready');
  const done = path.join(dir, 'done');
  const script = `
    const fs = require('node:fs');
    const { withLockSync } = require(process.argv[1]);
    withLockSync(process.argv[2], () => {
      fs.writeFileSync(process.argv[3], '');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
      fs.writeFileSync(process.argv[4], '');
    });`;
  const child = spawn(process.execPath, ['-e', script, LIB, lock, ready, done], { stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  try {
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(ready)) {
      assert.ok(Date.now() < deadline, 'the child did not take the lock');
      sleep(10);
    }
    assert.strictEqual(fs.existsSync(done), false);
    assert.throws(() => withLockSync(lock, () => 1, { timeoutMs: 0 }), { code: 'ELOCKED' });
    const sawDone = withLockSync(lock, () => fs.existsSync(done), { timeoutMs: 10000 });
    assert.strictEqual(sawDone, true, 'the lock was taken while the child still held it');
  } finally {
    assert.strictEqual(await exited, 0);
  }
});

test('async: awaits fn, returns its value and releases', async () => {
  const lock = nextLock();
  let inside = false;
  const result = await withLock(lock, async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    inside = fs.existsSync(path.join(lock, 'owner.json'));
    return 'ok';
  });
  assert.strictEqual(result, 'ok');
  assert.strictEqual(inside, true);
  assert.strictEqual(fs.existsSync(lock), false);
});

test('async: releases after a rejection and after a sync throw', async () => {
  const lock = nextLock();
  await assert.rejects(withLock(lock, async () => { throw new Error('boom'); }), /boom/);
  assert.strictEqual(fs.existsSync(lock), false);
  await assert.rejects(withLock(lock, () => { throw new Error('bang'); }), /bang/);
  assert.strictEqual(fs.existsSync(lock), false);
});

test('async: takers run one after another', async () => {
  const lock = nextLock();
  const events = [];
  const job = (name) => withLock(lock, async () => {
    events.push(name + ' in');
    await new Promise((resolve) => setTimeout(resolve, 40));
    events.push(name + ' out');
  }, { retryMs: 5 });
  await Promise.all([job('a'), job('b'), job('c')]);
  assert.strictEqual(events.length, 6);
  for (let i = 0; i < 6; i += 2) {
    assert.strictEqual(events[i].split(' ')[0], events[i + 1].split(' ')[0]);
    assert.ok(events[i].endsWith('in') && events[i + 1].endsWith('out'));
  }
});

test('async: a live lock times out with ELOCKED, a stale dead one is broken', async () => {
  const lock = nextLock();
  await withLock(lock, async () => {
    await assert.rejects(withLock(lock, async () => assert.fail('must not run'), { timeoutMs: 100, retryMs: 10 }), { code: 'ELOCKED' });
  });
  const stale = nextLock();
  fakeLock(stale, deadPid(), 60000);
  assert.strictEqual(await withLock(stale, async () => 'taken', { staleMs: 1000 }), 'taken');
});
