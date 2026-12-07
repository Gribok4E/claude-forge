'use strict';
const path = require('node:path');
const { readJson, writeJsonAtomic } = require('./jsonfile');
const { withLockSync } = require('./lock');

const FILE = 'hookstate.json';
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;
const MAX_PROMPTS = 20;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function shaped(raw) {
  const data = isObject(raw) ? raw : {};
  return { v: 1, sessions: isObject(data.sessions) ? data.sessions : {}, reported: isObject(data.reported) ? data.reported : {} };
}

/** The hook memory of a feature. A missing or broken file gives the empty form. */
function read(featureDir) {
  try {
    return shaped(readJson(path.join(featureDir, FILE)));
  } catch (err) {
    return shaped(null);
  }
}

function lastSeen(session) {
  const stop = isObject(session.lastStop) && typeof session.lastStop.time === 'number' ? session.lastStop.time : 0;
  return Math.max(stop, typeof session.lastSeen === 'number' ? session.lastSeen : 0, typeof session.firstSeen === 'number' ? session.firstSeen : 0);
}

function dropOld(data, now) {
  for (const id of Object.keys(data.sessions)) {
    if (!isObject(data.sessions[id]) || now - lastSeen(data.sessions[id]) > KEEP_MS) delete data.sessions[id];
  }
}

/** Read, change with fn(data) and write the hook memory under a lock. Sessions older than 14 days are dropped. */
function update(featureDir, fn, now) {
  const time = typeof now === 'number' ? now : Date.now();
  return withLockSync(path.join(featureDir, 'hookstate.lock'), () => {
    const data = read(featureDir);
    const value = fn(data);
    dropOld(data, time);
    writeJsonAtomic(path.join(featureDir, FILE), data);
    return value;
  }, { timeoutMs: 2000, staleMs: 30000 });
}

/** The record of a session inside data; made when it is missing. */
function sessionOf(data, sessionId, now) {
  const id = String(sessionId || 'unknown');
  const time = typeof now === 'number' ? now : Date.now();
  if (!isObject(data.sessions[id])) data.sessions[id] = { firstSeen: time, lastStop: null, noteReminded: false, denies: {} };
  const session = data.sessions[id];
  if (!isObject(session.denies)) session.denies = {};
  session.lastSeen = time;
  return session;
}

/** Count one gate deny for a prompt of a session: the new count. */
function countDeny(featureDir, sessionId, promptId, now) {
  return update(featureDir, (data) => {
    const session = sessionOf(data, sessionId, now);
    const key = String(promptId || 'unknown');
    const count = (typeof session.denies[key] === 'number' ? session.denies[key] : 0) + 1;
    delete session.denies[key];
    session.denies[key] = count;
    const keys = Object.keys(session.denies);
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_PROMPTS))) delete session.denies[old];
    return count;
  }, now);
}

module.exports = { read, update, sessionOf, countDeny, FILE, KEEP_MS };
