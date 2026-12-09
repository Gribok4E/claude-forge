'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gitdir = require('./gitdir');

const FEATURE_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const RESERVED = new Set(['tickets', 'logs', 'cache', 'tmp', 'alive', 'registry', 'adopt', 'locks', 'approvals']);
const DOC_EXT = new Set(['.md', '.json', '.http', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.pdf']);
const UI_EXT = new Set(['.html', '.css', '.woff2', '.txt']);
const UI_SCRIPT = /(^|\/)ui\/(mock|kit\/runtime)\/[^/]+\.js$/;

function slash(p) {
  return p.replace(/\\/g, '/');
}

function nearestReal(p) {
  let current = path.resolve(p);
  const rest = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return rest.length > 0 ? path.join(real, ...rest.reverse()) : real;
    } catch (err) {
      const up = path.dirname(current);
      if (up === current) return path.resolve(p);
      rest.push(path.basename(current));
      current = up;
    }
  }
}

/** Control folder of a repo: <git common dir>/forge. */
function controlRootOf(repo) {
  return gitdir.controlRoot(repo);
}

/** All paths of one feature folder. */
function featurePaths(controlRoot, feature) {
  const dir = path.join(controlRoot, feature);
  return {
    dir,
    control: path.join(dir, 'control.json'),
    ledger: path.join(dir, 'ledger.jsonl'),
    lock: path.join(dir, 'lock'),
    approved: path.join(dir, 'approved'),
    evidence: path.join(dir, 'evidence'),
    held: path.join(dir, 'held'),
    logs: path.join(dir, 'logs'),
    baseline: path.join(dir, 'baseline.json'),
    created: path.join(dir, 'created.jsonl'),
  };
}

/** Personal folder: FORGE_HOME, else CLAUDE_CONFIG_DIR/forge, else <home>/.claude/forge. */
function personalRoot(env) {
  const vars = env || process.env;
  if (vars.FORGE_HOME) return path.resolve(vars.FORGE_HOME);
  if (vars.CLAUDE_CONFIG_DIR) return path.join(path.resolve(vars.CLAUDE_CONFIG_DIR), 'forge');
  return path.join(os.homedir(), '.claude', 'forge');
}

/** First 12 hex characters of the SHA-256 of the canonical git common dir. */
function repoHash(repo) {
  return crypto.createHash('sha256').update(canon(repo.commonDir), 'utf8').digest('hex').slice(0, 12);
}

/** Temp root of a repo: <os temp>/forge-<repo hash>. */
function tempRoot(repo) {
  return path.join(os.tmpdir(), 'forge-' + repoHash(repo));
}

/** Compare form of a path: real path of the nearest existing parent plus the rest, '/' separators, lower case. */
function canon(p, cwd) {
  const abs = path.resolve(cwd || process.cwd(), slash(String(p)));
  return slash(nearestReal(abs)).normalize('NFC').toLowerCase();
}

/** True when two paths name the same file or folder. */
function same(a, b) {
  return canon(a) === canon(b);
}

/** True when child is parent or lies under it. */
function isInside(child, parent) {
  const c = canon(child);
  const p = canon(parent).replace(/\/+$/, '');
  return c === p || c.startsWith(p + '/');
}

function onDisk(dir, name) {
  let entries;
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    return [];
  }
  const wanted = name.toLowerCase();
  const hits = entries.filter((entry) => entry.toLowerCase() === wanted);
  const exact = hits.indexOf(name);
  if (exact > 0) hits.unshift(hits.splice(exact, 1)[0]);
  return hits;
}

/** Repo-relative path with '/', spelled as on disk where it exists; null when abs is outside top. */
function toRel(top, abs) {
  const base = nearestReal(top);
  const target = nearestReal(path.resolve(base, abs));
  let rel = path.relative(base, target);
  if (rel !== '' && (rel.startsWith('..') || path.isAbsolute(rel))) {
    if (!isInside(target, base)) return null;
    rel = slash(canon(target).slice(canon(base).replace(/\/+$/, '').length + 1));
  }
  if (rel === '') return '';
  const out = [];
  let dir = base;
  for (const segment of slash(rel).split('/')) {
    const hit = dir === null ? [] : onDisk(dir, segment);
    const name = hit.length > 0 ? hit[0] : segment;
    out.push(name);
    dir = hit.length > 0 ? path.join(dir, name) : null;
  }
  return out.join('/');
}

/** A folder as it is spelled on disk: { rel, clash }. rel is null when it is missing. */
function findDir(top, relWanted) {
  const segments = slash(String(relWanted || '')).split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0 || segments.includes('..')) return { rel: null, clash: [] };
  const out = [];
  let clash = [];
  let dir = top;
  for (const segment of segments) {
    const hits = onDisk(dir, segment);
    if (hits.length === 0) return { rel: null, clash };
    if (hits.length > 1) clash = clash.concat(hits.map((name) => out.concat(name).join('/')));
    out.push(hits[0]);
    dir = path.join(dir, hits[0]);
  }
  let isDir = false;
  try {
    isDir = fs.statSync(dir).isDirectory();
  } catch (err) {
    isDir = false;
  }
  return { rel: isDir ? out.join('/') : null, clash };
}

/** True for a legal feature name that is not reserved. */
function validFeatureName(name) {
  return typeof name === 'string' && FEATURE_NAME.test(name) && !RESERVED.has(name);
}

/** Path class of a repo-relative path under the docs folder: 'doc', 'ui' or 'other'. Scripts are 'ui' only in ui/mock/ and ui/kit/runtime/. */
function docType(rel) {
  const clean = slash(String(rel)).toLowerCase();
  const ext = path.posix.extname(clean);
  if (DOC_EXT.has(ext)) return 'doc';
  if (UI_EXT.has(ext) && ('/' + clean).includes('/ui/')) return 'ui';
  if (ext === '.js' && UI_SCRIPT.test(clean)) return 'ui';
  return 'other';
}

module.exports = {
  controlRootOf, featurePaths, personalRoot, tempRoot, repoHash, canon, same, isInside, inside: isInside,
  toRel, findDir, validFeatureName, docType, RESERVED,
};
