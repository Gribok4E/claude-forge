'use strict';
const fs = require('node:fs');
const path = require('node:path');
const gitdir = require('./gitdir');
const { readJson, writeJsonAtomic } = require('./jsonfile');

const FILE = 'registry.json';
const NOT_ARMED_KINDS = new Set(['program', 'quick']);

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readLine(file) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/)[0].trim();
  } catch (err) {
    return '';
  }
}

function compareForm(p) {
  let real = p;
  try {
    real = fs.realpathSync(p);
  } catch (err) {
    real = path.resolve(p);
  }
  return real.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** The record of a branch, or undefined; never an inherited property (branch "constructor", "__proto__"). */
function row(registry, name) {
  return typeof name === 'string' && Object.prototype.hasOwnProperty.call(registry.branches, name) ? registry.branches[name] : undefined;
}

/** Set the record of a branch as an own property, also for the name "__proto__". */
function setRow(registry, name, value) {
  Object.defineProperty(registry.branches, name, { value, enumerable: true, writable: true, configurable: true });
}

/** The registry object; { v: 1, branches: {} } when the file is missing; throws EDAMAGED. */
function read(controlRoot) {
  const data = readJson(path.join(controlRoot, FILE));
  if (data === null) return { v: 1, branches: {} };
  if (!isObject(data) || !isObject(data.branches)) throw fail('EDAMAGED', `${FILE} has no "branches" object`);
  for (const name of Object.keys(data.branches)) {
    const record = data.branches[name];
    if (!isObject(record) || typeof record.feature !== 'string') throw fail('EDAMAGED', `${FILE}: the record of "${name}" is broken`);
  }
  return data;
}

/** Run fn(registry) under the registry lock and write the result; fn returns false to skip the write. */
function write(controlRoot, fn) {
  const { withLockSync } = require('./lock');
  fs.mkdirSync(controlRoot, { recursive: true, mode: 0o700 });
  return withLockSync(path.join(controlRoot, 'registry.lock'), () => {
    const registry = read(controlRoot);
    if (fn(registry) !== false) writeJsonAtomic(path.join(controlRoot, FILE), registry);
    return registry;
  }, { timeoutMs: 5000, staleMs: 30000 });
}

function rank(row) {
  if (row.kind === 'quick') return 0;
  return row.state === 'armed' ? 2 : 1;
}

function rowsFromLedgers(controlRoot, since) {
  const control = require('./control');
  const { validFeatureName } = require('./paths');
  const branches = {};
  const skipped = [];
  let names = [];
  try {
    names = fs.readdirSync(controlRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch (err) {
    names = [];
  }
  for (const name of names) {
    if (!validFeatureName(name) || !fs.existsSync(path.join(controlRoot, name, 'ledger.jsonl'))) continue;
    let c = null;
    try {
      c = control.load(path.join(controlRoot, name));
    } catch (err) {
      c = null;
    }
    if (!c || c.feature !== name || typeof c.branch !== 'string' || c.branch === '') {
      skipped.push(name);
      continue;
    }
    const kind = c.kind || 'feature';
    const record = { feature: name, kind, state: c.state || (kind === 'quick' ? 'quick' : 'armed'), home: c.home || null, since };
    const taken = Object.prototype.hasOwnProperty.call(branches, c.branch) ? branches[c.branch] : undefined;
    if (taken && rank(taken) >= rank(record)) skipped.push(name);
    else {
      if (taken) skipped.push(taken.feature);
      Object.defineProperty(branches, c.branch, { value: record, enumerable: true, writable: true, configurable: true });
    }
  }
  return { branches, skipped };
}

/**
 * Rebuild a damaged registry.json from the ledgers of the feature folders: { rebuilt, branches, skipped, kept }.
 * <remarks>A registry that reads is not changed. The damaged file is kept as registry.damaged-<time>.json. Rows of kind child are not restored. A feature with a damaged ledger keeps its row, so its branch stays locked.</remarks>
 */
function rebuild(controlRoot, now) {
  const { withLockSync } = require('./lock');
  const file = path.join(controlRoot, FILE);
  const at = now instanceof Date ? now : new Date();
  return withLockSync(path.join(controlRoot, 'registry.lock'), () => {
    try {
      read(controlRoot);
      return { rebuilt: false, branches: {}, skipped: [], kept: null };
    } catch (err) {
      if (err.code !== 'EDAMAGED') throw err;
    }
    const found = rowsFromLedgers(controlRoot, at.toISOString());
    const kept = path.join(controlRoot, `registry.damaged-${at.getTime()}.json`);
    fs.renameSync(file, kept);
    writeJsonAtomic(file, { v: 1, branches: found.branches });
    return { rebuilt: true, branches: found.branches, skipped: found.skipped, kept };
  }, { timeoutMs: 5000, staleMs: 30000 });
}

/** Branch of a checkout; during a rebase or bisect the name of the branch that is worked on; null when there is none. */
function effectiveBranch(repo) {
  if (!repo || !repo.head) return null;
  if (repo.head.branch) return repo.head.branch;
  if (!repo.head.detached) return null;
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const head = readLine(path.join(repo.gitDir, name, 'head-name'));
    if (head.startsWith('refs/heads/')) return head.slice('refs/heads/'.length);
  }
  const bisect = readLine(path.join(repo.gitDir, 'BISECT_START'));
  if (bisect !== '' && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(bisect)) return bisect;
  return null;
}

function gitBranch(repo) {
  const { currentBranch } = require('./git');
  return currentBranch(repo.top);
}

function mainBranchOf(registry, feature) {
  return Object.keys(registry.branches).find((name) => {
    const record = registry.branches[name];
    return record.feature === feature && record.kind !== 'child';
  }) || null;
}

function armedFeatures(registry) {
  return Object.keys(registry.branches).filter((name) => {
    const record = registry.branches[name];
    return record.state === 'armed' && (record.kind || 'feature') === 'feature';
  });
}

function none(branch) {
  return { armed: false, ambiguous: false, feature: null, kind: null, state: null, via: null, branch, record: null, recordBranch: null };
}

function found(registry, recordBranch, via, branch) {
  const record = registry.branches[recordBranch];
  const kind = record.kind || 'feature';
  return {
    armed: record.state === 'armed' && !NOT_ARMED_KINDS.has(kind),
    ambiguous: false,
    feature: record.feature,
    kind,
    state: record.state || null,
    via,
    branch,
    record,
    recordBranch,
  };
}

function ambiguous(registry, names, branch) {
  const result = none(branch);
  result.armed = true;
  result.ambiguous = true;
  result.candidates = names.map((name) => registry.branches[name].feature);
  return result;
}

function oneOf(registry, names, via, branch) {
  if (names.length === 0) return none(branch);
  if (names.length === 1) return found(registry, names[0], via, branch);
  return ambiguous(registry, names, branch);
}

function resolve(registry, repo, branch) {
  if (branch !== null && Object.prototype.hasOwnProperty.call(registry.branches, branch)) {
    const record = registry.branches[branch];
    if (record.kind !== 'child') return found(registry, branch, 'branch', branch);
    const parent = row(registry, record.parent) && row(registry, record.parent).kind !== 'child'
      ? record.parent
      : mainBranchOf(registry, record.feature);
    return found(registry, parent || branch, 'branch', branch);
  }
  const task = branch === null ? null : /^forge\/([^/]+)\/./.exec(branch);
  if (task) {
    const main = mainBranchOf(registry, task[1]);
    if (main) return found(registry, main, 'task-branch', branch);
  }
  if (repo.linked && branch !== null && branch.startsWith('worktree-agent-')) {
    return oneOf(registry, armedFeatures(registry), 'agent-worktree', branch);
  }
  if (branch === null && repo.head.detached) {
    const here = compareForm(repo.top);
    const atHome = armedFeatures(registry).filter((name) => {
      const home = registry.branches[name].home;
      return typeof home === 'string' && compareForm(home) === here;
    });
    return oneOf(registry, atHome, 'home-detached', branch);
  }
  return none(branch);
}

/** The fresh fold of a feature folder, or null when its ledger is missing or has no state. */
function foldOf(controlRoot, feature) {
  const { validFeatureName } = require('./paths');
  if (!validFeatureName(feature)) return null;
  const dir = path.join(controlRoot, feature);
  if (!fs.existsSync(path.join(dir, 'ledger.jsonl'))) return null;
  const c = require('./control').load(dir, { fresh: true });
  return typeof c.state === 'string' ? c : null;
}

function withTruth(result, c) {
  const kind = c.kind || 'feature';
  const record = Object.assign({}, result.record, { state: c.state, kind });
  return Object.assign(result, { armed: c.state === 'armed' && !NOT_ARMED_KINDS.has(kind), kind, state: c.state, record });
}

function featureDirs(controlRoot) {
  const { validFeatureName } = require('./paths');
  try {
    return fs.readdirSync(controlRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && validFeatureName(entry.name) && fs.existsSync(path.join(controlRoot, entry.name, 'ledger.jsonl')))
      .map((entry) => entry.name).sort();
  } catch (err) {
    return [];
  }
}

/** A copy of the registry with the state of each row from the fresh fold, plus the rows of ledgers that have none: for the lookups that look at every armed feature. */
function withLedgerStates(controlRoot, registry) {
  const copy = { v: 1, branches: {} };
  for (const name of Object.keys(registry.branches)) {
    const record = registry.branches[name];
    const c = record.kind === 'child' ? null : foldOf(controlRoot, record.feature);
    setRow(copy, name, c ? Object.assign({}, record, { state: c.state, kind: c.kind || 'feature' }) : record);
  }
  const known = new Set(Object.values(copy.branches).map((record) => record.feature));
  const found = rowsFromLedgers(controlRoot, null).branches;
  for (const name of Object.keys(found)) {
    if (!known.has(found[name].feature) && !Object.prototype.hasOwnProperty.call(copy.branches, name)) setRow(copy, name, found[name]);
  }
  return copy;
}

/** Armed features whose ledger names this branch, for a registry row that a model removed or changed. */
function armedFromLedgers(controlRoot, branch, skip) {
  const needles = [`"branch":${JSON.stringify(branch)}`, `"to":${JSON.stringify(branch)}`];
  const rows = [];
  for (const name of featureDirs(controlRoot)) {
    if (name === skip) continue;
    let text = '';
    try {
      text = fs.readFileSync(path.join(controlRoot, name, 'ledger.jsonl'), 'utf8');
    } catch (err) {
      continue;
    }
    if (!needles.some((needle) => text.includes(needle))) continue;
    const c = foldOf(controlRoot, name);
    if (c && c.branch === branch && c.state === 'armed' && (c.kind || 'feature') === 'feature') {
      rows.push({ feature: name, kind: 'feature', state: 'armed', home: c.home || null });
    }
  }
  return rows;
}

/**
 * Is this checkout armed, and for which feature: { armed, ambiguous, feature, kind, state, via, branch, record, recordBranch }.
 * <remarks>registry.json is not protected. The state and kind come from the fresh fold of the ledger and the seals. A branch with no armed row is checked against the ledgers too. A feature whose folder is gone but that the protected store holds as armed gives missing: true.
 * A control folder that is not the pinned one gives armed and moved: { pinned, now }. personal is the personal folder with the pins.</remarks>
 */
function lookup(repo, personal) {
  if (!repo) return none(null);
  const found = lookupHere(repo);
  const pin = require('./pins').broken(repo, found, personal);
  if (!pin) return found;
  const feature = found.feature || pin.feature;
  const record = Object.assign({ feature, home: pin.home }, found.record, { kind: 'feature', state: 'armed' });
  return Object.assign({}, found, {
    armed: true, ambiguous: false, feature, kind: 'feature', state: 'armed', via: found.via || 'pinned', record,
    recordBranch: found.recordBranch || found.branch, moved: { pinned: pin.pinned, now: pin.now, empty: pin.empty },
  });
}

function lookupHere(repo) {
  const controlRoot = gitdir.controlRoot(repo);
  const registry = read(controlRoot);
  let branch = effectiveBranch(repo);
  const guarded = fs.existsSync(path.join(controlRoot, 'approvals'));
  if (!guarded && Object.keys(registry.branches).length === 0 && featureDirs(controlRoot).length === 0) return none(branch);
  if (branch === '.invalid') branch = gitBranch(repo);
  const result = lookupIn(controlRoot, registry, repo, branch);
  return guarded ? withForged(controlRoot, repo, branch, withLost(controlRoot, repo, branch, result)) : result;
}

/**
 * A feature the protected store holds as armed on this branch, whose ledger no longer arms it here (other branch, kind, state), stays locked:
 * via 'protected', forged: true.
 * <remarks>A typed pause or finish updates the protected row at once, so only an unsealed change of the ledger or the registry gets here.</remarks>
 */
function withForged(controlRoot, repo, branch, result) {
  if (result.armed) return result;
  const agent = Boolean(repo.linked) && typeof branch === 'string' && branch.startsWith('worktree-agent-');
  const rows = require('./protected-feature').armedOn(controlRoot, branch, agent);
  if (rows.length === 0) return result;
  const fake = { v: 1, branches: {} };
  rows.forEach((item, i) => setRow(fake, i === 0 ? item.branch : `${item.branch}#${i}`, { feature: item.feature, kind: 'feature', state: 'armed', home: item.home }));
  const out = oneOf(fake, Object.keys(fake.branches), 'protected', branch);
  if (!out.ambiguous) out.forged = true;
  return out;
}

function lookupIn(controlRoot, registry, repo, branch) {
  const empty = Object.keys(registry.branches).length === 0;
  if (empty && featureDirs(controlRoot).length === 0) return none(branch);
  const wide = (repo.linked && typeof branch === 'string' && branch.startsWith('worktree-agent-')) || (branch === null && repo.head.detached);
  const result = wide ? resolve(withLedgerStates(controlRoot, registry), repo, branch) : empty ? none(branch) : resolve(registry, repo, branch);
  if (result.record) {
    const c = foldOf(controlRoot, result.feature);
    if (c) withTruth(result, c);
  }
  if (result.armed || branch === null) return result;
  const rows = armedFromLedgers(controlRoot, branch, result.feature);
  if (rows.length === 0) return result;
  const fake = { v: 1, branches: {} };
  rows.forEach((item, i) => setRow(fake, i === 0 ? branch : `${branch}#${i}`, item));
  return oneOf(fake, Object.keys(fake.branches), 'ledger', branch);
}

/** A feature the protected store holds as armed on this branch, whose ledger is gone, keeps the branch locked: via 'protected', missing: true. */
function withLost(controlRoot, repo, branch, result) {
  const agent = Boolean(repo.linked) && typeof branch === 'string' && branch.startsWith('worktree-agent-');
  const rows = require('./protected-feature').lostOn(controlRoot, branch, agent);
  if (rows.length === 0 || (result.armed && !rows.some((item) => item.feature === result.feature))) return result;
  const fake = { v: 1, branches: {} };
  rows.forEach((item, i) => setRow(fake, i === 0 ? item.branch : `${item.branch}#${i}`, { feature: item.feature, kind: 'feature', state: 'armed', home: item.home }));
  const names = Object.keys(fake.branches);
  const out = oneOf(fake, names, 'protected', branch);
  if (!out.ambiguous) out.missing = true;
  return out;
}

module.exports = { read, write, rebuild, lookup, effectiveBranch, mainBranchOf, row, setRow };
