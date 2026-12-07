'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { git } = require('./git');
const { fileDocHash } = require('./hash');

const MAX_DEPTH = 4;
const EXACT = new Set([
  'global.json', 'Directory.Build.props', 'Directory.Packages.props', 'package.json', 'pnpm-workspace.yaml',
  'tsconfig.json', 'Makefile', 'dev', 'dev.cmd', 'pyproject.toml', 'go.mod', 'Cargo.toml',
]);
const PATTERNS = [/\.(sln|slnx|csproj|fsproj)$/, /^(docker-)?compose.*\.ya?ml$/];

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

/** True when a repo-relative path is a manifest file: a known base name, at most 4 path segments. */
function isManifest(rel) {
  const segments = String(rel).split('/');
  if (segments.length > MAX_DEPTH) return false;
  const base = segments[segments.length - 1];
  return EXACT.has(base) || PATTERNS.some((pattern) => pattern.test(base));
}

function isDir(dir) {
  try {
    return fs.statSync(dir).isDirectory();
  } catch (err) {
    return false;
  }
}

function trackedFiles(top) {
  if (!isDir(top)) return [];
  const r = git(top, ['ls-files', '-z']);
  if (r.code !== 0) throw fail('EGIT', `git ls-files failed (exit ${r.code}): ${r.stderr.trim()}`);
  return r.stdout.split('\0').filter((name) => name !== '');
}

/** Manifest hash of a repo: { hash, files, hashes }. One git process. A folder that does not exist has no files. */
function compute(top) {
  const files = trackedFiles(top).filter(isManifest).sort();
  const hashes = {};
  for (const rel of files) hashes[rel] = fileDocHash(path.join(top, ...rel.split('/'))) || 'missing';
  const text = files.map((rel) => rel + '\0' + hashes[rel]).join('\n');
  return { hash: 'sha256:' + crypto.createHash('sha256').update(text, 'utf8').digest('hex'), files, hashes };
}

module.exports = { compute, isManifest, MAX_DEPTH };
