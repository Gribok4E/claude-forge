'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJsonAtomic } = require('./jsonfile');

const SCHEMA = 1;
const SESSION = /^[A-Za-z0-9._-]{1,128}$/;
const SKILL = /^[a-z][a-z0-9-]*$/;
const MAX_TEXT = 8000;
const TAKE_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function nowOf(options) {
  const now = options && options.now;
  if (now instanceof Date) return now;
  return typeof now === 'function' ? now() : new Date();
}

function dirOf(personalDir) {
  if (typeof personalDir !== 'string' || personalDir === '') throw fail('EPERSONAL', 'the personal folder is missing');
  return path.join(personalDir, 'cache', 'drafts');
}

function fileOf(personalDir, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION.test(sessionId) || /^\.+$/.test(sessionId)) {
    throw fail('ESESSION', 'the session id is missing or has a character that a file name cannot hold');
  }
  return path.join(dirOf(personalDir), sessionId + '.json');
}

function remove(file) {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch (err) {
    return false;
  }
}

function readDraft(file) {
  let draft;
  try {
    draft = readJson(file);
  } catch (err) {
    return null;
  }
  const ok = draft && draft.schema === SCHEMA && typeof draft.skill === 'string' && typeof draft.text === 'string' && typeof draft.time === 'string';
  return ok ? draft : null;
}

function ageMs(file, draft, now) {
  let from = draft ? new Date(draft.time).getTime() : NaN;
  if (!Number.isFinite(from)) {
    try {
      from = fs.statSync(file).mtimeMs;
    } catch (err) {
      return Infinity;
    }
  }
  return now.getTime() - from;
}

/** Store the text the user typed after a command: the path of the draft file. One draft per session; a new one replaces the old one. Throws ESESSION, ESKILL, ETEXT. */
function save(personalDir, sessionId, draft, options) {
  const file = fileOf(personalDir, sessionId);
  const d = draft || {};
  if (typeof d.skill !== 'string' || !SKILL.test(d.skill)) throw fail('ESKILL', 'the draft needs the name of its command');
  if (typeof d.text !== 'string' || d.text === '') throw fail('ETEXT', 'the draft needs a text');
  if (d.text.length > MAX_TEXT) throw fail('ETEXT', `the text is too long (${d.text.length} characters, limit ${MAX_TEXT})`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeJsonAtomic(file, { schema: SCHEMA, skill: d.skill, text: d.text, time: nowOf(options).toISOString(), cwd: typeof d.cwd === 'string' ? d.cwd : null });
  return file;
}

/**
 * Read the draft of a session once: { text, time, cwd } or null. The file is deleted when it is given out, broken or older than 24 hours.
 * A draft of another command stays on disk and gives null.
 */
function take(personalDir, sessionId, skill, options) {
  let file;
  try {
    file = fileOf(personalDir, sessionId);
  } catch (err) {
    return null;
  }
  if (!fs.existsSync(file)) return null;
  const draft = readDraft(file);
  const age = ageMs(file, draft, nowOf(options));
  if (!draft || !(age < TAKE_MS)) {
    remove(file);
    return null;
  }
  if (draft.skill !== skill) return null;
  remove(file);
  return { text: draft.text, time: draft.time, cwd: draft.cwd || null };
}

/** Delete the draft files older than maxAgeDays (default 7): the number removed. Never throws. */
function sweep(personalDir, maxAgeDays, options) {
  const days = Number.isFinite(maxAgeDays) && maxAgeDays >= 0 ? maxAgeDays : 7;
  let names;
  let dir;
  try {
    dir = dirOf(personalDir);
    names = fs.readdirSync(dir);
  } catch (err) {
    return 0;
  }
  const now = nowOf(options);
  let removed = 0;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    if (ageMs(file, readDraft(file), now) > days * DAY_MS && remove(file)) removed += 1;
  }
  return removed;
}

module.exports = { save, take, sweep, MAX_TEXT, SCHEMA };
