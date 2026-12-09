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

function appendRow(controlRoot, row) {
  const file = fileOf(controlRoot);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
}

function validInfo(info) {
  return Boolean(info) && typeof info.feature === 'string' && typeof info.branch === 'string' && info.branch !== '' && STATES.has(info.state);
}

/** True when an armed ledger with another line 1 follows a done row: the feature name is used again after finish. */
function newEpoch(last, state, armed) {
  return Boolean(last) && last.state === 'done' && state === 'armed' && Boolean(last.identity) && typeof armed === 'string' && armed !== last.identity.armed;
}

function epochRow(info, extra) {
  const row = { v: 1, feature: info.feature, branch: info.branch, state: info.state, home: info.home || null, t: new Date().toISOString() };
  if (info.identity) row.identity = info.identity;
  return Object.assign(row, extra);
}

/**
 * Record the state of a feature in the protected store; writes only when it changed: true when written.
 * The branch of the first row stays: a later info.branch is ignored, only move changes it. info.identity ({ kind, docsPath, domainPath, armed }) is kept from the first row that has one.
 * A new epoch starts when an armed feature with a new ledger follows a done row: the row then takes the branch and identity of info.
 * <remarks>Only hook code may call it: under the sandbox a Bash call throws EPERM here.</remarks>
 */
function note(controlRoot, info) {
  if (!validInfo(info)) return false;
  const last = latest(controlRoot).get(info.feature);
  if (newEpoch(last, info.state, info.identity && info.identity.armed)) {
    appendRow(controlRoot, epochRow(info, { epoch: true }));
    return true;
  }
  const identity = last && last.identity ? last.identity : info.identity || null;
  if (last && last.state === info.state && (last.identity || !identity)) return false;
  const row = { v: 1, feature: info.feature, branch: last ? last.branch : info.branch, state: info.state, home: (last && last.home) || info.home || null, t: new Date().toISOString() };
  if (identity) row.identity = identity;
  appendRow(controlRoot, row);
  return true;
}

/**
 * Start a new identity of a feature: a row with the branch, state and identity of info that replaces the stored ones: true when written.
 * <remarks>Only the typed /forge:adopt calls it (feature.adopted is typed only), when it replaces a damaged or lost ledger.</remarks>
 */
function rearm(controlRoot, info) {
  if (!validInfo(info) || !info.identity) return false;
  const last = latest(controlRoot).get(info.feature);
  const same = last && last.branch === info.branch && last.state === info.state && last.identity && JSON.stringify(last.identity) === JSON.stringify(info.identity);
  if (same) return false;
  appendRow(controlRoot, epochRow(info, { rearmed: true }));
  return true;
}

/** Like rearm, but a failure (a sandboxed Bash call) returns false. */
function tryRearm(controlRoot, info) {
  try {
    return rearm(controlRoot, info);
  } catch (err) {
    return false;
  }
}

/**
 * Move the protected branch of a feature from one branch to another: true when written.
 * <remarks>Only hook code calls it for a move the user typed (/forge:start), or a call outside the sandbox. Under the sandbox a Bash call throws EPERM here.</remarks>
 */
function move(controlRoot, feature, from, to) {
  if (typeof to !== 'string' || to === '' || to === from) return false;
  const last = latest(controlRoot).get(feature);
  if (!last || last.branch !== from) return false;
  const row = { v: 1, feature, branch: to, state: last.state, home: last.home || null, t: new Date().toISOString(), moved: from };
  if (last.identity) row.identity = last.identity;
  appendRow(controlRoot, row);
  return true;
}

/** Like move, but a failure (a sandboxed Bash call) returns false. */
function tryMove(controlRoot, feature, from, to) {
  try {
    return move(controlRoot, feature, from, to);
  } catch (err) {
    return false;
  }
}

/**
 * The move that /forge:start without text makes in this checkout, done in the protected store: { feature, from, to } or null.
 * The same rule as the K07 check, but on protected rows: an armed feature whose home is this main checkout and whose branch is gone
 * (or, when none is gone, the one branch at the same commit) moves to the current branch, if no feature holds that branch.
 * <remarks>Only the PreSkillShellCommand hook calls it, when the user typed /forge:start.</remarks>
 */
function moveForStart(repo) {
  if (!repo || repo.linked) return null;
  const registry = require('./registry');
  const live = require('./live');
  const paths = require('./paths');
  const branch = registry.effectiveBranch(repo);
  if (typeof branch !== 'string' || branch === '' || branch === '.invalid' || registry.lookup(repo).armed) return null;
  const controlRoot = require('./gitdir').controlRoot(repo);
  const head = live.head(repo);
  const all = [];
  for (const row of latest(controlRoot).values()) {
    if (row.state !== 'armed' || row.branch === branch || typeof row.home !== 'string' || !paths.same(row.home, repo.top)) continue;
    if (row.identity && row.identity.kind && row.identity.kind !== 'feature') continue;
    const sha = live.refSha(repo, 'refs/heads/' + row.branch);
    all.push({ row, refGone: sha === null, sameHead: sha !== null && sha === head });
  }
  const gone = all.filter((item) => item.refGone);
  const same = all.filter((item) => item.sameHead);
  const pick = gone.length === 1 ? gone[0] : gone.length === 0 && same.length === 1 ? same[0] : null;
  if (!pick || !move(controlRoot, pick.row.feature, pick.row.branch, branch)) return null;
  return { feature: pick.row.feature, from: pick.row.branch, to: branch };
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

/** The first field where the fold of a feature differs from its protected row (branch, then the identity), or null. */
function disagrees(controlRoot, feature, record) {
  const last = latest(controlRoot).get(feature);
  if (!last) return null;
  if (record && newEpoch(last, record.state, identityOf(controlRoot, feature, record).armed)) return null;
  if (record && typeof record.branch === 'string' && record.branch !== last.branch) return 'branch';
  if (!last.identity) return null;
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

module.exports = { note, tryNote, rearm, tryRearm, move, tryMove, moveForStart, latest, lost, lostOn, armedOn, identityOf, disagrees, FILE };
