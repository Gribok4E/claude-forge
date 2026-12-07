'use strict';
const fs = require('node:fs');
const path = require('node:path');

const MAX_LINES = 150;
const NAME = /^[a-z][a-z0-9-]*$/;
const IF_MARK = /^<!--\s*forge:if\s+(.*?)\s*-->$/;
const END_MARK = /^<!--\s*forge:end\s*-->$/;
const KEYS = { tier: ['S', 'M', 'L'], depth: ['standard', 'deep'], repo: ['new', 'existing'], ui: ['yes', 'no'] };

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function parseCondition(text, lineNo) {
  const terms = text.split(/\s+/).filter(Boolean);
  if (terms.length === 0) throw fail('EGUIDE', `line ${lineNo}: forge:if has no condition`);
  return terms.map((term) => {
    const at = term.indexOf('=');
    const key = at === -1 ? term : term.slice(0, at);
    const values = at === -1 ? [] : term.slice(at + 1).split(',').filter(Boolean);
    if (!KEYS[key]) throw fail('EGUIDE', `line ${lineNo}: unknown filter key "${key}"`);
    const bad = values.find((value) => !KEYS[key].includes(value));
    if (values.length === 0 || bad !== undefined) throw fail('EGUIDE', `line ${lineNo}: bad value in "${term}"`);
    return { key, values };
  });
}

function matches(condition, vars) {
  return condition.every(({ key, values }) => {
    const value = vars[key];
    return value === undefined || value === null || values.includes(String(value));
  });
}

/** Apply the forge:if / forge:end blocks to a guide text: the kept lines. A key that vars does not hold matches. Throws EGUIDE on a nested or open block. */
function filter(text, vars) {
  const known = vars || {};
  const out = [];
  let open = null;
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  lines.forEach((line, i) => {
    const mark = line.trim();
    const start = IF_MARK.exec(mark);
    if (start) {
      if (open) throw fail('EGUIDE', `line ${i + 1}: a forge:if block is inside the block of line ${open.line}`);
      open = { line: i + 1, keep: matches(parseCondition(start[1], i + 1), known) };
    } else if (END_MARK.test(mark)) {
      if (!open) throw fail('EGUIDE', `line ${i + 1}: forge:end without forge:if`);
      open = null;
    } else if (!open || open.keep) {
      out.push(line);
    }
  });
  if (open) throw fail('EGUIDE', `line ${open.line}: forge:if without forge:end`);
  return out;
}

function guidesDir(ctx) {
  return path.join(ctx.pluginRoot, 'guides');
}

function recipeFile(ctx, name) {
  return path.join(ctx.pluginRoot, 'recipes', name, 'recipe.md');
}

/** Filter values of the feature of a ctx: { tier, depth, repo, ui }. Empty without a feature. */
function varsOf(ctx) {
  const c = ctx && ctx.feature ? ctx.feature.control : null;
  if (!c) return {};
  const vars = {};
  if (KEYS.tier.includes(c.tier)) vars.tier = c.tier;
  if (KEYS.depth.includes(c.depth)) vars.depth = c.depth;
  if (KEYS.repo.includes(c.repoType)) vars.repo = c.repoType;
  if (c.ui === true || c.ui === false) vars.ui = c.ui ? 'yes' : 'no';
  return vars;
}

/** Names of the guides of this plugin copy, sorted. */
function list(ctx) {
  let names = [];
  try {
    names = fs.readdirSync(guidesDir(ctx));
  } catch (err) {
    return [];
  }
  return names.filter((name) => name.endsWith('.md') && NAME.test(name.slice(0, -3))).map((name) => name.slice(0, -3)).sort();
}

/** Names of the stack recipes of this plugin copy (recipes/<name>/recipe.md), sorted. */
function recipes(ctx) {
  let entries = [];
  try {
    entries = fs.readdirSync(path.join(ctx.pluginRoot, 'recipes'), { withFileTypes: true });
  } catch (err) {
    return [];
  }
  return entries.filter((entry) => entry.isDirectory() && NAME.test(entry.name) && fs.existsSync(recipeFile(ctx, entry.name)))
    .map((entry) => entry.name).sort();
}

/** Read guides/<name>.md, or recipes/<name>/recipe.md when no guide has the name, after the filter: { lines, cut }. At most 150 lines; cut is true when lines were dropped. Throws ENOGUIDE. */
function read(ctx, name, vars) {
  if (typeof name !== 'string' || !NAME.test(name)) throw fail('ENOGUIDE', `no guide "${name}"`);
  const isGuide = list(ctx).includes(name);
  if (!isGuide && !recipes(ctx).includes(name)) throw fail('ENOGUIDE', `no guide "${name}"`);
  const text = fs.readFileSync(isGuide ? path.join(guidesDir(ctx), name + '.md') : recipeFile(ctx, name), 'utf8');
  const lines = filter(text, vars || varsOf(ctx));
  return { lines: lines.slice(0, MAX_LINES), cut: lines.length > MAX_LINES };
}

module.exports = { read, list, recipes, filter, varsOf, MAX_LINES, NAME };
