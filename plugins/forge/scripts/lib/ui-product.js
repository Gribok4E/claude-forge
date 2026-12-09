'use strict';
const fs = require('node:fs');
const path = require('node:path');
const packet = require('./ui-packet');
const uiHash = require('./ui-hash');
const { git } = require('./git');
const productLint = require('./ui-product-lint');

const TOKENS_MARK = '/* forge-ui-tokens ';
const LOCALE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
const SHAPE = 'Write it in the plan step. Shape: { "v": 1, "tokens": "<path>.css", "copy": "<path with {locale}>.json" or null, "roots": ["<folder>"] }';

function fail(message) {
  return Object.assign(new Error(message), { code: 'EUIPRODUCT' });
}

function shown(value) {
  if (value === undefined) return '(missing)';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function clean(value) {
  return String(value).replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/\/+$/, '');
}

function isRepoPath(value, docsRel) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  const rel = clean(value);
  if (rel === '' || rel === '.' || path.posix.isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return false;
  const parts = rel.split('/');
  if (parts.includes('..')) return false;
  if (parts[0].toLowerCase() === 'docs') return false;
  return !(docsRel && (rel === docsRel || rel.startsWith(docsRel + '/')));
}

/** The first problem of a product.json value as a printed text, or null when the shape is right. */
function validate(config, docsRel) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return 'product.json: it must be a JSON object';
  if (config.v !== 1) return 'product.json: "v" must be 1';
  const outside = (key, value) => `product.json: "${key}" must be a repo path outside docs/: ${shown(value)}`;
  if (!isRepoPath(config.tokens, docsRel) || !/\.css$/i.test(config.tokens)) return outside('tokens', config.tokens);
  if (config.copy !== null && (!isRepoPath(config.copy, docsRel) || !config.copy.includes('{locale}'))) {
    return `product.json: "copy" must be a repo path outside docs/ with {locale} in it, or null: ${shown(config.copy)}`;
  }
  if (!Array.isArray(config.roots) || config.roots.length === 0) return `product.json: "roots" must be a list of repo paths outside docs/: ${shown(config.roots)}`;
  const bad = config.roots.find((root) => !isRepoPath(root, docsRel));
  if (bad !== undefined) return outside('roots', bad);
  return null;
}

