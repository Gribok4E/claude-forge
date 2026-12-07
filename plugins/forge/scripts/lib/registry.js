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
    const parent = registry.branches[record.parent] && registry.branches[record.parent].kind !== 'child'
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

/** Is this checkout armed, and for which feature: { armed, ambiguous, feature, kind, state, via, branch, record, recordBranch }. */
function lookup(repo) {
  if (!repo) return none(null);
  const registry = read(gitdir.controlRoot(repo));
  let branch = effectiveBranch(repo);
  if (Object.keys(registry.branches).length === 0) return none(branch);
  if (branch === '.invalid') branch = gitBranch(repo);
  return resolve(registry, repo, branch);
}

module.exports = { read, write, lookup, effectiveBranch, mainBranchOf };
