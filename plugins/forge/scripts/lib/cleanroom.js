'use strict';
const fs = require('node:fs');
const path = require('node:path');
const created = require('./created');
const git = require('./git');
const paths = require('./paths');
const treeid = require('./treeid');

const GIT_TIMEOUT_MS = 5 * 60 * 1000;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function worktrees(top) {
  const r = git.git(top, ['worktree', 'list', '--porcelain']);
  const out = [];
  let current = null;
  for (const line of r.code === 0 ? r.stdout.split(/\r?\n/) : []) {
    if (line.startsWith('worktree ')) {
      current = { dir: line.slice('worktree '.length), locked: false };
      out.push(current);
    } else if (current && /^locked( |$)/.test(line)) {
      current.locked = true;
    }
  }
  return out;
}

function known(top, dir) {
  return worktrees(top).find((item) => paths.same(item.dir, dir)) || null;
}

function removeDir(top, dir, worktree) {
  if (worktree) git.git(top, ['worktree', 'remove', '--force', dir], { timeoutMs: GIT_TIMEOUT_MS });
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  if (worktree) git.git(top, ['worktree', 'prune']);
}

function clearOld(top, dir) {
  const old = known(top, dir);
  if (old && old.locked) throw fail('EREFUSED', `the clean checkout ${dir} exists and is locked. Remove it with: git worktree unlock, then git worktree remove`);
  if (old || fs.existsSync(dir)) removeDir(top, dir, Boolean(old));
}

function submodulePaths(dir) {
  if (!fs.existsSync(path.join(dir, '.gitmodules'))) return [];
  const r = git.git(dir, ['config', '--file', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$']);
  const out = [];
  for (const line of r.code === 0 ? r.stdout.split(/\r?\n/) : []) {
    const m = /^submodule\.(.+)\.path (.+)$/.exec(line.trim());
    if (m) out.push({ name: m[1], path: m[2] });
  }
  return out;
}

/**
 * Check out the submodules of dir from the checked-out submodules of source, with the file protocol only: { code, stderr }.
 * A submodule that source does not hold keeps the URL of .gitmodules. A URL that is not a local path then fails, as forge never uses the network.
 */
function submodules(source, dir, depth) {
  const list = submodulePaths(dir);
  if (list.length === 0 || depth > 8) return { code: 0, stderr: '' };
  const urls = [];
  for (const item of list) {
    const local = path.join(source, ...item.path.split('/'));
    if (fs.existsSync(path.join(local, '.git'))) urls.push('-c', `submodule.${item.name}.url=${local}`);
  }
  const names = list.map((item) => item.path);
  const r = git.git(dir, ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', ...urls, 'submodule', 'update', '--init', '--quiet', '--', ...names], {
    timeoutMs: GIT_TIMEOUT_MS, env: { GIT_ALLOW_PROTOCOL: 'file' },
  });
  if (r.code !== 0) {
    const why = String(r.stderr || '').trim().split(/\r?\n/).pop() || `exit ${r.code}`;
    return { code: r.code || 1, stderr: `the clean clone has no submodules: ${names.join(', ')}: ${why}` };
  }
  for (const item of list) {
    const nested = submodules(path.join(source, ...item.path.split('/')), path.join(dir, ...item.path.split('/')), depth + 1);
    if (nested.code !== 0) return nested;
  }
  return { code: 0, stderr: '' };
}

/**
 * Make a detached checkout of commit in dir with a shared clone: { code, stderr }. Submodules are checked out too.
 * <remarks>It writes nothing under the .git folder of top, so it works when the sandbox denies .git/worktrees.</remarks>
 */
function cloneAt(top, dir, commit) {
  const cloned = git.localClone(top, dir, { shared: true, timeoutMs: GIT_TIMEOUT_MS });
  if (cloned.code !== 0) return cloned;
  const checked = git.git(dir, ['-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', commit], { timeoutMs: GIT_TIMEOUT_MS });
  if (checked.code !== 0) return checked;
  return submodules(top, dir, 0);
}

/**
 * A throwaway checkout of one commit: open(ctx, sha, { purpose }) -> { dir, sha, tree, close() }.
 * It is a detached shared clone in the temp folder of the repo, written to created.jsonl first. tree is its code tree id (the docs folder of the feature is left out, as in ctx.live.tree).
 * close() removes it and may be called twice. Throws EREFUSED when the folder is a locked worktree left by an older forge, ESHA for an unknown commit.
 */
function open(ctx, sha, options) {
  if (!ctx || !ctx.repo) throw fail('EREPO', 'not inside a git repository');
  const top = ctx.repo.top;
  const full = git.git(top, ['rev-parse', '--verify', '--quiet', `${String(sha)}^{commit}`]);
  if (full.code !== 0) throw fail('ESHA', `unknown commit "${sha}"`);
  const commit = full.stdout.trim();
  const purpose = String((options && options.purpose) || 'final').toLowerCase().replace(/[^a-z0-9-]+/g, '-') || 'final';
  const dir = path.join(ctx.tempRoot, `${purpose}-${commit.slice(0, 7)}`);
  clearOld(top, dir);
  const entry = created.add(ctx, { kind: 'worktree', path: dir, scope: 'run', meta: { purpose, sha: commit } });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const added = cloneAt(top, dir, commit);
  if (added.code !== 0) {
    removeDir(top, dir, false);
    created.markRemoved(ctx, entry.id, { how: 'failed' });
    throw fail('EGIT', `git clone failed: ${added.stderr.trim().split(/\r?\n/).pop()}`);
  }
  const docsRel = ctx.feature && ctx.feature.docsRel ? ctx.feature.docsRel : null;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    removeDir(top, dir, false);
    created.markRemoved(ctx, entry.id, { how: 'cleanroom' });
  }
  try {
    const tree = treeid.codeTreeId(dir, { exclude: docsRel && fs.existsSync(path.join(dir, ...docsRel.split('/'))) ? [docsRel] : [] });
    return { dir, sha: commit, tree, close };
  } catch (err) {
    close();
    throw err;
  }
}

module.exports = { open, cloneAt };
