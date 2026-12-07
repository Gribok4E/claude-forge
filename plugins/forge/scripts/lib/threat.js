'use strict';
const rules = require('./rules');

const CELLS = ['allow', 'deny', 'own', 'tenant'];
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const ROUTE = new RegExp('^(' + METHODS.join('|') + ')\\s+(/\\S*)$', 'i');
const COMMAND = /^[A-Za-z][\w.:-]*(?: [\w.:-]+){0,3}$/;
const TABLES = [
  { name: 'Trust boundaries', columns: ['boundary', 'who crosses', 'check'] },
  { name: 'Authorization matrix', columns: ['operation', 'anonymous'] },
  { name: 'Secrets', columns: ['secret', 'where it lives locally', 'where in production', 'never in'] },
  { name: 'Personal data', columns: ['field', 'purpose', 'where stored'] },
  { name: 'Supply chain', columns: ['dependency or image', 'pinned version', 'source', 'audit'] },
  { name: 'Critical operations', columns: ['operation', 'invariant', 'concurrency mechanism', 'idempotency key'] },
  { name: 'Server-set fields', columns: ['field', 'set by', 'test'] },
];

// #region Text

function isComment(text) {
  return /^\s*<!--.*-->\s*$/.test(text);
}

function headingOf(text) {
  const m = /^(#{1,6})\s+(.+?)\s*$/.exec(text);
  return m ? { level: m[1].length, title: m[2].replace(/^DS-(?:\d+|nn)\s+/i, '') } : null;
}

/** The body of the first heading with this title (any level): [{ text, line }] up to the next heading of the same or a higher level; null when missing. */
function partOf(lines, title, from, to) {
  const wanted = title.toLowerCase();
  for (let i = from; i < to; i += 1) {
    const head = headingOf(lines[i]);
    if (!head || head.title.toLowerCase() !== wanted) continue;
    let end = to;
    for (let k = i + 1; k < to; k += 1) {
      const next = headingOf(lines[k]);
      if (next && next.level <= head.level) {
        end = k;
        break;
      }
    }
    return { start: i + 1, end, line: i + 1 };
  }
  return null;
}

function bodyOf(lines, part) {
  const out = [];
  for (let i = part.start; i < part.end; i += 1) {
    if (!isComment(lines[i])) out.push({ text: lines[i], line: i + 1 });
  }
  return out;
}

function plain(cell) {
  return String(cell || '').replace(/`/g, '').trim();
}

function isPlaceholder(cell) {
  return /^<[^>]*>$/.test(plain(cell));
}

// #endregion

// #region Routes

/** "get /Orders/{id:int}/" -> "GET /orders/{}"; null when the text is not "METHOD /path". */
function normalizeRoute(text) {
  const m = ROUTE.exec(plain(text));
  if (!m) return null;
  let route = m[2].split('?')[0].toLowerCase();
  route = route.split('/').map((part) => (/^(\{.*\}|:.+|<.+>|\[.+\])$/.test(part) ? '{}' : part)).join('/');
  if (route.length > 1) route = route.replace(/\/+$/, '');
  return m[1].toUpperCase() + ' ' + (route === '' ? '/' : route);
}

/** The routes of a dump text (one "METHOD /path" per line): normalized, unique, sorted. */
function readDump(text) {
  const out = new Set();
  for (const line of rules.linesOf(text)) {
    const route = line.trim() === '' || line.trim().startsWith('#') ? null : normalizeRoute(line);
    if (route) out.add(route);
  }
  return [...out].sort();
}

// #endregion

// #region Matrix

function readOperation(cell) {
  const text = plain(cell);
  const planned = /\(?\bplanned M(\d+)\)?/i.exec(text);
  const op = planned ? text.replace(planned[0], '').trim() : text;
  return { op, planned: planned ? 'M' + planned[1] : null };
}

/** The authorization matrix of a design text: { roles, operations: [{ op, cells, planned, route, line }], scope, line }. */
function matrix(designText) {
  const lines = rules.linesOf(designText);
  const out = { roles: [], operations: [], scope: null, line: 0 };
  const part = partOf(lines, 'Authorization matrix', 0, lines.length);
  if (!part) return out;
  out.line = part.line;
  const body = bodyOf(lines, part);
  if (body.some((item) => /^scope:\s*changed\s*$/i.test(item.text.trim()))) out.scope = 'changed';
  const table = rules.tables(body)[0];
  if (!table || table.header[0] !== 'operation') return out;
  out.roles = table.header.slice(1);
  for (const row of table.rows) {
    const read = readOperation(row.cells[0]);
    const cells = {};
    out.roles.forEach((role, index) => {
      cells[role] = plain(row.cells[index + 1]).toLowerCase();
    });
    out.operations.push({ op: read.op, cells, planned: read.planned, route: normalizeRoute(read.op), line: row.line });
  }
  return out;
}

function matrixProblems(designText, add) {
  const found = matrix(designText);
  if (found.operations.length === 0) return;
  if (!found.roles.includes('anonymous')) add('Authorization matrix', found.line, 'needs a column "anonymous"');
  const seen = new Set();
  for (const item of found.operations) {
    if (!item.route && !COMMAND.test(item.op)) add('Authorization matrix', item.line, `operation "${item.op}" must be "METHOD /path" or a named command`);
    const key = item.route || item.op.toLowerCase();
    if (seen.has(key)) add('Authorization matrix', item.line, `operation "${item.op}" is listed twice`);
    seen.add(key);
    for (const role of found.roles) {
      if (!CELLS.includes(item.cells[role])) add('Authorization matrix', item.line, `${item.op} x ${role}: the cell must be allow, deny, own or tenant`);
    }
  }
}

/**
 * Compare running routes with the matrix.
 * options: { existing, previous: { label, routes } | null }.
 * Returns { running, inMatrix, unknown, notRunning, newSince, since, notVerified }.
 */
function compareRoutes(dumpText, found, baseText, options) {
  const opts = options || {};
  const running = readDump(dumpText);
  const inMatrix = found.operations.filter((item) => item.route);
  const listed = new Set(inMatrix.map((item) => item.route));
  const base = typeof baseText === 'string' ? new Set(readDump(baseText)) : null;
  const existing = Boolean(opts.existing) || found.scope === 'changed';
  const outside = running.filter((route) => !listed.has(route));
  let unknown = outside;
  let notVerified = 0;
  if (base) {
    unknown = outside.filter((route) => !base.has(route));
    notVerified = outside.length - unknown.length;
  } else if (existing) {
    unknown = [];
    notVerified = outside.length;
  }
  const live = new Set(running);
  const notRunning = inMatrix.filter((item) => !live.has(item.route) && !item.planned).map((item) => item.route).sort();
  let since = 'the start';
  let newSince = running;
  if (opts.previous && Array.isArray(opts.previous.routes)) {
    const before = new Set(opts.previous.routes);
    since = opts.previous.label;
    newSince = running.filter((route) => !before.has(route));
  } else if (base) {
    since = 'the baseline';
    newSince = running.filter((route) => !base.has(route));
  } else if (existing) {
    since = 'the plan';
    newSince = running.filter((route) => listed.has(route));
  }
  return { running: running.length, inMatrix: inMatrix.length, unknown, notRunning, newSince, since, notVerified };
}

// #endregion

// #region Lint

function naTables(body) {
  const out = new Set();
  for (const item of body) {
    const m = /^n\/a:\s*(.+?)\s*\((.*)\)\s*$/i.exec(item.text.trim());
    if (m && m[2].trim() !== '') out.add(m[1].toLowerCase());
  }
  return out;
}

function criticalProblems(table, add) {
  const col = (name) => table.header.indexOf(name);
  for (const row of table.rows) {
    const op = plain(row.cells[col('operation')]) || '(no operation)';
    for (const name of ['invariant', 'concurrency mechanism', 'idempotency key']) {
      const cell = plain(row.cells[col(name)]);
      if (cell === '') add('Critical operations', row.line, `${op}: "${name}" is empty`);
      else if (/^-/.test(cell) && !/^-\s*\(\s*\S[^)]*\)\s*$/.test(cell) && !row.cells.some((other) => /\(\s*\S[^)]*\)/.test(other))) {
        add('Critical operations', row.line, `${op}: "${name}" is "-". Write the reason in the row: - (reason)`);
      }
    }
  }
}

function tableProblems(lines, security, spec, na, add) {
  const part = partOf(lines, spec.name, security.start, security.end);
  if (!part) {
    if (!na.has(spec.name.toLowerCase())) add(spec.name, security.line, `the table is missing. Add it or the line "n/a: ${spec.name} (reason)"`);
    return;
  }
  const table = rules.tables(bodyOf(lines, part))[0];
  if (!table || table.rows.length === 0) {
    if (!na.has(spec.name.toLowerCase())) add(spec.name, part.line, `the table has no row. Fill it or write "n/a: ${spec.name} (reason)"`);
    return;
  }
  const missing = spec.columns.filter((name) => !table.header.some((head) => head === name || head.startsWith(name)));
  for (const name of missing) add(spec.name, part.line, `the table has no column "${name}"`);
  if (missing.length > 0) return;
  for (const row of table.rows) {
    if (spec.name !== 'Authorization matrix' && row.cells.some(isPlaceholder)) add(spec.name, row.line, 'the row still holds a placeholder of the template');
  }
  if (spec.name === 'Critical operations') criticalProblems(table, add);
}

/** Lint the "Security" tables of a design text: [{ table, line, msg }]. options: { specLint, tier }. Tier S has no design: no problem. */
function lintSecurity(designText, options) {
  const opts = options || {};
  const out = [];
  if (opts.tier === 'S') return out;
  const add = (table, line, msg) => out.push({ table, line, msg });
  const lines = rules.linesOf(designText);
  const security = partOf(lines, 'Security', 0, lines.length);
  if (!security) {
    add('Security', 0, 'the section "Security" is missing. Copy it from templates/parts/design-security.md');
    return out;
  }
  const na = naTables(bodyOf(lines, security));
  for (const spec of TABLES) tableProblems(lines, security, spec, na, add);
  matrixProblems(designText, add);
  for (const error of (opts.specLint && opts.specLint.errors) || []) {
    if (/^AB-\d{3}$/.test(error.id) && /^(ends as|accepted risk)/.test(error.msg)) add('Abuse cases', error.line, `${error.id}: ${error.msg}`);
  }
  return out;
}

// #endregion

module.exports = { lintSecurity, matrix, compareRoutes, normalizeRoute, readDump, TABLES, CELLS };
