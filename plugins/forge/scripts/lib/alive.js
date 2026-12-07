'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const gitdir = require('./gitdir');

const MAX_AGE_MS = 60000;

function realOrSame(p) {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    return path.resolve(p);
  }
}

/** Path of the liveness file: <control root>/alive, or a file in the personal cache outside a git repo. */
function alivePath(repo, cwd, personalDir) {
  if (repo) return path.join(gitdir.controlRoot(repo), 'alive');
  if (!personalDir) return null;
  const key = crypto.createHash('sha1').update(realOrSame(cwd || process.cwd()), 'utf8').digest('hex').slice(0, 12);
  return path.join(personalDir, 'cache', 'alive-' + key);
}

function writeFile(file, info) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const record = Object.assign({ t: new Date().toISOString(), node: process.version, nodePath: process.execPath }, info);
    fs.writeFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
    return true;
  } catch (err) {
    return false;
  }
}

/** Write the liveness file. touch(controlRoot, info) or touch(repo, cwd, personalDir, info). Never throws, prints nothing. */
function touch(first, second, third, fourth) {
  try {
    if (typeof first === 'string') return writeFile(path.join(first, 'alive'), second);
    const file = alivePath(first, second, third);
    return file === null ? false : writeFile(file, fourth);
  } catch (err) {
    return false;
  }
}

function readFile(file, maxAgeMs, nowMs) {
  const limit = typeof maxAgeMs === 'number' ? maxAgeMs : MAX_AGE_MS;
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch (err) {
    return { fresh: false, ageMs: null, info: null };
  }
  const ageMs = Math.round((typeof nowMs === 'number' ? nowMs : Date.now()) - mtimeMs);
  let info = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    info = parsed !== null && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    info = null;
  }
  return { fresh: ageMs <= limit && ageMs >= -limit, ageMs, info };
}

/** Liveness of a control folder: { fresh, ageMs, info }. info is the parsed file or null. */
function read(controlRoot, options) {
  if (typeof controlRoot !== 'string') return { fresh: false, ageMs: null, info: null };
  return readFile(path.join(controlRoot, 'alive'), options && options.maxAgeMs, options && options.nowMs);
}

/** True when a hook touched the liveness file of the control folder in the last 60 s. Reads the mtime only. */
function isFresh(controlRoot, nowMs) {
  try {
    const age = (typeof nowMs === 'number' ? nowMs : Date.now()) - fs.statSync(path.join(controlRoot, 'alive')).mtimeMs;
    return age <= MAX_AGE_MS && age >= -MAX_AGE_MS;
  } catch (err) {
    return false;
  }
}

/** Liveness by repo or folder: { alive, ageMs, fresh, info }. */
function isAlive(repo, cwd, personalDir, maxAgeMs) {
  const file = alivePath(repo, cwd, personalDir);
  const result = file === null ? { fresh: false, ageMs: null, info: null } : readFile(file, maxAgeMs);
  return Object.assign({ alive: result.fresh }, result);
}

module.exports = { touch, read, isFresh, isAlive, alivePath, MAX_AGE_MS };
