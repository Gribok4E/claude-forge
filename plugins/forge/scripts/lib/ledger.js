'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { withLockSync } = require('./lock');
const { isTypedOnly } = require('./events');

const FILE = 'ledger.jsonl';
const TAIL_BYTES = 65536;

function parseLine(text) {
  try {
    const event = JSON.parse(text);
    const ok = event !== null && typeof event === 'object' && Number.isInteger(event.seq) && typeof event.type === 'string';
    return ok ? event : null;
  } catch (err) {
    return null;
  }
}

function splitLines(buffer) {
  const lines = [];
  let start = buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf ? 3 : 0;
  while (start < buffer.length) {
    let end = buffer.indexOf(0x0a, start);
    const complete = end !== -1;
    if (!complete) end = buffer.length;
    lines.push({ text: buffer.toString('utf8', start, end).replace(/\r$/, ''), start, complete });
    start = end + 1;
  }
  return lines;
}

function seqDamage(line, seq, expected) {
  if (seq > expected) {
    const what = seq - 1 === expected ? `event ${expected} is missing` : `events ${expected} to ${seq - 1} are missing`;
    return { line, why: `${what} before line ${line}` };
  }
  return { line, why: `event ${seq} is repeated or out of order at line ${line}` };
}

let ownVersion;

/** The version of this forge from plugin.json, or null when it cannot be read. */
function runningVersion() {
  if (ownVersion === undefined) {
    try {
      ownVersion = require('./compat').pluginVersion(path.resolve(__dirname, '..', '..')).version;
    } catch (err) {
      ownVersion = null;
    }
  }
  return ownVersion;
}

/**
 * The damage of a line with a schema above 1. It is "newer" only when its forge version is above the version of this forge.
 * @remarks A line with the same or an older forge version is plain damage: the adopt route repairs it, a plugin update does not.
 */
function schemaDamage(line, event) {
  const compat = require('./compat');
  const own = runningVersion();
  const from = typeof event.forge === 'string' ? event.forge : null;
  const higher = own === null || (compat.parseVersion(from) !== null && compat.compare(from, own) > 0);
  if (higher) return { line, why: `line ${line} has the newer schema ${event.v}`, code: 'newer', forge: from };
  return { line, why: `line ${line} has schema ${event.v}, but it names forge ${from || '(none)'}, not a newer one` };
}

/**
 * Read a ledger: { events, size, damage, tail, keep, missing, marks }. A last line that does not parse is a leftover (tail).
 * <remarks>marks: seq -> SHA-256 of the ledger bytes before the line, for each typed-only event. A seal must name the same bytes.</remarks>
 */
function read(file) {
  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
    return { events: [], size: 0, damage: null, tail: false, keep: 0, missing: true, marks: {} };
  }
  const lines = splitLines(buffer);
  const events = [];
  const marks = {};
  const running = crypto.createHash('sha256');
  let hashed = 0;
  let damage = null;
  let tail = false;
  let keep = buffer.length;
  let last = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const item = lines[i];
    if (item.text.trim() === '' && item.complete) continue;
    const event = item.complete ? parseLine(item.text) : null;
    if (event && isTypedOnly(event.type)) {
      running.update(buffer.subarray(hashed, item.start));
      hashed = item.start;
      marks[event.seq] = running.copy().digest('hex');
    }
    if (!event) {
      if (i === lines.length - 1) {
        tail = true;
        keep = item.start;
      } else if (!damage) {
        damage = { line: i + 1, why: `line ${i + 1} cannot be read` };
      }
      continue;
    }
    if (event.seq !== last + 1 && !damage) damage = seqDamage(i + 1, event.seq, last + 1);
    last = event.seq;
    if (typeof event.v === 'number' && event.v > 1) {
      if (!damage) damage = schemaDamage(i + 1, event);
      continue;
    }
    events.push(event);
  }
  return { events, size: buffer.length, damage, tail, keep, missing: false, last, marks };
}

function fastTail(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return { size: 0, keep: 0, seq: 0 };
    throw err;
  }
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return { size: 0, keep: 0, seq: 0 };
    const length = Math.min(size, TAIL_BYTES);
    const chunk = Buffer.alloc(length);
    fs.readSync(fd, chunk, 0, length, size - length);
    if (chunk[length - 1] !== 0x0a) return null;
    const before = chunk.lastIndexOf(0x0a, length - 2);
    if (before === -1 && length < size) return null;
    const event = parseLine(chunk.toString('utf8', before + 1, length - 1).replace(/\r$/, ''));
    return event && event.seq > 0 ? { size, keep: size, seq: event.seq } : null;
  } finally {
    fs.closeSync(fd);
  }
}

function tailInfo(file) {
  const fast = fastTail(file);
  if (fast) return fast;
  const all = read(file);
  return { size: all.size, keep: all.keep, seq: all.last || 0 };
}

function stamp(seq, event) {
  return {
    v: 1,
    seq,
    t: event.t,
    type: event.type,
    by: event.by,
    cmd: event.cmd === undefined ? null : event.cmd,
    session: event.session === undefined ? null : event.session,
    head: event.head === undefined ? null : event.head,
    forge: event.forge,
    data: event.data || {},
  };
}

function prefixesOf(file, keep, texts, written) {
  const out = {};
  if (!written.some((event) => isTypedOnly(event.type))) return out;
  const running = crypto.createHash('sha256');
  if (keep > 0) running.update(fs.readFileSync(file).subarray(0, keep));
  written.forEach((event, i) => {
    if (isTypedOnly(event.type)) out[event.seq] = running.copy().digest('hex');
    running.update(texts[i] + '\n');
  });
  return out;
}

function appendLocked(featureDir, events, options) {
  const file = path.join(featureDir, FILE);
  const info = tailInfo(file);
  const dropped = info.size - info.keep;
  if (dropped > 0) fs.truncateSync(file, info.keep);
  let seq = info.seq;
  const written = [];
  if (dropped > 0) written.push(stamp(seq += 1, Object.assign({}, events[0], { type: 'ledger.repaired', data: { bytes: dropped } })));
  for (const event of events) written.push(stamp(seq += 1, event));
  const texts = written.map((event) => JSON.stringify(event));
  const prefixes = prefixesOf(file, info.keep, texts, written);
  const text = texts.join('\n') + '\n';
  const fd = fs.openSync(file, 'a', 0o600);
  try {
    fs.writeSync(fd, text);
    if (options.fsync || dropped > 0) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  const result = { seq, written, prefixes, before: info.keep, size: info.keep + Buffer.byteLength(text, 'utf8'), repaired: dropped };
  if (typeof options.then === 'function') result.value = options.then(result);
  return result;
}

/** Append events under the feature lock: drops a cut last line, sets v and seq. options: { fsync, timeoutMs, then(result) }; result.prefixes holds the marks of typed-only events. */
function appendRaw(featureDir, events, options) {
  const opts = options || {};
  fs.mkdirSync(featureDir, { recursive: true, mode: 0o700 });
  return withLockSync(path.join(featureDir, 'lock'), () => appendLocked(featureDir, events, opts), {
    timeoutMs: typeof opts.timeoutMs === 'number' ? opts.timeoutMs : 5000,
    staleMs: 30000,
  });
}

module.exports = { read, appendRaw, FILE };
