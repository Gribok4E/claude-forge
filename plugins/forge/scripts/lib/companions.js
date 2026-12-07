'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cache = require('./cache');

const VALUES = ['yes', 'no'];
const CACHE_NAME = 'companions';
const KEEP_SESSIONS = 20;
const MAX_ROWS = 12;
const SCAN_DEPTH = 3;
const SCAN_DIRS = 400;
const SKIP_DIRS = new Set(['node_modules', 'bin', 'obj', 'dist', 'build', 'out', 'vendor', 'target']);
const DEP_LISTS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const PLAYWRIGHT = '@playwright/test';

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function rowsOf(cat) {
  return Array.isArray(cat && cat.companions) ? cat.companions.filter(isObject) : [];
}

/** The keys of the catalogue that Claude sets by hand (detect: session). */
function sessionKeys(cat) {
  return rowsOf(cat).filter((row) => row.detect === 'session').map((row) => row.key);
}

/** The keys of the catalogue that a script finds (detect: script). */
function scriptKeys(cat) {
  return rowsOf(cat).filter((row) => row.detect === 'script').map((row) => row.key);
}

// #region Detect

function envValue(env, name) {
  const key = Object.keys(env || {}).find((item) => item.toUpperCase() === name);
  return key ? String(env[key] || '') : '';
}

function isProgram(file, platform) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch (err) {
    return false;
  }
}

/** True when a program with this name is in a folder of PATH. Nothing is started. */
function onPath(name, env, platform) {
  const os = platform || process.platform;
  const sep = os === 'win32' ? ';' : ':';
  const exts = os === 'win32' ? (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  for (const raw of envValue(env, 'PATH').split(sep)) {
    const dir = raw.replace(/^"(.*)"$/, '$1');
    if (dir === '' || !path.isAbsolute(dir)) continue;
    for (const ext of exts) {
      if (isProgram(path.join(dir, name + ext.toLowerCase()), os) || isProgram(path.join(dir, name + ext), os)) return true;
    }
  }
  return false;
}

function namesPlaywright(file) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch (err) {
    return false;
  }
  return isObject(data) && DEP_LISTS.some((list) => isObject(data[list]) && Object.prototype.hasOwnProperty.call(data[list], PLAYWRIGHT));
}

function subDirs(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((item) => item.isDirectory() && !item.name.startsWith('.') && !SKIP_DIRS.has(item.name))
      .map((item) => path.join(dir, item.name)).sort();
  } catch (err) {
    return [];
  }
}

/** True when a package.json of the repo (at most 3 folders deep) lists @playwright/test. */
function hasPlaywright(top) {
  let level = [top];
  let seen = 0;
  for (let depth = 0; depth <= SCAN_DEPTH && level.length > 0; depth += 1) {
    const next = [];
    for (const dir of level) {
      seen += 1;
      if (seen > SCAN_DIRS) return false;
      if (namesPlaywright(path.join(dir, 'package.json'))) return true;
      next.push(...subDirs(dir));
    }
    level = next;
  }
  return false;
}

function hasRoleMap(config) {
  const roles = config && isObject(config.roles) ? config.roles : {};
  return Object.keys(roles).some((role) => typeof roles[role] === 'string' && roles[role].trim() !== '');
}

/** What a script can see: { postman, playwright, 'review-skills', 'own-agents' }, each 'yes' or 'no'. */
function detect(ctx) {
  const word = (found) => (found ? 'yes' : 'no');
  return {
    postman: word(onPath('postman', ctx.env || process.env)),
    playwright: word(Boolean(ctx.repo) && hasPlaywright(ctx.repo.top)),
    'review-skills': 'yes',
    'own-agents': word(hasRoleMap(ctx.config)),
  };
}

// #endregion

// #region Session record

function sessionOf(ctx) {
  return typeof ctx.sessionId === 'string' && ctx.sessionId !== '' ? ctx.sessionId : 'no-session';
}

function cleanSeen(seen) {
  const out = {};
  for (const key of Object.keys(isObject(seen) ? seen : {})) {
    if (VALUES.includes(seen[key])) out[key] = seen[key];
  }
  return out;
}

