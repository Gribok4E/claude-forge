'use strict';
const fs = require('node:fs');
const path = require('node:path');
const uiHash = require('./ui-hash');
const uiMap = require('./ui-map');

const PLUGIN_ROOT = path.join(__dirname, '..', '..');
const UI_TEMPLATES = path.join(PLUGIN_ROOT, 'templates', 'ui');
const MODES = ['none', 'S-text', 'S', 'flows-only', 'M-existing', 'M'];
const SURFACES = ['web', 'email', 'print', 'export'];
const UI_WORDS = /\b(screen|page|button|click|form|dialog|menu|tab|field|list|table|shows?|sees?|displays?|e-?mail|print|pdf|export|download)\b/i;
const NATIVE = /\.(xaml|swift|storyboard|xib)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'bin', 'obj', 'dist', 'build', 'out', 'target', 'vendor', '.vs', '.idea', 'packages', 'coverage']);
const SOURCE_EXT = /\.(css|scss|less|razor|cshtml|cs|html|vue|svelte)$/i;
const RUNTIME = ['shell.js', 'shell.css', 'pin.js'];
const LIMITS = { files: 4000, bytes: 512 * 1024, rows: 400 };

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  throw err;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    return null;
  }
}

function controlOf(ctx) {
  return (ctx && ctx.feature && ctx.feature.control) || (ctx && ctx.control) || {};
}

function walkRepo(top, visit, skipRel) {
  let seen = 0;
  const stack = [''];
  while (stack.length && seen < LIMITS.files) {
    const rel = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(rel ? path.join(top, ...rel.split('/')) : top, { withFileTypes: true });
    } catch (err) {
      continue;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? 1 : -1))) {
      const next = rel ? rel + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        if (!SKIP_DIRS.has(entry.name) && !(skipRel && (next === skipRel || next.startsWith(skipRel + '/')))) stack.push(next);
      } else if (entry.isFile()) {
        seen += 1;
        visit(next);
      }
    }
  }
}

/** Surfaces the spec names per AC ("surface: web, email") and how many AC lines use UI words. */
function readSurfaces(specText) {
  const surfaces = {};
  let uiWords = 0;
  for (const line of String(specText || '').split(/\r?\n/)) {
    if (!/^\s*-\s*AC-\d{3}\.\d+/.test(line) || /\(withdrawn\)/.test(line)) continue;
    const named = /surface:\s*([a-z, ]+)/i.exec(line);
    if (named) {
      for (const name of named[1].split(',').map((item) => item.trim().toLowerCase())) if (SURFACES.includes(name)) surfaces[name] = (surfaces[name] || 0) + 1;
    } else if (UI_WORDS.test(line)) uiWords += 1;
  }
  return { surfaces, uiWords };
}

function prototypeScreens(uiDir) {
  return uiHash.listFiles(uiDir, 'screens', []).filter((rel) => rel.endsWith('.html')).length;
}

function hasNative(top) {
  let found = false;
  if (top) walkRepo(top, (rel) => { if (NATIVE.test(rel) || /(^|\/)MauiProgram\.cs$/.test(rel)) found = true; });
  return found;
}

/**
 * Decide the UI mode from the tier, the spec and the repo (source files only).
 * facts (for a caller that knows more): { screens, newComponent, newFlow, native, kit }.
 */
function decideMode(ctx, facts) {
  const p = uiMap.paths(ctx);
  const control = controlOf(ctx);
  const tier = control.tier || 'M';
  const spec = readText(p.specFile) || '';
  const read = readSurfaces(spec);
  const known = facts || {};
  const reasons = [];
  const total = Object.values(read.surfaces).reduce((sum, n) => sum + n, 0);
  if (total === 0 && read.uiWords === 0) return { mode: 'none', reasons: ['the spec names no UI surface'], surfaces: read.surfaces };
  if (total === 0) reasons.push(read.uiWords + ' AC lines use UI words and name no surface');
  if (known.native === undefined ? hasNative(p.top) : known.native) {
    return { mode: 'flows-only', reasons: reasons.concat('native UI found (XAML, MAUI or Swift): structure, states and texts only'), surfaces: read.surfaces };
  }
  const kit = known.kit === undefined ? Boolean(pickBase(ctx) || extract(ctx, { write: false }).found) : known.kit;
  const screens = known.screens === undefined ? new Set(spec.match(/\bSC-\d{3}\b/g) || []).size : known.screens;
  const newComponent = known.newComponent === undefined ? /\bnew component\b/i.test(spec) : known.newComponent;
  const newFlow = known.newFlow === undefined ? /\bnew (flow|screen)s?\b/i.test(spec) : known.newFlow;
  if (tier === 'S') {
    const heavy = [];
    if (screens > 3) heavy.push(screens + ' screens');
    if (newComponent) heavy.push('1 new component');
    if (newFlow) heavy.push('a new flow or screen');
    if (heavy.length) return { mode: kit ? 'M-existing' : 'M', reasons: reasons.concat('tier S is too small: ' + heavy.join(', ')), surfaces: read.surfaces, raiseTier: true };
    if (prototypeScreens(p.uiDir) > 0) return { mode: 'S', reasons: reasons.concat('tier S, a prototype exists, at most 3 screens, no new component'), surfaces: read.surfaces };
    return { mode: 'S-text', reasons: reasons.concat('tier S and the screen has no prototype: "UI delta" table in spec.md'), surfaces: read.surfaces };
  }
  if (kit) return { mode: 'M-existing', reasons: reasons.concat('a kit or design system exists: one look, stay inside it'), surfaces: read.surfaces };
  return { mode: 'M', reasons: reasons.concat('tier ' + tier + ', no kit yet: full kit, 3 looks'), surfaces: read.surfaces };
}

