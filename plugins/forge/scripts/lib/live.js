'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const gitdir = require('./gitdir');
const hash = require('./hash');

const CONTRACT_MARKER = '<!-- forge:tasks -->';
const TEXT_EXT = new Set(['md', 'html', 'htm', 'css', 'json', 'svg', 'txt', 'js', 'ts', 'http', 'yml', 'yaml', 'csv']);
const HASHER_KEY = /^([^#]+)#([a-z][a-z0-9-]*):([^]*)$/;
const HASH = /^sha256:[0-9a-f]{64}$/;
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

function sha256(input) {
  return 'sha256:' + crypto.createHash('sha256').update(input).digest('hex');
}

function resolveIn(top, rel) {
  const file = path.resolve(top, rel);
  const back = path.relative(path.resolve(top), file);
  return back === '' || back.startsWith('..') || path.isAbsolute(back) ? null : file;
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    return null;
  }
}

/** @remarks The marker line must be exact, as in hash.partHash and plandoc.split. A plan with an indented marker is hashed whole (lint P1 refuses it). */
function contractHash(content) {
  return hash.partHash(content, CONTRACT_MARKER).hash;
}

function listFiles(dir, prefix, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : prefix + '/' + entry.name;
    if (entry.isDirectory()) listFiles(path.join(dir, entry.name), rel, out);
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function fileHash(file) {
  const content = fs.readFileSync(file);
  const ext = path.extname(file).slice(1).toLowerCase();
  return TEXT_EXT.has(ext) ? hash.docHash(content) : sha256(content);
}

function setHash(dir) {
  let names;
  try {
    names = listFiles(dir, '', []).sort();
  } catch (err) {
    return null;
  }
  return sha256(names.map((rel) => rel + '\0' + fileHash(path.join(dir, ...rel.split('/')))).join('\n'));
}

function hasherHash(top, rel, name, arg) {
  if (name === 'contract' || resolveIn(top, rel.replace(/\/+$/, '') || '.') === null) return null;
  try {
    const mod = require(path.join(__dirname, '..', 'hashers', name + '.js'));
    const value = mod.hash(top, rel, arg);
    return typeof value === 'string' && HASH.test(value) ? value : null;
  } catch (err) {
    return null;
  }
}

/** Live hash of one recorded key (a file, 'file#contract', 'folder/' or 'path#hasher:arg'); null when it is missing. */
function hashKey(top, key) {
  if (typeof key !== 'string' || key === '') return null;
  const special = HASHER_KEY.exec(key);
  if (special) return hasherHash(top, special[1], special[2], special[3]);
  if (key.endsWith('/')) {
    const dir = resolveIn(top, key.slice(0, -1));
    return dir === null ? null : setHash(dir);
  }
  const at = key.lastIndexOf('#');
  const file = resolveIn(top, at === -1 ? key : key.slice(0, at));
  if (file === null) return null;
  const content = readOrNull(file);
  if (content === null) return null;
  if (at === -1) return hash.docHash(content);
  return key.slice(at + 1) === 'contract' ? contractHash(content) : null;
}

/** Live hashes for every key of an approved or proposed record: { gate: { key: hash } }. */
function hashesFor(top, control) {
  const out = {};
  const memo = new Map();
  for (const name of Object.keys((control && control.gates) || {})) {
    const gate = control.gates[name];
    const keys = Object.keys((gate.approved && gate.approved.hashes) || {}).concat(Object.keys((gate.proposed && gate.proposed.hashes) || {}));
    if (keys.length === 0) continue;
    out[name] = {};
    for (const key of keys) {
      if (!memo.has(key)) memo.set(key, hashKey(top, key));
      out[name][key] = memo.get(key);
    }
  }
  return out;
}

/** Code tree id of the work tree without the docs folder of the feature (starts git). */
function tree(repo, docsRel) {
  const { codeTreeId } = require('./treeid');
  return codeTreeId(repo.top, { exclude: docsRel ? [docsRel] : [] });
}

/** Files that differ between two code trees: { count, names }; null when a tree object is gone. */
function changedFiles(repo, treeA, treeB, max) {
  const { git } = require('./git');
  if (!treeA || !treeB) return null;
  const result = git(repo.top, ['diff-tree', '-r', '--name-only', '-z', treeA, treeB]);
  if (result.code !== 0) return null;
  const names = result.stdout.split('\0').filter((name) => name !== '');
  return { count: names.length, names: names.slice(0, max || 3) };
}

/** Commit id of a full ref name, read from files (no git process); null when the ref is missing. */
function refSha(repo, ref) {
  const loose = readOrNull(path.join(repo.commonDir, ...ref.split('/')));
  const value = loose === null ? '' : loose.toString('utf8').trim();
  if (SHA.test(value)) return value;
  const packed = readOrNull(path.join(repo.commonDir, 'packed-refs'));
  if (packed === null) return null;
  for (const line of packed.toString('utf8').split(/\r?\n/)) {
    const space = line.indexOf(' ');
    if (space > 0 && line.slice(space + 1) === ref && SHA.test(line.slice(0, space))) return line.slice(0, space);
  }
  return null;
}

/** HEAD commit id of a checkout, read from files (no git process); null when it is not known. */
function head(repo) {
  const now = gitdir.findRepo(repo.top) || repo;
  if (now.head.sha) return now.head.sha;
  return now.head.branch ? refSha(now, 'refs/heads/' + now.head.branch) : null;
}

module.exports = { hashKey, hashesFor, tree, changedFiles, refSha, head, CONTRACT_MARKER };
