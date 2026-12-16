'use strict';
const path = require('node:path');
const gitdir = require('./gitdir');
const protectedStore = require('./protected');

const FILE = 'control-roots.jsonl';
const STATES = new Set(['armed', 'paused', 'done']);
const SKIPPED_KINDS = new Set(['quick', 'program', 'child']);

function keyOf(p) {
  return String(p).replace(/\\/g, '/').normalize('NFC').toLowerCase();
}

function fileOf(personal) {
  return path.join(protectedStore.personalDir(personal), FILE);
}

function personalOf(personal) {
  return personal || require('./paths').personalRoot(process.env);
}

function valid(row) {
  return row.v === 1 && ['root', 'top', 'feature', 'armed'].every((key) => typeof row[key] === 'string' && row[key] !== '') && STATES.has(row.state);
}

function replaces(row, old) {
  return old.feature === row.feature && [row.root].concat(Array.isArray(row.was) ? row.was : []).some((root) => keyOf(root) === keyOf(old.root));
}

/** The pins that count, oldest first: a row of a typed adopt (rearmed) drops the older rows of the same feature in the folders it names. */
function rows(personal) {
  const dir = protectedStore.personalDir(personal);
  if (protectedStore.linkOf([dir])) return [];
  let out = [];
  for (const row of protectedStore.readLines(fileOf(personal))) {
    if (!valid(row)) continue;
    if (row.rearmed === true) out = out.filter((old) => !replaces(row, old));
    out.push(row);
  }
  return out;
}

function lastOf(list, where) {
  return list.filter(where).pop() || null;
}

function stateOf(list, pin) {
  return lastOf(list, (row) => row.feature === pin.feature && row.armed === pin.armed).state;
}

function topRow(list, top) {
  return lastOf(list, (row) => keyOf(row.top) === keyOf(top));
}

/** The pin of the checkout top, when the feature it names is still armed and its control folder is another one. A folder that the user released counts for nothing. */
function byTop(list, top, root) {
  const pin = topRow(list, top);
  return pin && pin.released !== true && keyOf(pin.root) !== keyOf(root) && stateOf(list, pin) === 'armed' ? pin : null;
}

function byLedger(list, root, feature) {
  const { armed } = require('./protected-feature').identityOf(root, feature, null);
  const pin = lastOf(list, (row) => row.feature === feature && row.armed === armed);
  return pin && keyOf(pin.root) !== keyOf(root) && pin.state === 'armed' ? pin : null;
}

/**
 * The pin that the control folder of this checkout breaks: { feature, home, pinned, now, empty }, or null. found is the result of the registry lookup.
 * empty: this control folder holds no record of a feature, so another repository may sit in the folder: release lets go of it.
 * <remarks>Two signs count: this checkout was seen with another control folder, or the ledger of the armed feature was pinned in another one.
 * A feature without a pin (armed before 1.2.0) breaks nothing: the next hook pins it.</remarks>
 */
function broken(repo, found, personal) {
  const list = rows(personalOf(personal));
  if (list.length === 0) return null;
  const root = gitdir.controlRoot(repo);
  const pin = byTop(list, repo.top, root) || (found.armed && found.feature ? byLedger(list, root, found.feature) : null);
  return pin ? { feature: pin.feature, home: pin.home || null, pinned: pin.root, now: root, empty: !found.feature } : null;
}

/**
 * Pin the control folder of a feature for a checkout, or record a new state of the feature: true when written.
 * info: { repo, feature, record, rearm, was }. An existing pin is never moved, except with rearm (the typed /forge:approve adopt).
 * <remarks>Only hook code may write here: under the sandbox a Bash call throws EPERM.</remarks>
 */
function note(personal, info) {
  const { repo, feature, record } = info;
  if (!personal || !repo || !record || !STATES.has(record.state) || SKIPPED_KINDS.has(record.kind)) return false;
  const root = gitdir.controlRoot(repo);
  const { armed } = require('./protected-feature').identityOf(root, feature, record);
  const row = { v: 1, feature, armed, state: record.state, root, top: repo.top, home: record.home || null, t: new Date().toISOString() };
  const list = rows(personal);
  if (info.rearm) {
    Object.assign(row, { rearmed: true, was: info.was ? [info.was] : [] });
  } else {
    const mine = list.filter((item) => item.feature === feature && item.armed === armed);
    const last = mine[mine.length - 1];
    if (last && keyOf(last.root) !== keyOf(root)) return false;
    if (byTop(list, repo.top, root)) return false;
    const top = topRow(list, repo.top);
    const seen = !(top && top.released) && lastOf(list, (item) => keyOf(item.top) === keyOf(repo.top) && keyOf(item.root) === keyOf(root) && item.feature === feature && item.armed === armed);
    if (last && last.state === record.state && seen) return false;
  }
  protectedStore.appendPersonal(personal, FILE, [row]);
  return true;
}

/**
 * Let go of a checkout folder where another repository sits now. The feature keeps its state and its pin: back in its own git folder it is gated as before.
 * <remarks>Only the typed /forge:pause calls it, and only when moved.empty is true.</remarks>
 */
function release(personal, repo) {
  const row = topRow(rows(personal), repo.top);
  if (row) protectedStore.appendPersonal(personal, FILE, [Object.assign({}, row, { rearmed: false, released: true, t: new Date().toISOString() })]);
}

/** Like note, but a failure (a sandboxed Bash call) returns false. */
function tryNote(personal, info) {
  try {
    return note(personal, info);
  } catch (err) {
    return false;
  }
}

/** Pin the features of armed checks (armed.check) that have no pin yet. Only the hook entry calls it. Never throws. */
function noteChecks(personal, checks) {
  for (const item of checks) {
    const record = item && item.record;
    if (!item || !['armed', 'unregistered'].includes(item.state) || item.moved || item.ambiguous || !item.repo || !record || !record.feature) continue;
    tryNote(personal, { repo: item.repo, feature: record.feature, record: { state: 'armed', kind: record.role === 'task' ? 'feature' : record.kind, home: record.home } });
  }
}

/** Why the record of the feature does not count, for a text to the user. */
function why(moved) {
  return `the git folder is not the one of the arming: it was ${path.dirname(moved.pinned)}, it is ${path.dirname(moved.now)}`;
}

module.exports = { broken, note, release, tryNote, noteChecks, rows, why, FILE };
