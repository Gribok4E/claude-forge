'use strict';
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function cleanEnv(root) {
  const env = {};
  for (const key of Object.keys(process.env)) {
    if (!/^GIT_/i.test(key)) env[key] = process.env[key];
  }
  const home = path.join(root, 'home');
  return Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(root, 'xdg'),
  });
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Temp git repository that never reads the git config of the user: { top, root, git, write, read, commit, cleanup }. */
function makeRepo(options) {
  const opts = Object.assign({ files: null, commit: true, branch: 'main' }, options);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-repo-')));
  const top = path.join(root, 'repo');
  const hooks = path.join(root, 'hooks');
  for (const dir of [top, hooks, path.join(root, 'home'), path.join(root, 'xdg')]) fs.mkdirSync(dir);
  const env = cleanEnv(root);

  function git(args) {
    const list = Array.isArray(args) ? args : String(args).split(/\s+/).filter(Boolean);
    try {
      return execFileSync('git', list, {
        cwd: top,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        timeout: 60000,
      }).trim();
    } catch (cause) {
      const detail = String(cause.stderr || cause.message).trim();
      const err = new Error('git ' + list.join(' ') + ' failed: ' + detail);
      err.code = 'EGIT';
      err.status = cause.status;
      throw err;
    }
  }

  function write(relPath, content) {
    const file = path.join(top, relPath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  }

  function read(relPath) {
    return fs.readFileSync(path.join(top, relPath), 'utf8');
  }

  function commit(message) {
    git(['add', '-A']);
    git(['commit', '-q', '--allow-empty', '-m', message || 'commit']);
    return git(['rev-parse', 'HEAD']);
  }

  function cleanup() {
    let worktrees = [];
    try {
      worktrees = git(['worktree', 'list', '--porcelain']).split(/\r?\n/)
        .filter((line) => line.startsWith('worktree '))
        .map((line) => path.resolve(line.slice('worktree '.length)));
    } catch (err) {
      worktrees = [];
    }
    for (const dir of worktrees) {
      if (!isInside(root, dir)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  }

  try {
    git(['init', '-q']);
    git(['symbolic-ref', 'HEAD', 'refs/heads/' + opts.branch]);
    git(['config', 'user.name', 'Forge Test']);
    git(['config', 'user.email', 'forge-test@example.invalid']);
    git(['config', 'commit.gpgsign', 'false']);
    git(['config', 'core.hooksPath', hooks]);
    git(['config', 'core.autocrlf', 'false']);
    const names = Object.keys(opts.files || {});
    for (const name of names) write(name, opts.files[name]);
    if (names.length > 0 && opts.commit) commit('initial');
  } catch (err) {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
    throw err;
  }

  return { top, root, git, write, read, commit, cleanup };
}

module.exports = { makeRepo };