/** The product.json of the feature: { tokens, copy, roots } with clean paths. Throws EUIPRODUCT with the printed refusal. */
function loadConfig(ctx, label) {
  const d = packet.dirs(ctx);
  const text = packet.readText(path.join(d.ui, 'product.json'));
  if (text === null) throw fail(`ui ${label}: no ${d.uiRel}/product.json. ${SHAPE}`);
  let config;
  try {
    config = JSON.parse(text);
  } catch (err) {
    throw fail(`ui ${label}: ${d.uiRel}/product.json is not JSON: ${err.message}`);
  }
  const problem = validate(config, ctx.feature.docsRel);
  if (problem) throw fail(`ui ${label}: ${problem}`);
  return { tokens: clean(config.tokens), copy: config.copy === null ? null : clean(config.copy), roots: config.roots.map(clean) };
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

/** The design hash of the approved UI set with the tokens (`uiHash.designHash`). */
function designHash(uiDir) {
  try {
    return uiHash.designHash(uiDir) || null;
  } catch (err) {
    return null;
  }
}

function staleText(label, d, stale, command) {
  const more = stale.length > 1 ? ` (+${stale.length - 1} more)` : '';
  return `ui ${label}: ${d.uiRel}/${stale[0]}${more} is stale or hand-edited, so it does not match the approved UI sources. No file is written. Change the source, not the generated file, and run: ${command}`;
}

/**
 * Refuse when a generated UI file differs from what its approved sources give (the test of `ui gen --check` and `ui gen --handoff --check`).
 * @remarks The gate hashes leave generated files out, so this is the only place a hand edit of them is caught before it reaches the product.
 */
function requireFresh(ctx, label) {
  const handoff = packet.dep(ctx, 'ui-handoff');
  if (!handoff || typeof handoff.generate !== 'function') return;
  const d = packet.dirs(ctx);
  let gen;
  let kept;
  try {
    gen = handoff.generate(ctx, { check: true }).stale;
    kept = typeof handoff.handoff === 'function' ? handoff.handoff(ctx, { check: true }).stale : [];
  } catch (err) {
    throw fail(`ui ${label}: the generated UI files cannot be checked: ${err.message}`);
  }
  if (gen.length > 0) throw fail(staleText(label, d, gen, 'forgectl ui gen'));
  if (kept.length > 0) throw fail(staleText(label, d, kept, 'forgectl ui gen --handoff'));
}

function plan(ctx, config) {
  const d = packet.dirs(ctx);
  const css = packet.readText(path.join(d.ui, 'kit', 'tokens.css'));
  if (css === null) throw fail(`ui gen --product: ${d.uiRel}/kit/tokens.css is missing. Run: forgectl ui gen`);
  const design = designHash(d.ui) || 'none';
  const files = [{ rel: config.tokens, kind: 'tokens', text: `${TOKENS_MARK}${design} generated by "forgectl ui gen --product". Do not edit. */\n${css}` }];
  const vars = new Set([...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1])).size;
  const themes = /\[data-theme=["']?dark["']?\]/.test(css) ? 'light and dark' : 'light only';
  if (config.copy !== null) {
    const map = packet.readJson(path.join(d.ui, 'map.json')) || {};
    const copy = packet.readJson(path.join(d.ui, 'copy.json')) || {};
    const locales = (Array.isArray(map.locales) ? map.locales : []).filter((locale) => locale !== 'pseudo');
    for (const locale of locales) {
      if (typeof locale !== 'string' || !LOCALE.test(locale)) throw fail(`ui gen --product: map.json: the locale ${shown(locale)} is not a language tag like en-GB. No file is written.`);
      const rel = config.copy.split('{locale}').join(locale);
      if (!isRepoPath(rel, ctx.feature.docsRel)) throw fail(`ui gen --product: product.json: "copy" must be a repo path outside docs/: ${rel}`);
      const texts = sortKeys(copy[locale] && typeof copy[locale] === 'object' ? copy[locale] : {});
      files.push({ rel, kind: 'copy', keys: Object.keys(texts), text: JSON.stringify(texts, null, 2) + '\n' });
    }
  }
  return { files, design, vars, themes };
}

function current(top, rel) {
  try {
    return fs.readFileSync(path.join(top, ...rel.split('/')), 'utf8');
  } catch (err) {
    return null;
  }
}

function foreign(file, now) {
  if (now === null) return null;
  if (file.kind === 'tokens') return now.startsWith(TOKENS_MARK) ? null : 'no forge-ui-tokens line';
  let parsed = null;
  try {
    parsed = JSON.parse(now.replace(/^﻿/, ''));
  } catch (err) {
    return 'it is not JSON';
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return 'it is not a JSON object';
  return Object.keys(parsed).every((key) => file.keys.includes(key)) ? null : 'it holds keys that are not in copy.json';
}

/**
 * Write or check the token and text files of the product: { files, written, unchanged, stale, design, vars, themes }.
 * @remarks A file that is not a forge file is never overwritten: the whole run is refused and no file is written.
 */
function generate(ctx, options) {
  const check = Boolean(options && options.check);
  const config = loadConfig(ctx, 'gen --product');
  const top = ctx.repo.top;
  const out = plan(ctx, config);
  requireFresh(ctx, check ? 'gen --product --check' : 'gen --product');
  const states = out.files.map((file) => ({ file, now: current(top, file.rel) }));
  const stale = states.filter((item) => item.now !== item.file.text).map((item) => item.file.rel);
  if (!check) {
    for (const item of states) {
      const why = foreign(item.file, item.now);
      if (why) throw fail(`ui gen --product: ${item.file.rel} exists and is not a forge file (${why}). Move it or name another path.`);
    }
    for (const item of states.filter((entry) => entry.now !== entry.file.text)) {
      const file = path.join(top, ...item.file.rel.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, item.file.text);
    }
  }
  return Object.assign(out, { config, stale: check ? stale : [], written: check ? 0 : stale.length, unchanged: out.files.length - stale.length });
}

function firstLine(text) {
  return String(text || '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) || '';
}

/** Changed files of the repo since the base commit (the empty tree when none is recorded), plus untracked files that are not ignored: { names } or { error }. */
function changedFiles(ctx) {
  const top = ctx.repo.top;
  let base = ctx.feature.control.base && ctx.feature.control.base.sha;
  if (!base) {
    const empty = git(top, ['hash-object', '-t', 'tree', '--stdin'], { input: '' });
    if (empty.code !== 0) return { error: `git diff failed: ${firstLine(empty.stderr) || 'no base commit is recorded'}` };
    base = empty.stdout.trim();
  }
  const diff = git(top, ['diff', '--name-only', '-z', base, '--']);
  if (diff.code !== 0) return { error: `git diff failed: ${firstLine(diff.stderr) || 'exit ' + diff.code}` };
  const others = git(top, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (others.code !== 0) return { error: `git diff failed: ${firstLine(others.stderr) || 'exit ' + others.code}` };
  const names = new Set(`${diff.stdout}\0${others.stdout}`.split('\0').filter(Boolean));
  return { names: [...names].filter((rel) => fs.existsSync(path.join(top, ...rel.split('/')))).sort() };
}

function kitClasses(ctx) {
  return require('./ui-lint').kitClassesIn(packet.dirs(ctx).ui);
}

/** The lint of changed product UI files: { files, problems, skipped, byRule, notRun }. */
function check(ctx) {
  const config = loadConfig(ctx, 'check --product');
  const changed = changedFiles(ctx);
  if (changed.error) return { files: 0, problems: [], skipped: 0, byRule: {}, notRun: [changed.error] };
  const docsRel = ctx.feature.docsRel;
  const files = changed.names.filter((rel) => productLint.keepFile(config, rel) && !(docsRel && rel.startsWith(docsRel + '/')));
  const kit = files.length > 0 ? kitClasses(ctx) : new Set();
  const problems = [];
  let skipped = 0;
  for (const rel of files) {
    const result = productLint.lintFile(rel, current(ctx.repo.top, rel) || '', kit);
    problems.push(...result.problems);
    skipped += result.skipped;
  }
  const byRule = {};
  for (const problem of problems) byRule[problem.rule] = (byRule[problem.rule] || 0) + 1;
  return { files: files.length, problems, skipped, byRule, notRun: [] };
}

module.exports = { generate, check, validate, loadConfig, designHash, changedFiles, TOKENS_MARK };
