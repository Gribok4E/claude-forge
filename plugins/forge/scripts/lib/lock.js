'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const OWNER = 'owner.json';
const DEFAULTS = { timeoutMs: 5000, staleMs: 30000, retryMs: 25, maxHoldMs: null };
const MIN_HOLD_MS = 10 * 60 * 1000;
const START_SLACK_MS = 2000;

function settings(options) {
  const merged = Object.assign({}, DEFAULTS);
  for (const key of Object.keys(DEFAULTS)) {
    const value = options && options[key];
    if (typeof value === 'number' && value >= 0) merged[key] = value;
  }
  if (merged.maxHoldMs === null) merged.maxHoldMs = Math.max(MIN_HOLD_MS, merged.staleMs * 4);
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

/** The start time of a running process in ms, or null when it cannot be read. */
function startedAt(pid) {
  if (process.platform === 'win32') return null;
  const result = require('./proc').run('ps', ['-o', 'etime=', '-p', String(pid)], { timeoutMs: 2000, env: { LC_ALL: 'C' } });
  const match = result.code === 0 && /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(result.stdout || '');
  if (!match) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part || 0));
  return Date.now() - (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/**
 * A lock is stale after staleMs when its holder is dead, or when the live pid is not the holder.
 * @remarks A live pid is not trusted when the lock is older than maxHoldMs or the process started after the lock: the pid was reused.
 */
function isStale(lockDir, staleMs, maxHoldMs) {
  const owner = readOwner(lockDir);
  const since = owner && typeof owner.time === 'number' ? owner.time : mtimeMs(lockDir);
  if (since === null || Date.now() - since <= staleMs) return false;
  if (!(owner && isAlive(owner.pid))) return true;
  if (Date.now() - since > maxHoldMs) return true;
  const start = startedAt(owner.pid);
  return start !== null && start - START_SLACK_MS > since;
}

function isBusy(err) {
  return err.code === 'EEXIST' || (process.platform === 'win32' && (err.code === 'EPERM' || err.code === 'EACCES'));
}

// Two takers must not both remove "the stale lock": the second one would remove the fresh lock of the first.
// So the removal runs under a guard folder, and staleness is checked again inside it.
function breakStale(lockDir, staleMs, maxHoldMs) {
  const guard = lockDir + '.break';
  try {
    fs.mkdirSync(guard);
  } catch (err) {
    const age = mtimeMs(guard);
    if (age !== null && Date.now() - age > staleMs) fs.rmSync(guard, { recursive: true, force: true, maxRetries: 3 });
    return;
  }
  try {
    if (isStale(lockDir, staleMs, maxHoldMs)) fs.rmSync(lockDir, { recursive: true, force: true, maxRetries: 3 });
  } finally {
    fs.rmSync(guard, { recursive: true, force: true, maxRetries: 3 });
  }
}

function tryTake(lockDir, staleMs, maxHoldMs) {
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
        if (attempt > 0 || !isStale(lockDir, staleMs, maxHoldMs)) return null;
        breakStale(lockDir, staleMs, maxHoldMs);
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
  const { timeoutMs, staleMs, retryMs, maxHoldMs } = settings(options);
  const deadline = Date.now() + timeoutMs;
  let token = tryTake(lockDir, staleMs, maxHoldMs);
  while (token === null) {
    const left = deadline - Date.now();
    if (left <= 0) throw lockedError(lockDir, timeoutMs);
    sleepSync(Math.max(1, Math.min(retryMs, left)));
    token = tryTake(lockDir, staleMs, maxHoldMs);
  }
  try {
    return fn();
  } finally {
    release(lockDir, token);
  }
}

/** Like withLockSync for an async fn; returns a Promise of its result. */
async function withLock(lockDir, fn, options) {
  const { timeoutMs, staleMs, retryMs, maxHoldMs } = settings(options);
  const deadline = Date.now() + timeoutMs;
  let token = tryTake(lockDir, staleMs, maxHoldMs);
  while (token === null) {
    const left = deadline - Date.now();
    if (left <= 0) throw lockedError(lockDir, timeoutMs);
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(retryMs, left))));
    token = tryTake(lockDir, staleMs, maxHoldMs);
  }
  try {
    return await fn();
  } finally {
    release(lockDir, token);
  }
}

module.exports = { withLockSync, withLock };
