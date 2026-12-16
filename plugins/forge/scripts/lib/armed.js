'use strict';
const gitdir = require('./gitdir');
const registry = require('./registry');

const AGENT_DIR = '/.claude/worktrees/';

function result(state, repo, extra) {
  return Object.assign({
    state,
    repo: repo || null,
    controlRoot: repo ? gitdir.controlRoot(repo) : null,
    record: null,
    ambiguous: false,
    error: null,
  }, extra);
}

function recordOf(found) {
  if (!found.record) return null;
  const child = found.via === 'task-branch' || (found.via === 'branch' && found.branch !== found.recordBranch);
  return Object.assign({}, found.record, {
    feature: found.feature,
    kind: found.kind,
    branch: found.recordBranch,
    via: found.via,
    role: child ? 'task' : null,
  });
}

function isAgentCheckout(repo) {
  return repo.linked && (repo.top.replace(/\\/g, '/') + '/').toLowerCase().includes(AGENT_DIR);
}

function armedMains(controlRoot) {
  const all = registry.read(controlRoot).branches;
  return Object.keys(all).filter((name) => all[name].state === 'armed' && (all[name].kind || 'feature') === 'feature');
}

function agentWithoutRecord(repo, controlRoot) {
  const names = armedMains(controlRoot);
  if (names.length === 0) return result('none', repo);
  if (names.length > 1) return result('unregistered', repo, { ambiguous: true });
  const record = registry.read(controlRoot).branches[names[0]];
  return result('unregistered', repo, {
    record: Object.assign({}, record, { kind: record.kind || 'feature', branch: names[0], via: 'agent-worktree', role: null }),
  });
}

function stateOf(found) {
  if (found.state === 'paused') return 'paused';
  return found.state === 'armed' || found.state === 'quick' ? 'armed' : 'none';
}

function classify(repo, controlRoot) {
  const found = registry.lookup(repo);
  const agentBranch = repo.linked && typeof found.branch === 'string' && found.branch.startsWith('worktree-agent-');
  if (found.moved) return result('armed', repo, { record: recordOf(found), moved: found.moved });
  if (found.via === 'agent-worktree' || (found.ambiguous && agentBranch)) {
    return result('unregistered', repo, { record: recordOf(found), ambiguous: found.ambiguous });
  }
  if (found.ambiguous) return result('armed', repo, { ambiguous: true });
  if (found.record) return result(stateOf(found), repo, { record: recordOf(found) });
  if (isAgentCheckout(repo)) return agentWithoutRecord(repo, controlRoot);
  return result('none', repo);
}

/** Armed state of the checkout of a path, with no git process: { state, repo, record, controlRoot, ambiguous, error }, plus moved when the control folder is not the pinned one. */
function check(startPath) {
  const repo = gitdir.findRepo(startPath);
  if (!repo) return result('none', null);
  const controlRoot = gitdir.controlRoot(repo);
  try {
    return classify(repo, controlRoot);
  } catch (err) {
    return result('broken', repo, { error: err && err.message ? err.message : String(err) });
  }
}

module.exports = { check };
