'use strict';
const fs = require('node:fs');
const path = require('node:path');

const DATA_FILE = path.join(__dirname, '..', '..', 'rules', 'quality.json');
const CHECK_KEYS = ['format', 'lint', 'build-warnings', 'complexity', 'architecture', 'unit-tests', 'coverage', 'mutation', 'dependencies', 'audit', 'secrets', 'schema'];
const COLUMNS = ['check', 'tool', 'command', 'report', 'source', 'mode', 'threshold'];
const SOURCES = ['repo', 'recipe', 'user'];
const SHELL_PARTS = [';', '&', '|', '`', '$(', '<', '>'];
const RECIPE_NAME = /^[a-z][a-z0-9-]*$/;
const DEFAULT_MIN = 90;

let compiled = null;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function withRegex(list) {
  return (list || []).map((item) => Object.assign({}, item, { re: new RegExp(item.re) }));
}

/** The rules of rules/quality.json with every pattern compiled once. */
function data() {
  if (compiled !== null) return compiled;
  const raw = readJson(DATA_FILE);
  compiled = Object.assign({}, raw, {
    suppressions: withRegex(raw.suppressions),
    skips: withRegex(raw.skips),
    manifests: withRegex(raw.manifests),
    warningPatterns: withRegex(raw.warningPatterns),
    personal: withRegex(raw.personal),
    testDecl: new RegExp(raw.testDecl),
    conflict: new RegExp(raw.conflict),
  });
  return compiled;
}

// #region Profile table

function cellsOf(line) {
  const text = line.trim();
  if (!text.startsWith('|')) return null;
  const cells = text.replace(/^\|/, '').replace(/\|\s*$/, '').split(/(?<!\\)\|/);
  return cells.map((cell) => cell.replace(/\\\|/g, '|').trim());
}

function plain(cell) {
  const text = String(cell === undefined ? '' : cell).replace(/^`+|`+$/g, '').trim();
  return text === '-' ? '' : text;
}