/** Is the asked mode lighter than the computed one? "--mode" may only move to a heavier mode. */
function isLighter(asked, computed) {
  if (!MODES.includes(asked)) fail('EUIMODE', 'ui init: unknown mode "' + asked + '" (use ' + MODES.join(', ') + ')');
  return MODES.indexOf(asked) < MODES.indexOf(computed);
}

function copyTree(fromDir, toDir, rel, written) {
  for (const entry of fs.readdirSync(path.join(fromDir, rel), { withFileTypes: true })) {
    const next = path.join(rel, entry.name);
    if (entry.isDirectory()) copyTree(fromDir, toDir, next, written);
    else if (!fs.existsSync(path.join(toDir, next))) {
      fs.mkdirSync(path.dirname(path.join(toDir, next)), { recursive: true });
      fs.copyFileSync(path.join(fromDir, next), path.join(toDir, next));
      written.push(next.split(path.sep).join('/'));
    }
  }
  return written;
}

/** Copy the seed kit to ui/kit/. A file that exists is never overwritten. */
function copySeed(ctx) {
  const kitDir = path.join(uiMap.paths(ctx).uiDir, 'kit');
  const files = copyTree(path.join(UI_TEMPLATES, 'seed-kit'), kitDir, '', []);
  const kit = JSON.parse(fs.readFileSync(path.join(kitDir, 'kit.json'), 'utf8'));
  return { files, components: Object.keys(kit.components || {}).length };
}

function runtimeVersion() {
  const first = (readText(path.join(UI_TEMPLATES, 'runtime', 'shell.js')) || '').split(/\r?\n/)[0];
  const found = /forge-ui-runtime ([0-9][\w.-]*)/.exec(first);
  return found ? found[1] : '0';
}

/** The runtime files as they are copied: { 'shell.js': text, 'shell.css': text, 'pin.js': text, 'render.js': text }. */
function runtimeFiles() {
  const out = {};
  for (const name of RUNTIME) out[name] = fs.readFileSync(path.join(UI_TEMPLATES, 'runtime', name), 'utf8');
  out['render.js'] = '/* forge-ui-runtime ' + runtimeVersion() + ' */\n' + fs.readFileSync(path.join(__dirname, 'ui-render.js'), 'utf8');
  return out;
}

/** Copy the runtime to ui/kit/runtime/ (always overwritten: the folder is not in a gate hash). */
function copyRuntime(ctx) {
  const dir = path.join(uiMap.paths(ctx).uiDir, 'kit', 'runtime');
  fs.mkdirSync(dir, { recursive: true });
  const files = runtimeFiles();
  for (const name of Object.keys(files)) fs.writeFileSync(path.join(dir, name), files[name]);
  return Object.keys(files).map((name) => 'kit/runtime/' + name);
}

/** Write map.json, formats.json and review/.gitignore when they are missing. */
function writeSkeleton(ctx) {
  const uiDir = uiMap.paths(ctx).uiDir;
  const written = [];
  fs.mkdirSync(path.join(uiDir, 'review'), { recursive: true });
  const put = (rel, text) => {
    const file = path.join(uiDir, ...rel.split('/'));
    if (fs.existsSync(file)) return;
    fs.writeFileSync(file, text);
    written.push(rel);
  };
  put('review/.gitignore', '*\n');
  put('map.json', fs.readFileSync(path.join(UI_TEMPLATES, 'map.json'), 'utf8'));
  put('formats.json', fs.readFileSync(path.join(UI_TEMPLATES, 'formats.json'), 'utf8'));
  return written;
}

/** The newest kit of another feature in the same docs folder: { dir (repo path), version }, or null. */
function pickBase(ctx) {
  const p = uiMap.paths(ctx);
  const docsRoot = path.dirname(path.dirname(p.uiDir));
  const own = path.basename(path.dirname(p.uiDir));
  let best = null;
  let names = [];
  try {
    names = fs.readdirSync(docsRoot).sort();
  } catch (err) {
    return null;
  }
  for (const name of names) {
    if (name === own) continue;
    const text = readText(path.join(docsRoot, name, 'ui', 'kit', 'kit.json'));
    if (text === null) continue;
    try {
      const version = Number(JSON.parse(text).version) || 0;
      const abs = path.join(docsRoot, name, 'ui', 'kit');
      const dir = p.top ? path.relative(p.top, abs).split(path.sep).join('/') : abs;
      if (!best || version > best.version) best = { dir, version };
    } catch (err) { /* a broken kit.json is no base */ }
  }
  return best;
}

