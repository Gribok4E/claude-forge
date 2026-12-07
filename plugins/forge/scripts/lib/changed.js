'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { git } = require('./git');
const hash = require('./hash');
const paths = require('./paths');
const stateLib = require('./state');

const MAX_NAMES = 20;
const MAX_REPORTED = 500;
const GIT_TIMEOUT_MS = 5000;
const BUSY = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply'];
const AGENT_DIR = '.claude/worktrees/';
const FREE_KINDS = new Set(['program', 'quick']);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function relKey(rel) {
  return String(rel).replace(/\\/g, '/').replace(/\/+$/, '').normalize('NFC').toLowerCase();
}

function sha256(data) {
  return 'sha256:' + crypto.createHash('sha256').update(data).digest('hex');
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    return null;
  }
}

/** Hash of the bytes of a file: 'sha256:<hex>'; 'gone' when it cannot be read. */
function contentHash(file) {
  const content = readOrNull(file);
  return content === null ? 'gone' : sha256(content);
}

function fileOf(top, rel) {
  return path.join(top, ...rel.split('/'));
}

/** True when code was open at least once: the last document gate has an approval, or a task exists. */
function codeEverUnlocked(control) {
  const names = stateLib.gatesFor(control);
  if (names.length === 0) return true;
  const last = control.gates && control.gates[names[names.length - 1]];
  return Boolean(last && last.approved) || Object.keys(control.tasks || {}).length > 0;
}

function gitBusy(repo) {
  return BUSY.some((name) => fs.existsSync(path.join(repo.gitDir, name)));
}

/** Why the check does not run for this ctx, or null: 'no-feature', 'paused', 'not-armed', 'not-gated', 'plan-approved', 'git-busy'. */
function skipReason(ctx, control) {
  const record = control || (ctx.feature ? ctx.feature.control : null);
  if (!ctx.repo || !ctx.feature || !record) return 'no-feature';
  if (record.state === 'paused') return 'paused';
  if (record.damaged || record.state !== 'armed') return 'not-armed';
  if (FREE_KINDS.has(record.kind)) return 'not-gated';
  if (codeEverUnlocked(record)) return 'plan-approved';
  return gitBusy(ctx.repo) ? 'git-busy' : null;
}

function statusEntries(top) {
  const result = git(top, ['status', '--porcelain=v1', '-z', '-uall'], { timeoutMs: GIT_TIMEOUT_MS });
  if (result.code !== 0) throw fail('ECHANGED', 'git status failed: ' + String(result.stderr).trim());
  const parts = result.stdout.split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].length < 4) continue;
    const code = parts[i].slice(0, 2);
    entries.push({ code, path: parts[i].slice(3) });
    if (code.includes('R') || code.includes('C')) {
      i += 1;
      if (parts[i]) entries.push({ code, path: parts[i] });
    }
  }
  return entries;
}

function statOf(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${Math.round(stat.mtimeMs)}`;
  } catch (err) {
    return 'gone';
  }
}

/** The work tree now: { entries: [{ code, path }], statusHash }. One git process. Throws ECHANGED. */
function snapshot(ctx) {
  const entries = statusEntries(ctx.repo.top);
  const lines = entries.map((entry) => `${entry.code} ${entry.path} ${statOf(fileOf(ctx.repo.top, entry.path))}`);
  return { entries, statusHash: sha256(lines.join('\n')) };
}

function committedNames(top, base) {
  if (typeof base !== 'string' || !/^[0-9a-f]{7,64}$/.test(base)) return [];
  const result = git(top, ['diff', '--name-only', '-z', base, 'HEAD'], { timeoutMs: GIT_TIMEOUT_MS });
  return result.code === 0 ? result.stdout.split('\0').filter((name) => name !== '') : [];
}

/** True for a path the gate lets everyone write while code is locked: a document of the feature or the domain file. */
function isDocument(rel, control) {
  const key = relKey(rel);
  if (control.domainPath && key === relKey(control.domainPath)) return true;
  const docs = control.docsPath ? relKey(control.docsPath) : null;
  if (docs === null || !key.startsWith(docs + '/')) return false;
  const inside = key.slice(docs.length + 1);
  const type = paths.docType(inside);
  return type === 'doc' || (type === 'ui' && inside.startsWith('ui/'));
}

function sameAsIntake(rel, file, current, control) {
  const dirty = Array.isArray(control.dirtyAtIntake) ? control.dirtyAtIntake : [];
  if (!dirty.includes(rel)) return false;
  const known = control.extra && control.extra.dirtyHashes ? control.extra.dirtyHashes[rel] : undefined;
  if (typeof known !== 'string') return true;
  if (known === current) return true;
  const content = readOrNull(file);
  return content !== null && known === hash.docHash(content);
}

/**
 * The changed-files check: { skip, files: [rel], more, hashes: { rel: hash } }.
 * control and memory default to the record and the hook memory of ctx; snap is a result of snapshot().
 */
function check(ctx, control, memory, snap) {
  const record = control || (ctx.feature ? ctx.feature.control : null);
  const skip = skipReason(ctx, record);
  if (skip) return { skip, files: [], more: 0, hashes: {} };
  const top = ctx.repo.top;
  const seen = memory || require('./hookstate').read(ctx.feature.dir);
  const reported = seen.reported || {};
  const names = new Set((snap || snapshot(ctx)).entries.map((entry) => entry.path));
  for (const name of committedNames(top, record.base && record.base.sha)) names.add(name);
  const hashes = {};
  const files = [];
  for (const rel of Array.from(names).sort()) {
    if (isDocument(rel, record) || relKey(rel + '/').startsWith(AGENT_DIR)) continue;
    const file = fileOf(top, rel);
    const current = rel.endsWith('/') ? 'dir' : contentHash(file);
    if (sameAsIntake(rel, file, current, record)) continue;
    if (reported[rel] === current) continue;
    files.push(rel);
    hashes[rel] = current;
  }
  const listed = files.slice(0, MAX_NAMES);
  const kept = {};
  for (const rel of listed) kept[rel] = hashes[rel];
  return { skip: null, files: listed, more: files.length - listed.length, hashes: kept };
}

/** Put the listed files into the reported map of a hook memory object (path -> content hash). */
function remember(data, hashes) {
  for (const rel of Object.keys(hashes || {})) {
    delete data.reported[rel];
    data.reported[rel] = hashes[rel];
  }
  const keys = Object.keys(data.reported);
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_REPORTED))) delete data.reported[old];
}

/** Remember the listed files as reported in the hook memory of the feature. */
function mark(featureDir, result, now) {
  return require('./hookstate').update(featureDir, (data) => remember(data, result.hashes), now);
}

/** The text C-CHANGED for a result with files. */
function message(ctx, result) {
  const docs = ctx.feature && ctx.feature.docsRel ? ctx.feature.docsRel + '/' : 'the docs folder of the feature';
  const more = result.more > 0 ? ` and ${result.more} more` : '';
  return `forge: these files outside ${docs} changed while code is locked (before the first approval that unlocks code): ${result.files.join(', ')}${more}. Report them to the user in your reply. If your own last command created a file by mistake, say so. Leave every file as it is.`;
}

module.exports = { check, mark, remember, message, snapshot, skipReason, codeEverUnlocked, contentHash, isDocument, MAX_NAMES };