function profileLines(designText) {
  const lines = String(designText || '').split(/\r?\n/);
  const start = lines.findIndex((line) => /^#{1,6}\s.*\bquality profile\b/i.test(line));
  if (start < 0) return null;
  const out = [];
  for (let i = start + 1; i < lines.length && !/^#{1,6}\s/.test(lines[i]); i += 1) out.push({ text: lines[i], line: i + 1 });
  return { head: start + 1, lines: out };
}

/** The rows of the "Quality profile" table of a design text: { rows: [{ check, tool, command, report, source, mode, threshold, line }], errors, found }. */
function parseProfile(designText) {
  const part = profileLines(designText);
  if (part === null) return { rows: [], errors: [{ line: 0, msg: 'the design has no section "Quality profile"' }], found: false };
  const rows = [];
  const errors = [];
  let header = null;
  for (const item of part.lines) {
    const cells = cellsOf(item.text);
    if (cells === null) continue;
    if (header === null) {
      header = cells.map((cell) => cell.toLowerCase());
      for (const name of COLUMNS) if (!header.includes(name)) errors.push({ line: item.line, msg: `the table "Quality profile" has no column "${name}"` });
      for (const name of header) if (!COLUMNS.includes(name)) errors.push({ line: item.line, msg: `the table "Quality profile" has the unknown column "${name}". Columns: ${COLUMNS.join(', ')}` });
      continue;
    }
    if (cells.every((cell) => /^:?-+:?$/.test(cell))) continue;
    if (cells.length > header.length) errors.push({ line: item.line, msg: `row "${plain(cells[0])}": the command holds "|". Write one plain command, with no shell operator` });
    const row = { line: item.line };
    header.forEach((name, i) => {
      row[name] = plain(cells[i]);
    });
    for (const name of COLUMNS) if (row[name] === undefined) row[name] = '';
    rows.push(row);
  }
  if (header === null) errors.push({ line: part.head, msg: 'the section "Quality profile" has no table' });
  return { rows, errors, found: true };
}

/** A mode cell as { mode: 'gate' | 'report' | 'none' | null, reason }. */
function modeOf(cell) {
  const text = String(cell || '').trim();
  if (text === 'gate' || text === 'report') return { mode: text, reason: '' };
  const none = /^none\s*\((.+)\)$/.exec(text);
  return none && none[1].trim() !== '' ? { mode: 'none', reason: none[1].trim() } : { mode: null, reason: '' };
}

function thresholdOf(cell) {
  const m = /^(\d{1,3})(?:\.\d+)?\s*%?$/.exec(String(cell || '').trim());
  const value = m ? Number(m[1]) : NaN;
  return value >= 1 && value <= 100 ? value : null;
}

function globsOf(cell) {
  return String(cell || '').split(/[,\s]+/).map((item) => item.replace(/^`|`$/g, '')).filter((item) => item !== '' && item !== '-');
}

function rowProblems(row) {
  const out = [];
  const mode = modeOf(row.mode);
  if (!CHECK_KEYS.includes(row.check)) out.push(`"${row.check}" is no check key. Keys: ${CHECK_KEYS.join(', ')}`);
  if (mode.mode === null) out.push(`row "${row.check}": mode must be gate, report or none (reason)`);
  if (!SOURCES.includes(row.source)) out.push(`row "${row.check}": source must be repo, recipe or user`);
  const bad = SHELL_PARTS.find((part) => row.command.includes(part));
  if (bad) out.push(`row "${row.check}": the command holds "${bad}". Write one plain command, with no shell operator`);
  if (row.check === 'coverage' && mode.mode !== 'none' && mode.mode !== null) {
    if (thresholdOf(row.threshold) === null) out.push('row "coverage": threshold must be a number from 1 to 100');
    if (globsOf(row.report).length === 0) out.push('row "coverage": the column "report" needs the glob of the coverage report');
  }
  return out;
}

/**
 * Problems of the "Quality profile" table: lintProfile(designText, { tier, existing, recipe }) -> [{ line, msg }].
 * recipe is the object of recipe(): each of its check keys must be a row. Tier S has no design, so no problem.
 */
function lintProfile(designText, options) {
  const opts = options || {};
  if (opts.tier === 'S') return [];
  const parsed = parseProfile(designText);
  const out = parsed.errors.slice();
  if (!parsed.found) return out;
  const seen = new Set();
  for (const row of parsed.rows) {
    if (seen.has(row.check)) out.push({ line: row.line, msg: `the check "${row.check}" has two rows` });
    seen.add(row.check);
    for (const msg of rowProblems(row)) out.push({ line: row.line, msg });
  }
  const wanted = opts.recipe && Array.isArray(opts.recipe.steps) ? opts.recipe.steps.map((step) => step.check) : [];
  const head = parsed.rows.length > 0 ? parsed.rows[0].line : 0;
  for (const check of wanted) {
    if (!seen.has(check)) out.push({ line: head, msg: `the check "${check}" of the recipe has no row. Add it, or give it the mode none (reason)` });
  }
  return out;
}

// #endregion

// #region Defaults

/** The parsed recipes/<name>/quality.json of the plugin. Throws ERECIPE. */
function recipe(pluginRoot, name) {
  if (!RECIPE_NAME.test(String(name))) throw fail('ERECIPE', `bad recipe name "${name}"`);
  const file = path.join(pluginRoot || path.join(__dirname, '..', '..'), 'recipes', name, 'quality.json');
  try {
    return readJson(file);
  } catch (err) {
    throw fail('ERECIPE', `the recipe "${name}" has no readable quality.json: ${String(err.message).split('\n')[0]}`);
  }
}

/**
 * The recipe name of a feature record: recipeName(control, pluginRoot) -> string.
 * @remarks Order: extra.recipe, then extra.stack when it is a name, then the first stack tag that a recipe lists in "stackTags", then "generic".
 * A recipe with "needsAnyTag" counts only when the stack has one of those tags.
 */
function recipeName(control, pluginRoot) {
  const extra = (control && control.extra) || {};
  for (const value of [extra.recipe, extra.stack]) {
    if (typeof value === 'string' && RECIPE_NAME.test(value)) return value;
  }
  const tags = Array.isArray(extra.stack) ? extra.stack : [];
  const root = path.join(pluginRoot || path.join(__dirname, '..', '..'), 'recipes');
  let names = [];
  try {
    names = fs.readdirSync(root).filter((name) => RECIPE_NAME.test(name)).sort();
  } catch (err) {
    names = [];
  }
  const claims = names.map((name) => {
    try {
      const data = readJson(path.join(root, name, 'quality.json'));
      return { name, tags: Array.isArray(data.stackTags) ? data.stackTags : [], needs: Array.isArray(data.needsAnyTag) ? data.needsAnyTag : [] };
    } catch (err) {
      return { name, tags: [], needs: [] };
    }
  });
  const fits = (item) => item.needs.length === 0 || item.needs.some((tag) => tags.includes(tag));
  for (const tag of tags) {
    const hit = claims.find((item) => item.tags.includes(tag) && fits(item));
    if (hit) return hit.name;
  }
  return 'generic';
}

function commandText(command) {
  return Array.isArray(command) ? command.join(' ') : String(command || '');
}

/** Profile rows for a design: the repo's own tool wins over the recipe row. conventions is the result of conventions.detect. */
function defaults(recipeData, conventions) {
  const own = new Map();
  for (const tool of (conventions && conventions.tools) || []) if (!own.has(tool.check)) own.set(tool.check, tool);
  const coverage = (recipeData && recipeData.coverage) || {};
  const rows = [];
  const seen = new Set();
  for (const step of (recipeData && recipeData.steps) || []) {
    const repo = own.get(step.check);
    const report = step.check === 'coverage' ? (coverage.report || []).join(', ') : step.report || '';
    seen.add(step.check);
    rows.push({
      check: step.check,
      tool: repo ? repo.tool : step.tool,
      command: repo && repo.command ? repo.command : commandText(step.command),
      report,
      source: repo ? 'repo' : 'recipe',
      mode: step.mode || 'gate',
      threshold: step.check === 'coverage' ? String(DEFAULT_MIN) : '',
    });
  }
  for (const [check, tool] of own) {
    if (!seen.has(check)) rows.push({ check, tool: tool.tool, command: tool.command || '', report: '', source: 'repo', mode: 'gate', threshold: '' });
  }
  return rows;
}

// #endregion

// #region Coverage row

function approvedDesign(ctx) {
  if (!ctx.feature || ctx.feature.control.tier === 'S') return null;
  try {
    return require('./approved').text(ctx, 'design', `${ctx.feature.docsRel}/design.md`);
  } catch (err) {
    return null;
  }
}

/** The coverage settings of the approved design.md: { min, reports, include, exclude, mode, reason, source }. Tier S: report only. */
function coverageRow(ctx) {
  const base = { min: DEFAULT_MIN, reports: [], include: data().codeGlobs, exclude: [], mode: 'report', reason: '', source: 'default' };
  const text = approvedDesign(ctx);
  if (text === null) return base;
  const row = parseProfile(text).rows.find((item) => item.check === 'coverage');
  if (!row) return Object.assign(base, { mode: 'gate' });
  const mode = modeOf(row.mode);
  const min = thresholdOf(row.threshold);
  return {
    min: min === null ? DEFAULT_MIN : min,
    reports: globsOf(row.report),
    include: globsOf(row.include).length > 0 ? globsOf(row.include) : base.include,
    exclude: globsOf(row.exclude),
    mode: mode.mode === null ? 'gate' : mode.mode,
    reason: mode.reason,
    source: 'design',
  };
}

// #endregion

/** The practice rows a review finding may cite: [{ id, text }]. */
function practices() {
  return data().practices.map((item) => ({ id: item.id, text: item.text }));
}

/**
 * The practice ids that the diff of a scope touches: touchedPractices(ctx, { scope: 'final' | 'milestone' | 'task', task }) -> [id].
 * @remarks Every practice is touched when the diff holds a code file that is no test and is outside the docs folder; else none. Throws the range errors of diffcheck.rangeOf.
 */
function touchedPractices(ctx, options) {
  const opts = options || {};
  const diff = require('./diff');
  const range = require('./diffcheck').rangeOf(ctx, opts.scope || 'final', opts.task);
  const rules = data();
  const isCode = diff.anyGlob(rules.codeGlobs);
  const isTest = diff.anyGlob(rules.testGlobs);
  const docsRel = ctx.feature ? ctx.feature.docsRel : null;
  const inDocs = (file) => Boolean(docsRel) && (file === docsRel || file.startsWith(docsRel + '/'));
  const files = diff.nameStatus(ctx.repo.top, diff.rangeArgs(range.from, range.to, null)).map((file) => file.path);
  return files.some((file) => isCode(file) && !isTest(file) && !inDocs(file)) ? practices().map((item) => item.id) : [];
}

module.exports = { CHECK_KEYS, DEFAULT_MIN, data, parseProfile, lintProfile, modeOf, defaults, coverageRow, practices, touchedPractices, recipe, recipeName };
