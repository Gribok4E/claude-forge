'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { readJson, writeJsonAtomic } = require('./jsonfile');
const { withLockSync } = require('./lock');
const paths = require('./paths');

const NAME = /^[a-z][a-z0-9-]*$/;
const FACT_KEYS = ['build', 'test', 'start', 'e2e', 'lint', 'format', 'runner'];
const SECRET = /(password|pwd|secret|token|apikey)\s*[=:]/i;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function fileOf(ctx, name) {
  if (typeof name !== 'string' || !NAME.test(name)) throw fail('ENAME', `bad cache name "${name}"`);
  return path.join(ctx.personal, 'cache', name + '.json');
}

function readQuiet(file) {
  try {
    return readJson(file);
  } catch (err) {
    return null;
  }
}

/** Value of cache/<name>.json in the personal folder; null when it is missing or broken. */
function get(ctx, name) {
  return readQuiet(fileOf(ctx, name));
}

/** Read, change and write cache/<name>.json under a lock: fn(value or null) -> new value. */
function update(ctx, name, fn) {
  const file = fileOf(ctx, name);
  return withLockSync(path.join(ctx.personal, 'locks', name + '.lock'), () => {
    const next = fn(readQuiet(file));
    writeJsonAtomic(file, next);
    return next;
  }, { timeoutMs: 5000, staleMs: 30000 });
}

/** Write cache/<name>.json under a lock. */
function put(ctx, name, value) {
  return update(ctx, name, () => value);
}

function factsName(ctx) {
  if (!ctx.repo) throw fail('EREPO', 'facts need a git repository');
  return 'facts-' + paths.repoHash(ctx.repo);
}

function manifestOf(ctx) {
  if (!ctx.repo) throw fail('EREPO', 'facts need a git repository');
  const file = path.join(__dirname, 'manifest.js');
  if (!fs.existsSync(file)) return { hash: null, files: [] };
  const found = require(file).compute(ctx.repo.top);
  return { hash: found.hash, files: found.files || [] };
}

function checkFactKey(key) {
  const base = typeof key === 'string' && key.startsWith('time.') ? key.slice(5) : key;
  if (!FACT_KEYS.includes(base)) throw fail('EKEY', `unknown fact key "${key}"`);
}

/** A cached fact of this repo: { value, ms, valid } or null. valid = the manifest hash did not change. */
function getFact(ctx, key) {
  checkFactKey(key);
  const stored = get(ctx, factsName(ctx));
  const fact = stored && stored.facts ? stored.facts[key] : null;
  if (!fact) return null;
  return { value: fact.value, ms: fact.ms === undefined ? null : fact.ms, valid: (stored.manifest || null) === manifestOf(ctx).hash };
}

/** Store a fact of this repo. A changed manifest drops the stale facts. */
function putFact(ctx, key, value, ms) {
  checkFactKey(key);
  if (typeof value === 'string' && (value.length > 300 || SECRET.test(value))) {
    throw fail('EVALUE', 'this value looks like a secret or is too long');
  }
  const manifest = manifestOf(ctx);
  const t = (ctx.now ? ctx.now() : new Date()).toISOString();
  update(ctx, factsName(ctx), (stored) => {
    const keep = stored && (stored.manifest || null) === manifest.hash && stored.facts ? stored.facts : {};
    const fact = { value, t };
    if (typeof ms === 'number') fact.ms = ms;
    return { v: 1, manifest: manifest.hash, files: manifest.files, facts: Object.assign({}, keep, { [key]: fact }) };
  });
  return { value, ms: typeof ms === 'number' ? ms : null, valid: true };
}

module.exports = { get, put, update, getFact, putFact, FACT_KEYS };
