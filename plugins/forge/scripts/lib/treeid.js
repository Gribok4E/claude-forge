'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { gitOk } = require('./git');

const ALWAYS_EXCLUDED = ['.claude/worktrees'];
const QUALITY_FILE = path.join(__dirname, '..', '..', 'rules', 'quality.json');

let codeMatch = null;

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

/**
 * True for a path inside an excluded folder (relative to that folder) that is still code: it matches codeGlobs of rules/quality.json
 * and is no document and no UI kit file (the same classes as the write gate).
 */
function codeInDocs(inside) {
  const rel = String(inside || '').replace(/\\/g, '/');
  if (rel === '') return false;
  if (codeMatch === null) codeMatch = require('./diff').anyGlob(JSON.parse(fs.readFileSync(QUALITY_FILE, 'utf8')).codeGlobs);
  if (!codeMatch(rel)) return false;
  const type = require('./paths').docType(rel);
  return !(type === 'doc' || (type === 'ui' && rel.toLowerCase().startsWith('ui/')));
}

/** The files of the temp index under the excluded paths, without the code files that codeInDocs keeps. ALWAYS_EXCLUDED keeps nothing. */
function droppedFiles(top, env, exclude) {
  const listed = gitOk(top, ['ls-files', '-z', '--', ...exclude], { env }).split('\0').filter(Boolean);
  return listed.filter((file) => {
    if (ALWAYS_EXCLUDED.some((rel) => file === rel || file.startsWith(rel + '/'))) return true;
    const dir = exclude.find((rel) => file.startsWith(rel + '/'));
    return dir === undefined || !codeInDocs(file.slice(dir.length + 1));
  });
}

function updateIndex(top, env, flag, paths) {
  for (let i = 0; i < paths.length; i += 200) {
    gitOk(top, ['update-index', flag, '--', ...paths.slice(i, i + 200)], { env });
  }
}

/** Gives the copied index the time of the real one, cut to the second. git reads a file again when it is not older than its index: a newer copy hides an edit of the same size made right after a commit. */
function keepIndexTime(realIndex, tempIndex) {
  const seconds = Math.floor(fs.statSync(realIndex).mtimeMs / 1000);
  fs.utimesSync(tempIndex, seconds, seconds);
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

/**
 * The git tree id of the working tree content (tracked and untracked, not ignored) without the paths in options.exclude and without .claude/worktrees.
 * @remarks A source file (codeInDocs) inside an excluded folder stays in the tree: code under the docs folder is code.
 */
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
      keepIndexTime(realIndex, tempIndex);
      clearHidingBits(top, env);
    }
    gitOk(top, ['add', '-A', '--', '.'], { env });
    const always = exclude.filter((rel) => ALWAYS_EXCLUDED.includes(rel));
    if (always.length > 0) gitOk(top, ['rm', '-r', '-q', '-f', '--cached', '--ignore-unmatch', '--', ...always], { env });
    const rest = exclude.filter((rel) => !ALWAYS_EXCLUDED.includes(rel));
    const dropped = rest.length > 0 ? droppedFiles(top, env, rest) : [];
    for (let i = 0; i < dropped.length; i += 200) {
      gitOk(top, ['rm', '-q', '-f', '--cached', '--ignore-unmatch', '--', ...dropped.slice(i, i + 200)], { env });
    }
    return gitOk(top, ['write-tree'], { env });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

module.exports = { codeTreeId, codeInDocs, ALWAYS_EXCLUDED };
