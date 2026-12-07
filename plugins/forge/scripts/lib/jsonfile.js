'use strict';
const fs = require('node:fs');
const path = require('node:path');

const RENAME_RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']);
let counter = 0;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function readClean(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
    throw err;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text.replace(/\r/g, '');
}

/** Parsed JSON of a file; null when the file is missing; throws EDAMAGED when it does not parse after one retry. */
function readJson(file) {
  let reason = '';
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const text = readClean(file);
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch (err) {
      reason = err.message;
      if (attempt === 0) sleepSync(50);
    }
  }
  throw fail('EDAMAGED', `${path.basename(file)} cannot be parsed: ${reason}`);
}

function writeTemp(file, text) {
  for (;;) {
    counter += 1;
    const temp = `${file}.tmp-${process.pid}-${Date.now() + counter}`;
    let fd;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      throw err;
    }
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    return temp;
  }
}

/** Write value as JSON through a temp file and a rename in the same folder. */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = writeTemp(file, JSON.stringify(value, null, 1) + '\n');
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(temp, file);
      return;
    } catch (err) {
      if (attempt >= 5 || !RENAME_RETRY.has(err.code)) {
        fs.rmSync(temp, { force: true });
        throw err;
      }
      sleepSync(20);
    }
  }
}

/** Append one line to a file in one write call. */
function appendLine(file, text, options) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const line = String(text).replace(/\r?\n$/, '') + '\n';
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeSync(fd, line);
    if (options && options.fsync) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

module.exports = { readJson, writeJsonAtomic, appendLine };
