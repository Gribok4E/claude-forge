'use strict';
const fs = require('node:fs');
const path = require('node:path');

const FILE = 'forge-task.json';
const AGENT_DIR = ['.claude', 'worktrees'];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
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

function isLinked(repo) {
  return Boolean(repo && repo.linked && typeof repo.gitDir === 'string' && typeof repo.commonDir === 'string');
}

/** Top folder of the main checkout: the parent of the git common dir. */
function mainTop(repo) {
  return path.dirname(repo.commonDir);
}

/** Folder that holds the agent worktrees of a repository: <main top>/.claude/worktrees. */
function agentRoot(repo) {
  return path.join(mainTop(repo), ...AGENT_DIR);
}

/** True when the checkout is a linked worktree under <main top>/.claude/worktrees/. */
function isAgentWorktree(repo) {
  if (!isLinked(repo) || typeof repo.top !== 'string') return false;
  const root = compareForm(agentRoot(repo)) + '/';
  return compareForm(repo.top).startsWith(root);
}

/** File of the worktree mark, or null for the main checkout. */
function markPath(repo) {
  return isLinked(repo) ? path.join(repo.gitDir, FILE) : null;
}

function isMark(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && typeof value.feature === 'string' && typeof value.base === 'string' && typeof value.branch === 'string';
}

/** The mark of a worktree; null for the main checkout, a missing file or broken JSON. */
function readMark(repo) {
  const file = markPath(repo);
  if (file === null) return null;
  try {
    const mark = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return isMark(mark) ? mark : null;
  } catch (err) {
    return null;
  }
}

/** Write the mark of a linked worktree and return it. Throws EWT_NOT_LINKED for the main checkout. */
function writeMark(repo, mark) {
  const file = markPath(repo);
  if (file === null) throw fail('EWT_NOT_LINKED', 'the main checkout has no worktree mark');
  if (!isMark(mark)) throw fail('EWT_BAD_MARK', 'a worktree mark needs feature, base and branch');
  const full = Object.assign({ v: 1 }, mark);
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(full) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
  return full;
}

/** Store the task of a marked worktree: the new mark, or null when there is no mark. */
function setTask(repo, task) {
  const mark = readMark(repo);
  if (mark === null) return null;
  return writeMark(repo, Object.assign({}, mark, { task }));
}

module.exports = { readMark, writeMark, setTask, isAgentWorktree, mainTop, agentRoot, markPath, FILE };
