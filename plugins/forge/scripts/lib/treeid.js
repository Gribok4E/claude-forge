'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { gitOk } = require('./git');

const ALWAYS_EXCLUDED = ['.claude/worktrees'];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function cleanExclude(exclude) {
  if (!Array.isArray(exclude)) throw fail('EEXCLUDE', 'exclude must be an array of repo-relative paths');
  return exclude.map((item) => {
    const raw = typeof item === 'string' ? item.replace(/\\/g, '/') : '';
    const rel = path.posix.normalize(raw).replace(/\/+$/, '');
    if (!raw || rel === '.' || rel.startsWith('../') || rel === '..' || path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
      throw fail('EEXCLUDE', `exclude path must be inside the repo: ${String(item)}`);
    }
    return rel;
  });
}

function updateIndex(top, env, flag, paths) {
  for (let i = 0; i < paths.length; i += 200) {
    gitOk(top, ['update-index', flag, '--', ...paths.slice(i, i + 200)], { env });
  }
}

/** Clears assume-unchanged and skip-worktree in the temp index, so "add -A" reads those files again. Skip-worktree stays on files missing on disk (sparse checkout). */
function clearHidingBits(top, env) {
  const assumed = [];
  const skipped = [];
  for (const entry of gitOk(top, ['ls-files', '-v', '-z'], { env }).split('\0')) {
    if (entry.length < 3) continue;
    const tag = entry[0];
    const rel = entry.slice(2);
    if (/[a-z]/.test(tag)) assumed.push(rel);
    if ((tag === 'S' || tag === 's') && fs.existsSync(path.join(top, ...rel.split('/')))) skipped.push(rel);
  }
  updateIndex(top, env, '--no-assume-unchanged', assumed);
  updateIndex(top, env, '--no-skip-worktree', skipped);
}

/** The git tree id of the working tree content (tracked and untracked, not ignored) without the paths in options.exclude and without .claude/worktrees. */
function codeTreeId(top, options = {}) {
  const always = ALWAYS_EXCLUDED.filter((rel) => fs.existsSync(path.join(top, ...rel.split('/'))));
  const exclude = [...new Set(cleanExclude(options.exclude || []).concat(always))];
  const realIndex = path.resolve(top, gitOk(top, ['rev-parse', '--git-path', 'index']));
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-index-'));
  const tempIndex = path.join(tempDir, 'index');
  // Every git call here must carry GIT_INDEX_FILE, or it writes the real index.
  const env = { GIT_INDEX_FILE: tempIndex, GIT_LITERAL_PATHSPECS: '1' };
  try {
    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tempIndex);
      clearHidingBits(top, env);
    }
    gitOk(top, ['add', '-A', '--', '.'], { env });
    if (exclude.length > 0) {
      gitOk(top, ['rm', '-r', '-q', '-f', '--cached', '--ignore-unmatch', '--', ...exclude], { env });
    }
    return gitOk(top, ['write-tree'], { env });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

module.exports = { codeTreeId, ALWAYS_EXCLUDED };
