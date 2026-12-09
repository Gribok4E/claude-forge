'use strict';
const fs = require('node:fs');
const path = require('node:path');

const GATE = /^[a-z][a-z0-9-]{0,39}$/;
const KINDS = new Set(['approved', 'presented']);
const MANIFEST = '.forge-presented.json';
const MAX_FILES = 500;
const HASHER_KEY = /^([^#]+)#([a-z][a-z0-9-]*):([^]*)$/;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function gateName(gate) {
  const name = typeof gate === 'string' ? gate.toLowerCase() : '';
  return GATE.test(name) ? name : null;
}

/** Folder of the stored copies of a gate: <feature>/approved/<gate> or <feature>/presented/<gate>. */
function dir(ctx, gate, kind) {
  const which = kind === undefined ? 'approved' : kind;
  if (!KINDS.has(which)) throw fail('EKIND', `unknown copy kind "${which}"`);
  const name = gateName(gate);
  if (name === null) throw fail('EGATE', `bad gate name "${gate}"`);
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return which === 'approved' ? path.join(ctx.feature.paths.approved, name) : path.join(ctx.feature.dir, 'presented', name);
}

function dirOrNull(ctx, gate, kind) {
  try {
    return dir(ctx, gate, kind);
  } catch (err) {
    return null;
  }
}

function fileIn(base, relPath) {
  if (typeof relPath !== 'string' || relPath === '') return null;
  const rel = relPath.replace(/\\/g, '/');
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return null;
  const file = path.resolve(base, ...rel.split('/'));
  const back = path.relative(path.resolve(base), file);
  return back === '' || back.startsWith('..') || path.isAbsolute(back) ? null : file;
}

function read(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    return null;
  }
}

function keyPath(key) {
  const special = HASHER_KEY.exec(key);
  if (special) return special[1];
  const at = key.lastIndexOf('#');
  return at === -1 ? key : key.slice(0, at);
}

function covers(key, rel) {
  const keyRel = keyPath(key).replace(/\/+$/, '');
  return keyRel !== '' && (rel === keyRel || rel.startsWith(keyRel + '/'));
}

/**
 * True when the stored copy of a gate still has the hashes the gate was approved with, for every key that holds the file.
 * <remarks>The copies are outside the folders the sandbox denies. A copy no approved key holds, or one that differs, is not the approved text.</remarks>
 */
function sealed(ctx, gate, base, rel) {
  const gates = ctx.feature.control && ctx.feature.control.gates ? ctx.feature.control.gates : {};
  const record = gates[gateName(gate)] ? gates[gateName(gate)].approved : null;
  const hashes = record && record.hashes ? record.hashes : {};
  const keys = Object.keys(hashes).filter((key) => covers(key, rel));
  return keys.length > 0 && keys.every((key) => require('./live').hashKey(base, key) === hashes[key]);
}

/** The text the user approved at a gate for a repo-relative file, or null. A copy that does not match the approved hashes gives null. */
function text(ctx, gate, relPath) {
  const base = dirOrNull(ctx, gate, 'approved');
  const file = base === null ? null : fileIn(base, relPath);
  if (file === null) return null;
  const found = read(file);
  return found !== null && sealed(ctx, gate, base, path.relative(base, file).split(path.sep).join('/')) ? found : null;
}

function approvedGates(control) {
  const all = control && control.gates ? control.gates : {};
  return Object.keys(all)
    .filter((name) => all[name] && all[name].approved)
    .sort((a, b) => (all[b].approved.seq || 0) - (all[a].approved.seq || 0));
}

/** The newest approved gate that holds a repo-relative file: { gate, text } or null. */
function textOf(ctx, relPath) {
  if (!ctx || !ctx.feature) return null;
  for (const gate of approvedGates(ctx.feature.control)) {
    const found = text(ctx, gate, relPath);
    if (found !== null) return { gate, text: found };
  }
  return null;
}

function walk(base, prefix, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(base, ...prefix), { withFileTypes: true });
  } catch (err) {
    return out;
  }
  for (const entry of entries) {
    if (out.length >= MAX_FILES) break;
    const next = prefix.concat(entry.name);
    if (entry.isDirectory()) walk(base, next, out);
    else if (entry.isFile() && next.join('/') !== MANIFEST) out.push(next.join('/'));
  }
  return out;
}

/** The copies shown to the user at the open proposal of a gate: [{ rel, text }], sorted by path. */
function presented(ctx, gate) {
  const base = dirOrNull(ctx, gate, 'presented');
  if (base === null) return [];
  return walk(base, [], []).sort().map((rel) => ({ rel, text: read(path.join(base, ...rel.split('/'))) })).filter((item) => item.text !== null);
}

module.exports = { text, textOf, presented, dir, MANIFEST };
