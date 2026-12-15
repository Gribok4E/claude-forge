'use strict';
const specdoc = require('./specdoc');

const TASKS_MARKER = '<!-- forge:tasks -->';
const TABLE_ROWS = 16;
const DECISIONS_MAX = 60;
const LIMITS = {
  S: { 'spec.md': 120 },
  M: { 'spec.md': 150, 'design.md': 200, 'plan.md': 200 },
  L: { 'spec.md': 150, 'design.md': 200, 'plan.md': 200 },
};

function isSeparator(row) {
  return row.every((cell) => /^:?-+:?$/.test(cell));
}

/**
 * Count one document: { prose, tables: [{ line, rows }] }. options.untilMarker: count only the lines above that line.
 * options.skipLog: the entries of the decisions log do not count as prose.
 */
function count(text, options) {
  const until = options && options.untilMarker ? options.untilMarker : null;
  const tables = [];
  let table = null;
  let fence = false;
  const lines = specdoc.linesOf(text);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (until && trimmed === until) break;
    if (/^```/.test(trimmed)) fence = !fence;
    if (fence || !trimmed.startsWith('|')) {
      table = null;
      continue;
    }
    if (!table) {
      table = { line: i + 1, rows: -1 };
      tables.push(table);
    }
    if (!isSeparator(specdoc.cells(trimmed))) table.rows += 1;
  }
  for (const item of tables) item.rows = Math.max(item.rows, 0);
  return { prose: specdoc.proseLines(text, { untilMarker: until, skipLog: Boolean(options && options.skipLog) }), tables };
}

/** The prose budget of a document name for a tier, or null when the document has none. */
function limitFor(tier, name) {
  const row = LIMITS[tier] || LIMITS.M;
  return row[name] === undefined ? null : row[name];
}

/** Count a document against its budget: { name, prose, limit, tables, largest, problem }. problem is a B01 entry or null. */
function checkDoc(name, text, tier) {
  const counted = count(text, name === 'plan.md' ? { untilMarker: TASKS_MARKER } : { skipLog: name === 'spec.md' && tier === 'S' });
  const limit = limitFor(tier, name);
  const largest = counted.tables.reduce((max, table) => Math.max(max, table.rows), 0);
  const over = limit !== null && counted.prose > limit;
  return {
    name,
    prose: counted.prose,
    limit,
    tables: counted.tables.length,
    largest,
    problem: over ? {
      code: 'B01',
      id: name,
      level: 'error',
      msg: `${name} has ${counted.prose} prose lines, budget ${limit}. Split the feature or raise the tier. Do not shorten to fit.`,
    } : null,
  };
}

module.exports = { count, limitFor, checkDoc, LIMITS, TABLE_ROWS, DECISIONS_MAX, TASKS_MARKER };
