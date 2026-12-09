'use strict';
const path = require('node:path');
const { readJson, writeJsonAtomic } = require('./jsonfile');
const { withLockSync } = require('./lock');

const ANSWER_KEY = /^[a-zA-Z][a-zA-Z0-9]*$/;
const LOOSENING = new Set(['selfApprove', 'roles']);
const SUB_KEYS = { roles: /^[a-z][a-z0-9-]*$/, answers: ANSWER_KEY, models: /^[a-zA-Z][a-zA-Z0-9-]*$/ };
const TOP_KEYS = ['selfApprove', 'roles', 'answers', 'jit', 'maxParallel', 'models', 'personalChecks'];
const CHECK_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const MAX_PARALLEL = { min: 1, max: 16, default: 4 };

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isParallel(value) {
  return Number.isInteger(value) && value >= MAX_PARALLEL.min && value <= MAX_PARALLEL.max;
}

function withDefaults(raw) {
  const defaults = { v: 1, selfApprove: false, roles: {}, answers: {}, jit: false, maxParallel: MAX_PARALLEL.default, models: {}, personalChecks: [] };
  const config = Object.assign(defaults, isObject(raw) ? raw : {});
  if (typeof config.selfApprove !== 'boolean') config.selfApprove = false;
  if (typeof config.jit !== 'boolean') config.jit = false;
  if (!isParallel(config.maxParallel)) config.maxParallel = MAX_PARALLEL.default;
  for (const key of Object.keys(SUB_KEYS)) {
    if (!isObject(config[key])) config[key] = {};
  }
  config.personalChecks = Array.isArray(config.personalChecks) ? config.personalChecks.filter((name) => typeof name === 'string') : [];
  return config;
}

function fileOf(personal) {
  return path.join(personal, 'config.json');
}

/** The file that holds selfApprove: config.json in the protected personal folder, which Bash of the model cannot write. */
function approvedFileOf(personal) {
  return path.join(require('./protected').personalDir(personal), 'config.json');
}

function approvedSwitch(personal) {
  try {
    const raw = readJson(approvedFileOf(personal));
    return isObject(raw) && raw.selfApprove === true;
  } catch (err) {
    return false;
  }
}

/**
 * Config with defaults plus the parse error: { config, error }. A broken file gives the defaults.
 * <remarks>selfApprove is read only from the protected personal folder. A selfApprove key in config.json is ignored.</remarks>
 */
function loadInfo(personal) {
  let info;
  try {
    const raw = readJson(fileOf(personal));
    if (raw !== null && !isObject(raw)) info = { config: withDefaults(null), error: 'config.json is not a JSON object' };
    else info = { config: withDefaults(raw), error: null };
  } catch (err) {
    info = { config: withDefaults(null), error: err.message };
  }
  info.config.selfApprove = approvedSwitch(personal);
  return info;
}

/** Personal config.json with defaults. */
function load(personal) {
  return loadInfo(personal).config;
}

function splitKey(key) {
  if (typeof key !== 'string') throw fail('EKEY', 'the config key must be a string');
  const [top, sub, more] = key.split('.');
  if (more !== undefined || !TOP_KEYS.includes(top)) throw fail('EKEY', `unknown config key "${key}"`);
  if (sub !== undefined && !SUB_KEYS[top]) throw fail('EKEY', `unknown config key "${key}"`);
  if (sub !== undefined && !SUB_KEYS[top].test(sub)) throw fail('EKEY', `bad config key "${key}"`);
  return { top, sub };
}

/** Value of a top key ('selfApprove', 'roles', 'answers', 'jit', 'maxParallel', 'models', 'personalChecks') or of 'roles.<role>', 'answers.<key>', 'models.<role>'; undefined when it is not set. */
function get(ctx, key) {
  const { top, sub } = splitKey(key);
  const config = load(ctx.personal);
  return sub === undefined ? config[top] : config[top][sub];
}

function checkValue(top, sub, value) {
  if ((top === 'selfApprove' || top === 'jit') && typeof value !== 'boolean') throw fail('EVALUE', `${top} must be true or false`);
  if (top === 'maxParallel' && !isParallel(value)) throw fail('EVALUE', `maxParallel must be a whole number from ${MAX_PARALLEL.min} to ${MAX_PARALLEL.max}`);
  if (top === 'personalChecks' && !(Array.isArray(value) && value.length <= 50 && value.every((name) => typeof name === 'string' && CHECK_NAME.test(name)))) {
    throw fail('EVALUE', 'personalChecks must be a list of at most 50 check names');
  }
  if (sub === undefined && SUB_KEYS[top]) {
    if (!isObject(value)) throw fail('EVALUE', `${top} must be an object`);
    for (const name of Object.keys(value)) {
      splitKey(top + '.' + name);
      checkValue(top, name, value[name]);
    }
    return;
  }
  if (top === 'roles' && (typeof value !== 'string' || value === '' || value.length > 200)) throw fail('EVALUE', 'a role maps to an agent name');
  if (top === 'models' && (typeof value !== 'string' || value === '' || value.length > 100)) throw fail('EVALUE', 'a model is a name of at most 100 characters');
  if (top === 'answers' && (typeof value !== 'string' || value.length > 200)) throw fail('EVALUE', 'an answer is a string of at most 200 characters');
}

/** Set a config value under a lock. selfApprove and roles need a typed command (ETYPED). selfApprove goes to the protected personal folder. Unknown keys of the file are kept. */
function set(ctx, key, value) {
  const { top, sub } = splitKey(key);
  if (LOOSENING.has(top) && ctx.origin !== 'typed' && ctx.origin !== 'test') {
    throw fail('ETYPED', `config "${top}" can be set only by a command the user types`);
  }
  checkValue(top, sub, value);
  if (top === 'selfApprove') {
    const approved = approvedFileOf(ctx.personal);
    return withLockSync(path.join(ctx.personal, 'locks', 'config.lock'), () => {
      writeJsonAtomic(approved, { v: 1, selfApprove: value });
      if (ctx.config) ctx.config.selfApprove = value;
      return value;
    }, { timeoutMs: 5000, staleMs: 30000 });
  }
  const file = fileOf(ctx.personal);
  return withLockSync(path.join(ctx.personal, 'locks', 'config.lock'), () => {
    const raw = readJson(file);
    if (raw !== null && !isObject(raw)) throw fail('EDAMAGED', 'config.json is not a JSON object');
    const next = Object.assign({ v: 1 }, raw);
    if (sub === undefined) next[top] = value;
    else next[top] = Object.assign({}, isObject(next[top]) ? next[top] : {}, { [sub]: value });
    writeJsonAtomic(file, next);
    if (ctx.config) ctx.config = Object.assign(withDefaults(next), { selfApprove: approvedSwitch(ctx.personal) });
    return value;
  }, { timeoutMs: 5000, staleMs: 30000 });
}

module.exports = { load, loadInfo, get, set };