function tokenOf(name, value) {
  const clean = name.replace(/^--/, '').replace(/^(bs|mud|color|tw)-/, '').replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();
  if (!clean) return null;
  if (/^#[0-9a-f]{3,8}$/i.test(value) || /^(rgb|rgba|hsl|hsla|oklch)\(/i.test(value)) return 'color.' + clean;
  if (/^-?\d*\.?\d+(px|rem|em)$/.test(value)) return (/radius/.test(clean) ? 'radius.' : /space|gap|pad|margin|gutter/.test(clean) ? 'space.' : 'size.') + clean;
  if (/font-family|font-sans|font-serif|font-mono/.test(clean)) return 'font.' + clean;
  return null;
}

function scanCss(text, rel, rows) {
  const lines = text.split(/\r?\n/);
  lines.forEach((line, at) => {
    for (const m of line.matchAll(/(--[a-zA-Z][\w-]*)\s*:\s*([^;{}]+);/g)) {
      const value = m[2].trim();
      const token = tokenOf(m[1], value);
      if (token && !/var\(/.test(value)) rows.push({ token, value, source: rel + ':' + (at + 1) });
    }
  });
}

function scanMudTheme(text, rel, rows) {
  if (!/MudTheme|PaletteLight|PaletteDark|LayoutProperties/.test(text)) return;
  text.split(/\r?\n/).forEach((line, at) => {
    const m = /\b([A-Z][A-Za-z]+)\s*=\s*"([^"]+)"/.exec(line);
    if (!m) return;
    const token = tokenOf(m[1].replace(/([a-z])([A-Z])/g, '$1-$2'), m[2]);
    if (token) rows.push({ token, value: m[2], source: rel + ':' + (at + 1) });
  });
}

function hex6(value) {
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(value);
  if (short) return ('#' + short[1] + short[1] + short[2] + short[2] + short[3] + short[3]).toLowerCase();
  return /^#[0-9a-f]{6}$/i.test(value) ? value.toLowerCase() : null;
}

function tokensFrom(table) {
  const tree = {};
  for (const row of table) {
    const [group, name] = [row.token.slice(0, row.token.indexOf('.')), row.token.slice(row.token.indexOf('.') + 1)];
    let token = null;
    if (group === 'color' && hex6(row.value)) token = { $type: 'color', $value: hex6(row.value) };
    else if (['space', 'size', 'radius'].includes(group)) token = { $type: 'dimension', $value: row.value };
    else if (group === 'font') token = { $type: 'fontFamily', $value: row.value.split(',').map((part) => part.trim().replace(/^["']|["']$/g, '')) };
    if (!token) continue;
    tree[group] = tree[group] || {};
    if (!tree[group][name]) tree[group][name] = token;
  }
  return tree;
}

/**
 * Read theme values from source files only: CSS custom properties, Tailwind "@theme", "--bs-*" and MudTheme literals.
 * Writes kit/tokens/base.tokens.json and marks kit.json "extracted-partial" unless options.write is false. Starts nothing.
 */
function extract(ctx, options) {
  const opts = Object.assign({ write: true }, options);
  const p = uiMap.paths(ctx);
  const rows = [];
  if (p.top) {
    const skip = path.relative(p.top, path.dirname(path.dirname(p.uiDir))).split(path.sep).join('/');
    walkRepo(p.top, (rel) => {
      if (!SOURCE_EXT.test(rel) || rows.length >= LIMITS.rows) return;
      const file = path.join(p.top, ...rel.split('/'));
      let text = null;
      try {
        if (fs.statSync(file).size <= LIMITS.bytes) text = readText(file);
      } catch (err) { /* unreadable files are skipped */ }
      if (text === null) return;
      if (/\.cs$/i.test(rel)) scanMudTheme(text, rel, rows);
      else scanCss(text, rel, rows);
    }, skip && !skip.startsWith('..') ? skip : null);
  }
  const seen = new Set();
  const table = rows.sort((a, b) => (a.source < b.source ? -1 : 1)).filter((row) => !seen.has(row.token) && seen.add(row.token));
  if (table.length === 0) return { origin: 'seed', found: 0, table };
  if (opts.write) {
    const kitDir = path.join(p.uiDir, 'kit');
    fs.mkdirSync(path.join(kitDir, 'tokens'), { recursive: true });
    fs.writeFileSync(path.join(kitDir, 'tokens', 'base.tokens.json'), JSON.stringify(tokensFrom(table), null, 2) + '\n');
    const kitFile = path.join(kitDir, 'kit.json');
    let kit = {};
    try {
      kit = JSON.parse(readText(kitFile) || '{}');
    } catch (err) {
      kit = {};
    }
    fs.writeFileSync(kitFile, JSON.stringify(Object.assign({ version: 1, kitMode: 'own', extends: null, roots: [], components: {} }, kit, { origin: 'extracted-partial' }), null, 2) + '\n');
  }
  return { origin: 'extracted-partial', found: table.length, table };
}

module.exports = { decideMode, isLighter, copySeed, copyRuntime, runtimeFiles, runtimeVersion, writeSkeleton, pickBase, extract, readSurfaces, MODES, UI_TEMPLATES };
