'use strict';
const fs = require('node:fs');
const path = require('node:path');

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

function realOrSame(p) {
  try {
    return fs.realpathSync(p);
  } catch (err) {
    return p;
  }
}

function existingDir(startPath) {
  let current = path.resolve(startPath);
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return fs.statSync(real).isDirectory() ? real : path.dirname(real);
    } catch (err) {
      const up = path.dirname(current);
      if (up === current) return null;
      current = up;
    }
  }
}

function parseHead(text) {
  const line = text.split(/\r?\n/)[0].trim();
  const ref = /^ref:\s*(.+)$/.exec(line);
  if (ref) {
    const name = ref[1].trim();
    const branch = name.startsWith('refs/heads/') ? name.slice('refs/heads/'.length) : null;
    return { branch, sha: null, detached: false };
  }
  if (/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(line)) return { branch: null, sha: line, detached: true };
  return null;
}

/**
 * The common dir of a git dir: the git dir itself for a main work tree, <common> for a linked git dir <common>/worktrees/<name>.
 * <remarks>The text of the commondir file is never used, only that it exists: a model can write it, and it would move the control folder to a copy it can write.</remarks>
 */
function commonOf(gitDir, linkedTree) {
  const parent = path.dirname(gitDir);
  const layout = linkedTree && path.basename(parent) === 'worktrees' && readText(path.join(gitDir, 'commondir')) !== null;
  return layout ? path.dirname(parent) : gitDir;
}

function describe(top, gitDirPath, linkedTree) {
  const gitDir = realOrSame(gitDirPath);
  const headText = readText(path.join(gitDir, 'HEAD'));
  const head = headText === null ? null : parseHead(headText);
  if (!head) return null;
  const commonDir = commonOf(gitDir, linkedTree);
  return { top, gitDir, commonDir, linked: commonDir !== gitDir, head };
}

function walk(startPath) {
  if (typeof startPath !== 'string' || startPath === '' || startPath.includes('\0')) return null;
  let dir = existingDir(startPath);
  while (dir) {
    const entry = path.join(dir, '.git');
    let stat = null;
    try {
      stat = fs.statSync(entry);
    } catch (err) {
      stat = null;
    }
    if (stat && stat.isDirectory()) {
      const repo = describe(dir, entry);
      if (repo) return repo;
    } else if (stat) {
      // A .git file that points nowhere is an error for git too: do not fall back to an outer repository.
      const match = /^gitdir:\s*(.+?)\s*$/m.exec(readText(entry) || '');
      return match ? describe(dir, path.resolve(dir, match[1]), true) : null;
    }
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

/** Git repository of a file or folder (it may not exist yet), found without a child process; null when there is none. */
function findRepo(startPath) {
  try {
    return walk(startPath);
  } catch (err) {
    return null;
  }
}

/** Control folder of forge: the same for the main work tree and every linked one. */
function controlRoot(repo) {
  return path.join(repo.commonDir, 'forge');
}

module.exports = { findRepo, controlRoot };
