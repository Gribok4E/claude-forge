'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { run } = require('./proc');

const NETWORK = new Set(['fetch', 'pull', 'push', 'clone']);
const OPTIONS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env', '--attr-source']);

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

function subcommand(args) {
  for (let i = 0; i < args.length; i += 1) {
    const arg = String(args[i]);
    if (!arg.startsWith('-')) return arg;
    if (OPTIONS_WITH_VALUE.has(arg)) i += 1;
  }
  return null;
}

/** Run git in a repo: git(top, args, { input, env, timeoutMs }) -> { code, stdout, stderr }. Refuses fetch, pull, push and clone. */
function git(top, args, options = {}) {
  const name = subcommand(args);
  if (NETWORK.has(name)) throw fail('EGITNET', `git ${name} is refused: forge never uses the network and never pushes`);
  const r = run('git', ['--no-optional-locks', '-C', top, ...args], {
    input: options.input,
    timeoutMs: options.timeoutMs || 60000,
    env: { ...options.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
  });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Clone a local repository into a new folder, with every protocol but "file" refused: localClone(from, to, { timeoutMs, shared }) -> { code, stdout, stderr }.
 * With shared: a clone without a checkout that borrows the objects of the source; it writes nothing into the source.
 */
function localClone(from, to, options = {}) {
  if (typeof from !== 'string' || typeof to !== 'string' || from === '' || to === '') throw fail('ECLONE', 'localClone needs a source and a target folder');
  const source = path.resolve(from);
  const target = path.resolve(to);
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) throw fail('ECLONE', 'the clone source is not a local folder');
  if (fs.existsSync(target) && fs.readdirSync(target).length > 0) throw fail('ECLONE', 'the clone target exists and is not empty');
  const how = options.shared ? ['--shared', '--no-checkout'] : ['--no-hardlinks'];
  const args = ['-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always', 'clone', '--quiet', ...how, '--', source, target];
  const r = run('git', args, {
    timeoutMs: options.timeoutMs || 120000,
    env: { GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' },
  });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Copy the objects of one revision of a local repository into top, with every protocol but "file" refused: localFetch(top, from, rev) -> { code, stdout, stderr }.
 * It writes no ref and no FETCH_HEAD.
 */
function localFetch(top, from, rev, options = {}) {
  if (typeof from !== 'string' || from === '' || typeof rev !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z/._-]*$/.test(rev)) throw fail('ECLONE', 'localFetch needs a source folder and a revision');
  const source = path.resolve(from);
  if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) throw fail('ECLONE', 'the fetch source is not a local folder');
  const args = ['--no-optional-locks', '-C', top, '-c', 'protocol.allow=never', '-c', 'protocol.file.allow=always',
    'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--', source, rev];
  const r = run('git', args, {
    timeoutMs: options.timeoutMs || 120000,
    env: { GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' },
  });
  return { code: r.code, stdout: r.stdout, stderr: r.stderr };
}

function gitError(args, r) {
  const message = `git ${args.join(' ')} failed (exit ${r.code}): ${r.stderr.trim()}`;
  return fail('EGIT', message, { exitCode: r.code, stderr: r.stderr });
}

/** Like git, but returns trimmed stdout and throws EGIT on a non-zero exit. */
function gitOk(top, args, options) {
  const r = git(top, args, options);
  if (r.code !== 0) throw gitError(args, r);
  return r.stdout.trim();
}

function oneOrNone(top, args) {
  const r = git(top, args);
  if (r.code === 0) return r.stdout.trim();
  if (r.code === 1) return null;
  throw gitError(args, r);
}

/** Parse the status: statusPorcelain(top) -> [{ x, y, path, origPath }]. */
function statusPorcelain(top) {
  const args = ['status', '--porcelain=v1', '-z', '-uall'];
  const r = git(top, args);
  if (r.code !== 0) throw gitError(args, r);
  const parts = r.stdout.split('\0');
  const entries = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].length < 4) continue;
    const entry = { x: parts[i][0], y: parts[i][1], path: parts[i].slice(3), origPath: null };
    // With -z a rename or copy is followed by one more field: the old path.
    if (entry.x === 'R' || entry.x === 'C' || entry.y === 'R' || entry.y === 'C') {
      i += 1;
      entry.origPath = parts[i];
    }
    entries.push(entry);
  }
  return entries;
}

/** The commit id of HEAD, or null in a repo without commits. */
function headSha(top) {
  return oneOrNone(top, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
}

/** The short name of the current branch, or null when HEAD is detached. */
function currentBranch(top) {
  return oneOrNone(top, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
}

/** True when commit a is an ancestor of commit b (or the same commit). */
function isAncestor(top, a, b) {
  return oneOrNone(top, ['merge-base', '--is-ancestor', a, b]) !== null;
}

/** The best common ancestor of a and b, or null when there is none. */
function mergeBase(top, a, b) {
  return oneOrNone(top, ['merge-base', a, b]);
}

module.exports = { git, gitOk, statusPorcelain, headSha, currentBranch, isAncestor, mergeBase, localClone, localFetch };
