'use strict';
const fs = require('node:fs');
const path = require('node:path');

const FILE = '_features.jsonl';
const STATES = new Set(['armed', 'paused', 'done']);

function fileOf(controlRoot) {
  return path.join(controlRoot, 'approvals', FILE);
}

function rows(controlRoot) {
  let text;
  try {
    text = fs.readFileSync(fileOf(controlRoot), 'utf8');
  } catch (err) {
    return [];
  }
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    try {
      const row = JSON.parse(line);
      if (row && row.v === 1 && typeof row.feature === 'string' && typeof row.branch === 'string' && STATES.has(row.state)) out.push(row);
    } catch (err) {
      continue;
    }
  }
  return out;
}

/** The last protected record of each feature: feature -> { feature, branch, state, home }. */
function latest(controlRoot) {
  const map = new Map();
  for (const row of rows(controlRoot)) map.set(row.feature, row);
  return map;
}

/**
 * Record the branch and state of a feature in the protected store; writes only when they changed: true when written.
 * info.identity ({ kind, docsPath, domainPath, armed }) is kept from the first row that has one; a later value is ignored.
 * <remarks>Only hook code may call it: under the sandbox a Bash call throws EPERM here.</remarks>
 */
function note(controlRoot, info) {
  if (!info || typeof info.feature !== 'string' || typeof info.branch !== 'string' || info.branch === '' || !STATES.has(info.state)) return false;
  const last = latest(controlRoot).get(info.feature);
  const identity = last && last.identity ? last.identity : info.identity || null;
  if (last && last.branch === info.branch && last.state === info.state && (last.identity || !identity)) return false;
  const file = fileOf(controlRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const row = { v: 1, feature: info.feature, branch: info.branch, state: info.state, home: info.home || null, t: new Date().toISOString() };
  if (identity) row.identity = identity;
  fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
  return true;
}

/** The identity of a feature that never changes after intake: { kind, docsPath, domainPath, armed }. armed is the sha256 of line 1 of the ledger. */
function identityOf(controlRoot, feature, record) {
  let first = '';
  try {
    first = fs.readFileSync(path.join(controlRoot, feature, 'ledger.jsonl'), 'utf8').split(/\r?\n/)[0];
  } catch (err) {
    first = '';
  }
  const armed = 'sha256:' + require('node:crypto').createHash('sha256').update(first, 'utf8').digest('hex');
  return { kind: (record && record.kind) || 'feature', docsPath: (record && record.docsPath) || null, domainPath: (record && record.domainPath) || null, armed };
}

/** The first field where the fold of a feature differs from the identity in the protected store, or null. */
function disagrees(controlRoot, feature, record) {
  const last = latest(controlRoot).get(feature);
  if (!last || !last.identity) return null;
  const now = identityOf(controlRoot, feature, record);
  return ['kind', 'docsPath', 'domainPath', 'armed'].find((key) => last.identity[key] !== now[key]) || null;
}

/**
 * Features the protected store holds as armed on this branch (its own branch, a task branch, or any for an agent worktree) whose ledger exists:
 * [{ feature, branch, home }].
 */
function armedOn(controlRoot, branch, agentWorktree) {
  if (typeof branch !== 'string' || branch === '') return [];
  const out = [];
  for (const row of latest(controlRoot).values()) {
    if (row.state !== 'armed' || ledgerGone(controlRoot, row.feature)) continue;
    if (agentWorktree || row.branch === branch || branch.startsWith(`forge/${row.feature}/`)) out.push({ feature: row.feature, branch: row.branch, home: row.home || null });
  }
  return out.sort((a, b) => a.feature.localeCompare(b.feature));
}

/** Like note, but a failure (a sandboxed Bash call) returns false. */
function tryNote(controlRoot, info) {
  try {
    return note(controlRoot, info);
  } catch (err) {
    return false;
  }
}

function ledgerGone(controlRoot, feature) {
  try {
    return fs.statSync(path.join(controlRoot, feature, 'ledger.jsonl')).size === 0;
  } catch (err) {
    return true;
  }
}

/** Features the protected store holds as armed whose ledger is missing or empty: [{ feature, branch, home }]. */
function lost(controlRoot) {
  const out = [];
  for (const row of latest(controlRoot).values()) {
    if (row.state === 'armed' && ledgerGone(controlRoot, row.feature)) out.push({ feature: row.feature, branch: row.branch, home: row.home || null });
  }
  return out.sort((a, b) => a.feature.localeCompare(b.feature));
}

/** Lost features that hold this branch: its own branch, a task branch forge/<feature>/..., or any for an agent worktree. */
function lostOn(controlRoot, branch, agentWorktree) {
  if (typeof branch !== 'string' || branch === '') return [];
  return lost(controlRoot).filter((row) => agentWorktree || row.branch === branch || branch.startsWith(`forge/${row.feature}/`));
}

module.exports = { note, tryNote, latest, lost, lostOn, armedOn, identityOf, disagrees, FILE };
