'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SETS = {
  'ui-kit': ['brief.md', 'formats.json', 'kit/kit.json', 'kit/tokens/', 'kit/components/', 'kit/patterns/', 'kit/templates/', 'kit/icons/', 'kit/fonts/'],
  'ui-flows': ['map.json', 'screens/', 'emails/', 'print/', 'system/', 'mock/', 'kit/additions/', 'kit/requests.json'],
};
SETS.ui = SETS['ui-kit'].concat(SETS['ui-flows']);
const ALIASES = { kit: 'ui-kit', flows: 'ui-flows', s: 'ui' };
const GENERATED = ['kit/tokens.css', 'kit/kit.css', 'kit/index.html', 'flows.md', 'screens.md', 'copy.json', 'cells.json'];

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function sha(input) {
  return 'sha256:' + crypto.createHash('sha256').update(input).digest('hex');
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeys(value[key]);
    return out;
  }
  return value;
}

function cleanText(text) {
  return text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n/).map((line) => line.replace(/[ \t]+$/, '')).join('\n').replace(/\n+$/, '') + '\n';
}

/** Hash of one file by content: text without BOM, CRLF and trailing space; JSON with sorted keys; binary raw. */
function fileHash(absPath) {
  const buf = fs.readFileSync(absPath);
  if (buf.subarray(0, 8000).includes(0)) return sha(buf);
  const text = buf.toString('utf8');
  if (/\.json$/i.test(absPath)) {
    try {
      return sha(JSON.stringify(sortKeys(JSON.parse(text.replace(/^﻿/, '')))));
    } catch (err) {
      return sha(cleanText(text));
    }
  }
  return sha(cleanText(text));
}

function listFiles(root, rel, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(rel ? path.join(root, ...rel.split('/')) : root, { withFileTypes: true });
  } catch (err) {
    return out;
  }
  for (const entry of entries) {
    const next = rel ? rel + '/' + entry.name : entry.name;
    if (entry.isDirectory()) listFiles(root, next, out);
    else if (entry.isFile()) out.push(next);
  }
  return out;
}

function setOf(gate) {
  const name = ALIASES[gate] || gate;
  if (!SETS[name]) fail('EUIGATE', 'ui-hash: unknown set "' + gate + '" (use ui-kit, ui-flows or ui)');
  return SETS[name];
}

function inSet(rel, set) {
  return set.some((entry) => (entry.endsWith('/') ? rel.startsWith(entry) : rel === entry));
}

/** Sorted [{ path, hash }] of the source files of one gate set. */
function manifest(uiDir, gate) {
  const set = setOf(gate);
  const files = [];
  for (const entry of set) {
    if (entry.endsWith('/')) listFiles(uiDir, entry.slice(0, -1), files);
    else if (fs.existsSync(path.join(uiDir, ...entry.split('/')))) files.push(entry);
  }
  return files.filter((rel) => !GENERATED.includes(rel) && inSet(rel, set)).sort()
    .map((rel) => ({ path: rel, hash: fileHash(path.join(uiDir, ...rel.split('/'))) }));
}

function gateHash(uiDir, gate) {
  const list = manifest(uiDir, gate);
  return { hash: sha(list.map((file) => file.path + '\0' + file.hash).join('\n')), files: list.length, manifest: list };
}

/**
 * The design hash of the product side: the ui-flows set plus `kit/tokens/`. A token change moves it, so line 1 of the product tokens file moves too.
 * @remarks The gate sets stay as they are: `kit/tokens/` belongs to ui-kit only.
 */
function designHash(uiDir) {
  const tokens = manifest(uiDir, 'ui-kit').filter((file) => file.path.startsWith('kit/tokens/'));
  const list = manifest(uiDir, 'ui-flows').concat(tokens).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return sha(list.map((file) => file.path + '\0' + file.hash).join('\n'));
}

function uiState(ctx) {
  const control = ctx && ctx.feature && ctx.feature.control;
  return (control && control.extra && control.extra.ui) || null;
}

/** The documents entry of the UI set for the gate spec in tier S; null when the mode is none or S-text. */
function uiSources(ctx) {
  const ui = uiState(ctx);
  if (!ui || !ctx.feature.docsRel || ui.mode === 'none' || ui.mode === 'S-text') return null;
  const rel = ctx.feature.docsRel.replace(/\/+$/, '') + '/ui/';
  const uiDir = path.join(ctx.feature.docsAbs, 'ui');
  if (!fs.existsSync(uiDir)) return null;
  const set = gateHash(uiDir, 'ui');
  return { path: rel, part: 'ui', key: rel + '#ui:s', hash: set.hash, files: set.manifest.map((file) => rel + file.path), manifest: set.manifest };
}

function parseCell(cell) {
  const id = typeof cell === 'string' ? cell : cell.id;
  const at = id.indexOf('?');
  const query = new URLSearchParams(at === -1 ? '' : id.slice(at + 1));
  return { screen: at === -1 ? id : id.slice(0, at), state: query.get('state') || 'default', file: typeof cell === 'object' ? cell.file : null };
}

function cellFile(uiDir, cell) {
  const parsed = parseCell(cell);
  if (parsed.file) return parsed.file;
  for (const dir of ['screens', 'emails', 'print', 'system']) {
    const found = listFiles(uiDir, dir, []).find((rel) => /\.html$/.test(rel) && path.posix.basename(rel).startsWith(parsed.screen));
    if (found) return found;
  }
  return null;
}

function mockPart(text, state) {
  const lines = text.split(/\r\n?|\n/);
  const wanted = lines.filter((line) => line.startsWith('"default"') || line.startsWith('"' + state + '"'));
  return lines[0] + '\n' + wanted.join('\n');
}

/**
 * Hash of what one cell is made of: its source file, the kit sources (components, additions, patterns, tokens, kit.json),
 * formats.json and the mock sets of its state. cell: an id ('SC-012?state=empty&role=clerk') or an entry of cells().
 */
function cellHash(uiDir, cell) {
  const parsed = parseCell(cell);
  const file = cellFile(uiDir, cell);
  if (!file || !fs.existsSync(path.join(uiDir, ...file.split('/')))) return null;
  const parts = [typeof cell === 'string' ? cell : cell.id, file + '\0' + fileHash(path.join(uiDir, ...file.split('/')))];
  const twin = file.replace(/\.html$/, '.txt');
  if (file.startsWith('emails/') && fs.existsSync(path.join(uiDir, ...twin.split('/')))) parts.push(twin + '\0' + fileHash(path.join(uiDir, ...twin.split('/'))));
  const kit = manifest(uiDir, 'ui-kit').filter((entry) => entry.path !== 'brief.md');
  const additions = manifest(uiDir, 'ui-flows').filter((entry) => entry.path.startsWith('kit/additions/'));
  for (const entry of kit.concat(additions)) parts.push(entry.path + '\0' + entry.hash);
  for (const rel of listFiles(uiDir, 'mock', []).sort()) {
    parts.push(rel + '\0' + sha(mockPart(fs.readFileSync(path.join(uiDir, ...rel.split('/')), 'utf8'), parsed.state)));
  }
  return sha(parts.join('\n'));
}

module.exports = { fileHash, manifest, gateHash, designHash, uiSources, cellHash, listFiles, sortKeys, sha, SETS, GENERATED };