function ledgerSeen(ctx) {
  if (!ctx.feature) return {};
  try {
    const last = require('./store').lastEvent(ctx, 'companions.recorded', (event) => event.session === ctx.sessionId);
    return last && last.data ? cleanSeen(last.data.seen) : {};
  } catch (err) {
    return {};
  }
}

function cacheSeen(ctx) {
  const stored = cache.get(ctx, CACHE_NAME);
  const entry = stored && isObject(stored.sessions) ? stored.sessions[sessionOf(ctx)] : null;
  return entry ? cleanSeen(entry.seen) : {};
}

/** What Claude recorded in this session: { key: 'yes' | 'no' }. Empty when nothing was recorded. */
function seenOf(ctx) {
  return Object.assign({}, ledgerSeen(ctx), cacheSeen(ctx));
}

/** State of every tool: the detected values plus the values recorded in this session. A session tool with no record is 'unknown'. */
function current(ctx, cat) {
  const state = {};
  const seen = seenOf(ctx);
  const found = detect(ctx);
  for (const row of rowsOf(cat || require('./catalogue').load(ctx.pluginRoot))) {
    state[row.key] = row.detect === 'script' ? found[row.key] || 'no' : seen[row.key] || 'unknown';
  }
  return state;
}

/** True when the tool of a key is there: found by the script, or recorded as 'yes' in this session. An unknown key is false. */
function has(ctx, key, cat) {
  return current(ctx, cat)[key] === 'yes';
}

function keepNewest(sessions) {
  const ids = Object.keys(sessions).sort((a, b) => String(sessions[b].t).localeCompare(String(sessions[a].t)));
  const out = {};
  for (const id of ids.slice(0, KEEP_SESSIONS)) out[id] = sessions[id];
  return out;
}

/**
 * Record what Claude sees in its own tool list: returns the merged { key: 'yes' | 'no' } of this session.
 * @remarks Writes cache/companions.json of the personal folder. Appends the event companions.recorded when a feature exists.
 */
function record(ctx, seen) {
  const merged = Object.assign(seenOf(ctx), cleanSeen(seen));
  const t = ctx.now().toISOString();
  cache.update(ctx, CACHE_NAME, (stored) => {
    const sessions = stored && isObject(stored.sessions) ? Object.assign({}, stored.sessions) : {};
    sessions[sessionOf(ctx)] = { t, seen: merged };
    return { v: 1, sessions: keepNewest(sessions) };
  });
  if (ctx.feature) ctx.append('companions.recorded', { seen: merged });
  return merged;
}

// #endregion

// #region Print

/** Check the words after "set": { key: 'yes' | 'no' }. Throws EKEY (unknown or script key) or EVALUE. */
function parsePairs(cat, words) {
  const allowed = sessionKeys(cat);
  const found = scriptKeys(cat);
  const seen = {};
  for (const word of words) {
    const at = word.indexOf('=');
    const key = at === -1 ? word : word.slice(0, at);
    if (found.includes(key)) throw fail('EKEY', `Forge finds "${key}" itself. Keys: ${allowed.join(', ')}`, { key });
    if (!allowed.includes(key)) throw fail('EKEY', `Unknown tool "${key}". Keys: ${allowed.join(', ')}`, { key });
    const value = at === -1 ? '' : word.slice(at + 1);
    if (!VALUES.includes(value)) throw fail('EVALUE', `The value of "${key}" must be yes or no.`, { key });
    seen[key] = value;
  }
  return seen;
}

/** Output lines, one per tool: '<key> | <yes|no|unknown> | <used for> | <fallback>'. At most 12. */
function rows(cat, state) {
  return rowsOf(cat).slice(0, MAX_ROWS).map((row) => `${row.key} | ${(state && state[row.key]) || 'unknown'} | ${row.use} | ${row.fallback}`);
}

// #endregion

module.exports = { detect, current, has, record, rows, seenOf, parsePairs, sessionKeys, scriptKeys, onPath, hasPlaywright, VALUES };
