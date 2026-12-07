'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const OWNER = 'owner.json';
const DEFAULTS = { timeoutMs: 5000, staleMs: 30000, retryMs: 25 };

function settings(options) {
  const merged = Object.assign({}, DEFAULTS);
  for (const key of Object.keys(DEFAULTS)) {
    const value = options && options[key];
    if (typeof value === 'number' && value >= 0) merged[key] = value;
  }
  return merged;
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function readOwner(lockDir) {
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lockDir, OWNER), 'utf8'));
    return owner && typeof owner === 'object' ? owner : null;
  } catch (err) {
    return null;
  }
}

function mtimeMs(dir) {
  try {
    return fs.statSync(dir).mtimeMs;
  } catch (err) {
    return null;
  }
}

function isStale(lockDir, staleMs) {
  const owner = readOwner(lockDir);
  const since = owner && typeof owner.time === 'number' ? owner.time : mtimeMs(lockDir);
  if (since === null || Date.now() - since <= staleMs) return false;
  return !(owner && isAlive(owner.pid));
}

function isBusy(err) {
  return err.code === 'EEXIST' || (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES'));
}

// Two takers must not both remove "the stale lock": the second one would remove the fresh lock of the first.
// So the removal runs under a guard folder, and staleness is checked again inside it.
function breakStale(lockDir, staleMs) {
  const guard = lockDir + '.break';
  try {
    fs.mkdirSync(guard);
  } catch (err) {
    const age = mtimeMs(guard);
    if (age !== null && Date.now() - age > staleMs) fs.rmSync(guard, { recursive: true, force: true, maxRetries: 3 });
    return;
  }
  try {
    if (isStale(lockDir, staleMs)) fs.rmSync(lockDir, { recursive: true, force: true, maxRetries: 3 });
  } finally {
    fs.rmSync(guard, { recursive: true, force: true, maxRetries: 3 });
  }
}

function tryTake(lockDir, staleMs) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.mkdirSync(lockDir);
      const token = crypto.randomBytes(8).toString('hex');
      fs.writeFileSync(path.join(lockDir, OWNER), JSON.stringify({ pid: process.pid, time: Date.now(), token }));
      return token;
    } catch (err) {
      if (err.code === 'ENOENT' && attempt === 0) {
        fs.mkdirSync(path.dirname(lockDir), { recursive: true });
      } else if (isBusy(err)) {
        if (attempt > 0 || !isStale(lockDir, staleMs)) return null;
        breakStale(lockDir, staleMs);
      } else {
        throw err;
      }
    }
  }
  return null;
}

function release(lockDir, token) {
  const owner = readOwner(lockDir);
  if (owner && owner.token === token) fs.rmSync(lockDir, { recursive: true, force: true, maxRetries: 3 });
}

function lockedError(lockDir, timeoutMs) {
  const owner = readOwner(lockDir);
  const holder = owner ? ' (held by process ' + owner.pid + ')' : '';
  const err = new Error('could not take the lock ' + lockDir + ' in ' + timeoutMs + ' ms' + holder);
  err.code = 'ELOCKED';
  return err;
}

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Run fn while holding the lock folder; throws ELOCKED when the lock is not free in time. */
function withLockSync(lockDir, fn, options) {
  const { timeoutMs, staleMs, retryMs } = settings(options);
  const deadline = Date.now() + timeoutMs;
  let token = tryTake(lockDir, staleMs);
  while (token === null) {
    const left = deadline - Date.now();
    if (left <= 0) throw lockedError(lockDir, timeoutMs);
    sleepSync(Math.max(1, Math.min(retryMs, left)));
    token = tryTake(lockDir, staleMs);
  }
  try {
    return fn();
  } finally {
    release(lockDir, token);
  }
}

/** Like withLockSync for an async fn; returns a Promise of its result. */
async function withLock(lockDir, fn, options) {
  const { timeoutMs, staleMs, retryMs } = settings(options);
  const deadline = Date.now() + timeoutMs;
  let token = tryTake(lockDir, staleMs);
  while (token === null) {
    const left = deadline - Date.now();
    if (left <= 0) throw lockedError(lockDir, timeoutMs);
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(retryMs, left))));
    token = tryTake(lockDir, staleMs);
  }
  try {
    return await fn();
  } finally {
    release(lockDir, token);
  }
}

module.exports = { withLockSync, withLock };
