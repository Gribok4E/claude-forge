'use strict';
const fs = require('node:fs');
const path = require('node:path');
const sectiontable = require('./sectiontable');
const otlp = require('./otlp');
const markers = require('./markers');
const launcher = require('./launcher');
const dockerq = require('./dockerq');

const SIGNAL_COLUMNS = ['ID', 'Kind', 'Name', 'Attributes', 'For', 'Alert', 'e2e'];
const HEALTH_COLUMNS = ['Service', 'Live', 'Ready', 'Hard dependencies'];
const KINDS = ['metric', 'log', 'span'];
const METRIC_NAME = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const SECTION_LINES = 40;
const ROWS_PER_REQ = 2;
const TRACE_ID = /^[0-9a-f]{32}$/;
const ERROR_SEVERITY = 17;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const INSTANCE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const AUTO_SCOPE = /^(OpenTelemetry\.|@opentelemetry\/|io\.opentelemetry\.|opentelemetry\.instrumentation|go\.opentelemetry\.io\/|Microsoft\.|System\.|Npgsql)/;
const BINARY_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.webm', '.mp4', '.zip', '.gz', '.tgz', '.pdf', '.woff', '.woff2', '.ico', '.dll', '.exe', '.so', '.dylib']);
const DEFAULTS = { waitMs: 15000, pollMs: 500, downMs: 30000, upMs: 120000, httpMs: 2000, dockerMs: 120000, maxFiles: 2000, traceLines: 40 };
const FIXED_NOT_VERIFIED = [
  'clean machine (tool caches are reused)',
  'other operating systems',
  'production telemetry backend, sampling and alert delivery',
  'real external services (fakes only)',
  'performance and load',
  'upgrade of existing data (migrations run from an empty database only)',
  'git submodules and LFS files in the clean clone',
];

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

function guarded(name) {
  try {
    return require('./' + name);
  } catch (err) {
    return null;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isComment(line) {
  return /^\s*<!--.*-->\s*$/.test(line);
}

// #region Documents

function needFeature(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return ctx.feature;
}

function docRel(ctx, name) {
  return `${ctx.feature.docsRel}/${name}`;
}

function workingText(ctx, name) {
  try {
    return fs.readFileSync(path.join(ctx.feature.docsAbs, name), 'utf8').replace(/^﻿/, '');
  } catch (err) {
    return null;
  }
}

function approvedText(ctx, name) {
  const approved = guarded('approved');
  if (!approved) return null;
  try {
    const found = approved.textOf(ctx, docRel(ctx, name));
    return found ? found.text : null;
  } catch (err) {
    return null;
  }
}

function productKind(ctx) {
  const extra = (ctx.feature.control && ctx.feature.control.extra) || {};
  return extra.productKind === 'cli' || extra.productKind === 'library' ? extra.productKind : 'service';
}

function isService(ctx) {
  return productKind(ctx) === 'service';
}

function milestoneNumber(value) {
  if (Number.isInteger(value)) return value;
  const m = /^[Mm]?(\d{1,2})$/.exec(String(value === undefined || value === null ? '' : value));
  return m ? Number(m[1]) : null;
}

// #endregion

// #region Parse

/** The `Signals:` line of each requirement in a spec text: [{ id, line, ok, fail, none, reason, count, valid, withdrawn }]. */
function parseSpecSignals(specText) {
  const out = [];
  let current = null;
  linesOf(specText).forEach((line, index) => {
    const head = /^#{2,4}\s+(R-\d{3})(?:\s+(.*))?$/.exec(line);
    if (head) {
      current = { id: head[1], line: index + 1, ok: null, fail: null, none: false, reason: null, count: 0, valid: false, withdrawn: /^\(withdrawn\)/.test(head[2] || '') };
      out.push(current);
      return;
    }
    if (/^#{1,3}\s/.test(line)) {
      current = null;
      return;
    }
    const m = current ? /^Signals:\s*(.*)$/.exec(line) : null;
    if (!m) return;
    current.count += 1;
    current.line = index + 1;
    const value = m[1].trim();
    const both = /^ok=(.+?);\s*fail=(.+)$/.exec(value);
    const none = /^none \((.+)\)$/.exec(value);
    current.valid = Boolean(both || none);
    if (both) Object.assign(current, { ok: both[1].trim(), fail: both[2].trim() });
    if (none) Object.assign(current, { none: true, reason: none[1].trim() });
  });
  return out;
}

function linesOf(text) {
  return String(text === null || text === undefined ? '' : text).replace(/^﻿/, '').split(/\r?\n/);
}

function cellsOf(line) {
  const text = String(line).trim();
  if (!text.startsWith('|')) return null;
  const cells = [];
  let current = '';
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] === '\\' && text[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (text[i] === '|') {
      cells.push(current.trim());
      current = '';
    } else {
      current += text[i];
    }
  }
  if (current.trim() !== '') cells.push(current.trim());
  return cells;
}

function tablesIn(lines, baseLine) {
  const out = [];
  let current = null;
  lines.forEach((line, index) => {
    const cells = cellsOf(line);
    if (cells === null) {
      current = null;
    } else if (current === null) {
      current = { line: baseLine + index + 1, headers: cells, rows: [] };
      out.push(current);
    } else if (!cells.every((cell) => /^:?-+:?$/.test(cell))) {
      const row = { line: baseLine + index + 1, cells: {} };
      current.headers.forEach((header, at) => {
        row.cells[header.toLowerCase()] = cells[at] === undefined ? '' : cells[at];
      });
      current.rows.push(row);
    }
  });
  return out;
}

function tableWith(tables, wanted) {
  return tables.find((item) => wanted.every((name) => item.headers.some((header) => header.toLowerCase() === name.toLowerCase()))) || null;
}

function sameColumns(headers, wanted) {
  return headers.length === wanted.length && wanted.every((name, at) => headers[at].toLowerCase() === name.toLowerCase());
}

function splitOutsideBraces(text) {
  const out = [];
  let depth = 0;
  let current = '';
  for (const ch of text) {
    if (ch === '{') depth += 1;
    if (ch === '}') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) {
      out.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current.trim());
  return out.filter((item) => item !== '');
}

function parseAttributes(cell) {
  const attributes = {};
  const text = String(cell || '').trim();
  if (text === '' || text === '-') return attributes;
  for (const token of splitOutsideBraces(text)) {
    const closed = /^([A-Za-z_][\w.-]*)\{([^}]*)\}$/.exec(token);
    if (closed) attributes[closed[1]] = closed[2].split('|').map((item) => item.trim()).filter((item) => item !== '');
    else attributes[token.split(/\s/)[0]] = null;
  }
  return attributes;
}

function listCell(cell) {
  return String(cell || '').split(/[,\s]+/).map((item) => item.trim()).filter((item) => item !== '' && item !== '-' && !/^none$/i.test(item));
}

function signalRow(row, add) {
  const c = row.cells;
  const id = c.id || '';
  const out = { id, line: row.line, kind: (c.kind || '').toLowerCase(), name: c.name || '', attributes: parseAttributes(c.attributes), for: listCell(c.for), alert: null, e2e: 'yes', reason: null };
  if (!/^S-\d{3}$/.test(id)) add(id, row.line, `"${id}" is not a signal ID (S-nnn)`);
  if (!KINDS.includes(out.kind)) add(id, row.line, `Kind "${c.kind || ''}" is not metric, log or span`);
  if (out.name === '') add(id, row.line, 'the Name cell is empty');
  if (!/^(no|-|)$/i.test(c.alert || '')) out.alert = c.alert;
  const no = /^no\s*\((.+)\)$/i.exec(c.e2e || '');
  if (no) Object.assign(out, { e2e: 'no', reason: no[1].trim() });
  else if (/^no$/i.test(c.e2e || '')) add(id, row.line, 'e2e "no" needs a reason: no (<reason>)');
  else if (!/^yes$/i.test(c.e2e || '')) add(id, row.line, `e2e "${c.e2e || ''}" is not "yes" or "no (<reason>)"`);
  if (/^no/i.test(c.e2e || '')) out.e2e = 'no';
  return out;
}

function rowProblems(rows, add) {
  const names = new Map();
  for (const row of rows) {
    if (names.has(row.name) && row.name !== '') add(row.id, row.line, `name "${row.name}" is also the name of ${names.get(row.name)}`);
    else names.set(row.name, row.id);
    if (row.kind !== 'metric') continue;
    if (!METRIC_NAME.test(row.name)) add(row.id, row.line, `metric name "${row.name}" must be lower case with dots (a.b_c)`);
    for (const key of Object.keys(row.attributes)) {
      if (row.attributes[key] === null || row.attributes[key].length === 0) add(row.id, row.line, `attribute "${key}" has no closed list: write ${key}{a|b}`);
    }
  }
}

/** The short form of a section body: 'na' (the one line `n/a: <reason>`), 'inherits' (first line `inherits: architecture`) or null. */
function sectionForm(lines) {
  const content = lines.filter((line) => line.trim() !== '' && !isComment(line)).map((line) => line.trim());
  if (content.length === 1 && /^n\/a:\s*\S/.test(content[0])) return 'na';
  if (content.length > 0 && /^inherits:\s*architecture\s*$/.test(content[0])) return 'inherits';
  return null;
}

/**
 * The "Observability" section of a design text: { mode, rows, health, alerts, problems, startLine, size, hasHealth, na, inherits }.
 * @remarks `problems` holds only what this section shows alone: [{ id, line, text }]. Checks against other documents are in `lint`. A section with the one line `n/a: <reason>` has no problem and no row. A section that starts with `inherits: architecture` may leave out the Mode line and the tables.
 */
function parseSignalTable(designText) {
  const problems = [];
  const add = (id, line, text) => problems.push({ id: id || '', line, text });
  const out = { mode: null, rows: [], health: [], alerts: [], problems, startLine: 0, size: 0, hasHealth: false, na: false, inherits: false };
  const sec = sectiontable.section(designText, 'Observability');
  if (!sec) {
    add('', 0, 'section "Observability" is missing');
    return out;
  }
  out.startLine = sec.startLine;
  out.size = sec.lines.filter((line) => line.trim() !== '' && !isComment(line)).length;
  const form = sectionForm(sec.lines);
  out.na = form === 'na';
  out.inherits = form === 'inherits';
  if (out.na) return out;
  sec.lines.forEach((line, index) => {
    const mode = /^Mode:\s*(.*)$/.exec(line.trim());
    if (!mode || out.mode !== null) return;
    out.mode = mode[1].trim();
    if (out.mode !== 'build' && out.mode !== 'adopt') add('', sec.startLine + index + 1, `Mode "${out.mode}" is not "build" or "adopt"`);
  });
  if (out.mode === null && !out.inherits) add('', sec.startLine, 'the line "Mode: build" or "Mode: adopt" is missing');
  for (const line of sec.lines) {
    const m = /^[-*]\s+(.+?):\s*(ops\/\S+)\s*$/.exec(line.trim());
    if (m) out.alerts.push({ name: m[1].trim(), path: m[2] });
  }
  const tables = tablesIn(sec.lines, sec.startLine);
  const signals = tableWith(tables, ['ID', 'Kind']);
  if (!signals) {
    if (!out.inherits) add('', sec.startLine, 'the Signals table is missing (columns: ' + SIGNAL_COLUMNS.join(' | ') + ')');
  } else {
    if (!sameColumns(signals.headers, SIGNAL_COLUMNS)) add('', signals.line, 'the Signals table must have the columns ' + SIGNAL_COLUMNS.join(' | '));
    out.rows = signals.rows.map((row) => signalRow(row, add));
    rowProblems(out.rows, add);
  }
  const health = tableWith(tables, ['Service', 'Live']);
  if (health) {
    out.hasHealth = true;
    if (!sameColumns(health.headers, HEALTH_COLUMNS)) add('', health.line, 'the health table must have the columns ' + HEALTH_COLUMNS.join(' | '));
    out.health = health.rows.map((row) => ({
      service: row.cells.service || '', live: row.cells.live || '', ready: row.cells.ready || '',
      dependencies: listCell(row.cells['hard dependencies']), line: row.line,
    }));
  }
  return out;
}

/** architecture.md of the program of this feature (approved text first, then the working file), or null. */
function architectureText(ctx) {
  const program = guarded('program');
  if (!program || typeof program.programOf !== 'function') return null;
  let found;
  try {
    found = program.programOf(ctx);
  } catch (err) {
    return null;
  }
  if (!found || found.own) return null;
  const rel = `${found.docsRel}/architecture.md`.split('/');
  for (const file of [path.join(found.dir, 'approved', 'product', ...rel), path.join(ctx.repo.top, ...rel)]) {
    try {
      return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    } catch (err) {
      continue;
    }
  }
  return null;
}

function mergeBy(base, own, key) {
  const names = new Set(own.map((item) => String(item[key]).toLowerCase()));
  return base.filter((item) => !names.has(String(item[key]).toLowerCase())).concat(own);
}

/**
 * The signal parts of a design text with the inherited rows of the program: parseSignalTable(designText) plus `merged`.
 * @remarks Only a section that starts with `inherits: architecture` reads architecture.md. A row of the feature replaces the program row with the same ID, service or alert name. `merged` is false when no architecture.md with an "Observability" section was found; then only the rows of the feature are in the result.
 */
function designSignals(ctx, designText) {
  const own = Object.assign(parseSignalTable(designText), { merged: false });
  if (!own.inherits) return own;
  const baseText = architectureText(ctx);
  const base = baseText === null ? null : parseSignalTable(baseText);
  if (!base || base.startLine === 0 || base.na || base.inherits) return own;
  return Object.assign(own, {
    merged: true, mode: own.mode === null ? base.mode : own.mode, rows: mergeBy(base.rows, own.rows, 'id'),
    health: mergeBy(base.health, own.health, 'service'), alerts: mergeBy(base.alerts, own.alerts, 'name'), hasHealth: own.hasHealth || base.hasHealth,
  });
}

/**
 * The components the design lint compares with: null (no section), false (cannot be checked) or [{ name, role, line }].
 * @remarks false is for a "Local stack" section with `n/a: <reason>`, or with `inherits: architecture` when no architecture.md was found.
 */
function designStack(ctx, designText) {
  const sec = sectiontable.section(designText, 'Local stack');
  if (!sec) return null;
  const form = sectionForm(sec.lines);
  if (form === 'na') return false;
  const own = localStack(designText) || [];
  if (form !== 'inherits') return own;
  const baseText = architectureText(ctx);
  const base = baseText === null ? null : localStack(baseText);
  return base ? mergeBy(base, own, 'name') : false;
}

/** The components of the "Local stack" section: null (no section) or [{ name, role, line }]. */
function localStack(designText) {
  const sec = sectiontable.section(designText, 'Local stack');
  if (!sec) return null;
  const found = tableWith(tablesIn(sec.lines, sec.startLine), ['Component', 'Role']);
  if (!found) return [];
  return found.rows.map((row) => ({ name: row.cells.component || '', role: (row.cells.role || '').toLowerCase(), line: row.line }));
}

// #endregion

// #region Lint

function refuseLint(file, gate) {
  return fail('ESIGNALSFILE', `signals lint: ${file} not found for gate ${gate}.`, { file });
}

function collector(file) {
  const problems = [];
  const warnings = [];
  const item = (level, id, line, text) => ({ id: id || '', file, line: line || 0, text, msg: line ? `${text} (line ${line})` : text, level });
  return {
    problems, warnings,
    add: (id, line, text) => problems.push(item('error', id, line, text)),
    warn: (id, line, text) => warnings.push(item('warn', id, line, text)),
  };
}

function changedReqs(ctx, specText) {
  const specdoc = guarded('specdoc');
  const git = guarded('git');
  const rel = docRel(ctx, 'spec.md');
  let before = approvedText(ctx, 'spec.md');
  const base = ctx.feature.control.base && ctx.feature.control.base.sha;
  if (before === null && git && base) {
    const shown = git.git(ctx.repo.top, ['show', `${base}:${rel}`]);
    if (shown.code === 0) before = shown.stdout;
  }
  if (before === null || !specdoc || typeof specdoc.diffIds !== 'function') return null;
  const diff = specdoc.diffIds(before, specText);
  const ids = new Set();
  for (const id of diff.added.concat(diff.changed)) {
    const m = /^(?:R|AC)-(\d{3})/.exec(id);
    if (m) ids.add('R-' + m[1]);
  }
  return ids;
}

function lintSpec(ctx) {
  const rel = docRel(ctx, 'spec.md');
  const text = workingText(ctx, 'spec.md');
  if (text === null) throw refuseLint(rel, 'spec');
  const c = collector(rel);
  const only = ctx.feature.control.tier === 'S' ? changedReqs(ctx, text) : null;
  for (const req of parseSpecSignals(text)) {
    if (req.withdrawn || (only !== null && !only.has(req.id))) continue;
    if (req.count === 0) c.add(req.id, req.line, `${req.id} has no "Signals:" line`);
    else if (req.count > 1) c.add(req.id, req.line, `${req.id} has ${req.count} "Signals:" lines, exactly one is allowed`);
    else if (!req.valid) c.add(req.id, req.line, `${req.id}: write "Signals: ok=<words>; fail=<words>" or "Signals: none (<reason>)"`);
  }
  return c;
}

function lintDesign(ctx) {
  const rel = docRel(ctx, 'design.md');
  const text = workingText(ctx, 'design.md');
  if (text === null) throw refuseLint(rel, 'design');
  const c = collector(rel);
  const parsed = designSignals(ctx, text);
  parsed.problems.forEach((item) => c.add(item.id, item.line, item.text));
  if (parsed.startLine === 0 || parsed.na || (parsed.inherits && !parsed.merged)) return c;
  if (parsed.size > SECTION_LINES) c.add('', parsed.startLine, `section "Observability" has ${parsed.size} lines, at most ${SECTION_LINES}`);
  const used = new Map();
  for (const row of parsed.rows) {
    for (const target of row.for) used.set(target, (used.get(target) || 0) + 1);
  }
  const specText = workingText(ctx, 'spec.md');
  for (const req of specText === null ? [] : parseSpecSignals(specText)) {
    if (!req.withdrawn && req.valid && !req.none && !used.has(req.id)) c.add(req.id, 0, `${req.id} has signals in spec.md but no row names it in "For"`);
  }
  for (const [target, count] of used) {
    if (/^R-\d{3}$/.test(target) && count > ROWS_PER_REQ) c.warn(target, 0, `${target} has ${count} signal rows, more than ${ROWS_PER_REQ}`);
  }
  if (!isService(ctx)) return c;
  const stack = designStack(ctx, text);
  if (stack === null) c.add('', 0, 'section "Local stack" is missing: services and dependencies cannot be checked');
  const names = new Set((stack || []).map((item) => item.name));
  for (const app of (stack || []).filter((item) => item.role === 'app')) {
    if (!used.has('service:' + app.name)) c.add('', app.line, `service ${app.name} has no signal row with "For: service:${app.name}"`);
  }
  if (!parsed.hasHealth) c.add('', parsed.startLine, 'the health table is missing (columns: ' + HEALTH_COLUMNS.join(' | ') + ')');
  for (const row of parsed.health) {
    for (const dep of row.dependencies) {
      if (Array.isArray(stack) && !names.has(dep)) c.add('', row.line, `hard dependency "${dep}" of ${row.service} is not a component of "Local stack"`);
    }
  }
  return c;
}

function globMatches(glob, file) {
  const source = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*\/?/g, '\u0000').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]').replace(/\u0000/g, '.*');
  return new RegExp('^' + source + '$').test(file);
}

function coverageMap(ctx, planText) {
  const plandoc = guarded('plandoc');
  if (!plandoc) return {};
  try {
    return plandoc.coverage(planText, [], { tier: ctx.feature.control.tier === 'S' ? 'S' : 'M', known: [] }).map || {};
  } catch (err) {
    return {};
  }
}

function planParts(planText) {
  const plandoc = guarded('plandoc');
  const out = { verify: {}, tasks: [] };
  if (!plandoc) return out;
  try {
    out.verify = plandoc.parseVerify(planText).verify || {};
    out.tasks = plandoc.parseTasks(planText) || [];
  } catch (err) {
    return out;
  }
  return out;
}

function alertProblem(row, parsed, tasks, at) {
  const entry = parsed.alerts.find((item) => item.name.toLowerCase() === row.alert.toLowerCase());
  if (!entry || !entry.path.startsWith('ops/alerts/')) return `${row.id}: alert "${row.alert}" has no rule file under ops/alerts/ in the "Alerts" list of design.md`;
  const task = tasks.find((item) => {
    const n = milestoneNumber(item.milestone);
    const files = Array.isArray(item.files) ? item.files : String(item.files || '').split(/[,\s]+/);
    return n !== null && at !== null && n <= at && files.some((glob) => glob !== '' && globMatches(glob, entry.path));
  });
  return task ? null : `${row.id}: no task in or before M${at === null ? '?' : at} has the rule file ${entry.path} in "files"`;
}

function lintPlan(ctx) {
  const rel = docRel(ctx, 'plan.md');
  const text = workingText(ctx, 'plan.md');
  if (text === null) throw refuseLint(rel, 'plan');
  const designText = workingText(ctx, 'design.md');
  if (designText === null) throw refuseLint(docRel(ctx, 'design.md'), 'plan');
  const c = collector(rel);
  const parsed = designSignals(ctx, designText);
  const map = coverageMap(ctx, text);
  const parts = planParts(text);
  for (const row of parsed.rows) {
    const cover = map[row.id];
    if (!cover || !cover.milestone) c.add(row.id, 0, `${row.id} is not in the coverage map of a milestone`);
    if (row.alert === null) continue;
    const problem = alertProblem(row, parsed, parts.tasks, cover ? milestoneNumber(cover.milestone) : null);
    if (problem) c.add(row.id, 0, problem);
  }
  if (isService(ctx)) {
    for (const key of ['tap', 'monitor-ui']) {
      if (!parts.verify[key]) c.add('', 0, `the verify block has no "${key}:" line`);
    }
  }
  return c;
}

/**
 * Lint the signal parts of the working documents of a gate: { ok, gate, problems, warnings, refused }.
 * @remarks A missing document does not throw: the result is red, `refused` holds the refusal text and `problems` holds it as one item. It appends no event; the command does.
 */
function lint(ctx, gate) {
  needFeature(ctx);
  const runs = { spec: lintSpec, design: lintDesign, plan: lintPlan };
  if (!runs[gate]) throw fail('EGATE', `signals lint: unknown gate "${gate}" (spec, design or plan)`, { exit: 2 });
  try {
    const c = runs[gate](ctx);
    return { ok: c.problems.length === 0, gate, problems: c.problems, warnings: c.warnings, refused: null };
  } catch (err) {
    if (err.code !== 'ESIGNALSFILE') throw err;
    return { ok: false, gate, problems: [{ id: '', file: err.file, line: 0, text: err.message, msg: err.message, level: 'error' }], warnings: [], refused: err.message };
  }
}

/** The first document gate that is not approved yet: `spec`, `design` or `plan`. */
function defaultGate(ctx) {
  const gates = (ctx.feature.control && ctx.feature.control.gates) || {};
  const tierS = ctx.feature.control.tier === 'S';
  for (const name of tierS ? ['spec'] : ['spec', 'design', 'plan']) {
    if (!gates[name] || !gates[name].approved) return name;
  }
  return tierS ? 'spec' : 'plan';
}

// #endregion

// #region Run file and evidence

/** Read `.dev/run.json` of a checkout: null or the run object. Bad JSON or a schema that is not 1 throws `ERUNJSON`. */
function readRun(top) {
  return launcher.readRun(top);
}

function isLocalUrl(url) {
  try {
    return LOOPBACK.has(new URL(url).hostname.toLowerCase());
  } catch (err) {
    return false;
  }
}

function servicesOf(run) {
  const services = run && run.services && typeof run.services === 'object' ? run.services : {};
  return Object.keys(services).map((name) => Object.assign({ name }, services[name]));
}

function allLocal(run) {
  const urls = servicesOf(run).map((item) => item.url).filter((url) => typeof url === 'string' && url !== '');
  if (typeof run.baseUrl === 'string' && run.baseUrl !== '') urls.push(run.baseUrl);
  return urls.every(isLocalUrl);
}

function inside(top, rel) {
  if (typeof rel !== 'string' || rel === '') return null;
  const file = path.resolve(top, rel);
  const back = path.relative(top, file);
  return back === '' || back.startsWith('..') || path.isAbsolute(back) ? null : file;
}

function treeOf(ctx) {
  try {
    return ctx.live.tree() || null;
  } catch (err) {
    return null;
  }
}

function saveRecord(ctx, kind, record) {
  const store = require('./store');
  const name = `${kind}-${String(record.tree || 'notree').replace(/[^0-9a-f]/gi, '').slice(0, 12) || 'notree'}.json`;
  store.writeJsonAtomic(path.join(ctx.feature.paths.evidence, name), record);
  return 'evidence/' + name;
}

function latestRecord(ctx, kind) {
  let best = null;
  let names = [];
  try {
    names = fs.readdirSync(ctx.feature.paths.evidence).filter((name) => name.startsWith(kind + '-') && name.endsWith('.json'));
  } catch (err) {
    return null;
  }
  for (const name of names) {
    try {
      const record = JSON.parse(fs.readFileSync(path.join(ctx.feature.paths.evidence, name), 'utf8'));
      if (!best || String(record.time) > String(best.time)) best = record;
    } catch (err) {
      continue;
    }
  }
  return best;
}

function nowIso(ctx) {
  const now = typeof ctx.now === 'function' ? ctx.now() : Date.now();
  return new Date(now instanceof Date ? now.getTime() : now).toISOString();
}

// #endregion

// #region Observe

function refuseObserve(text) {
  return fail('EOBSREFUSED', text, { exit: 1 });
}

function toMs(value) {
  if (value === undefined || value === null || value === '') return null;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const ms = Date.parse(String(value));
  return Number.isNaN(ms) ? null : ms;
}

function headTime(ctx) {
  const git = guarded('git');
  if (!git) return null;
  const shown = git.git(ctx.repo.top, ['log', '-1', '--format=%cI', 'HEAD']);
  return shown.code === 0 ? toMs(shown.stdout.trim()) : null;
}

function rowsInScope(parsed, map, upTo) {
  return parsed.rows.filter((row) => {
    const at = map[row.id] ? milestoneNumber(map[row.id].milestone) : null;
    return upTo === null || at === null || at <= upTo;
  });
}

function closedLists(rows) {
  const out = {};
  for (const row of rows) {
    if (row.kind === 'metric') out[row.name] = row.attributes;
  }
  return out;
}

function safeValue(value) {
  const text = markers.mask(String(value));
  return text.length > 40 ? text.slice(0, 37) + '...' : text;
}

async function readSnapshot(tapFile, sinceMs, closed, probeId) {
  const snap = {
    exists: true, lines: 0, cutLastLine: false, brokenLines: [], counted: 0,
    metrics: new Map(), spans: new Set(), logs: new Set(), scopes: new Map(), series: new Set(),
    outside: new Set(), overflow: 0, rawRoutes: new Set(), probeServices: new Set(), probeErrorLog: false,
  };
  const counts = (ms) => sinceMs === null || (ms !== null && ms >= sinceMs);
  const onRecord = (rec) => {
    if (rec.type === 'span') {
      if (!counts(rec.timeMs)) return;
      snap.counted += 1;
      snap.spans.add(rec.name);
      if (probeId && rec.traceId === probeId && rec.service) snap.probeServices.add(rec.service);
    } else if (rec.type === 'log') {
      if (!counts(rec.timeMs)) return;
      snap.counted += 1;
      if (rec.eventName) snap.logs.add(rec.eventName);
      if (probeId && rec.traceId === probeId && rec.severity >= ERROR_SEVERITY) snap.probeErrorLog = true;
    } else if (rec.type === 'metric') {
      const points = rec.points.filter((point) => counts(point.timeMs));
      if (points.length === 0) return;
      snap.counted += points.length;
      snap.metrics.set(rec.name, (snap.metrics.get(rec.name) || 0) + points.length);
      if (!snap.scopes.has(rec.name)) snap.scopes.set(rec.name, rec.scope || '');
      for (const point of points) {
        if (point.overflow) snap.overflow += 1;
        snap.series.add(rec.name + '|' + JSON.stringify(point.attributes));
        const route = point.attributes['http.route'];
        if (typeof route === 'string' && /\/(\d+|[0-9a-f]{8}-[0-9a-f]{4}-)/i.test(route)) snap.rawRoutes.add(safeValue(route));
        const lists = closed[rec.name] || {};
        for (const key of Object.keys(lists)) {
          const value = point.attributes[key];
          if (Array.isArray(lists[key]) && value !== undefined && !lists[key].includes(String(value))) snap.outside.add(`${rec.name} ${key}=${safeValue(value)}`);
        }
      }
    }
  };
  try {
    Object.assign(snap, await otlp.readTap(tapFile, onRecord));
  } catch (err) {
    if (err.code !== 'ENOTAP') throw err;
    snap.exists = false;
  }
  return snap;
}

function seenOf(row, snap) {
  if (row.kind === 'metric') return { seen: (snap.metrics.get(row.name) || 0) > 0, points: snap.metrics.get(row.name) || 0 };
  if (row.kind === 'span') return { seen: snap.spans.has(row.name) };
  return { seen: snap.logs.has(row.name) };
}

function signalStates(rows, snap) {
  return rows.map((row) => {
    if (row.e2e === 'no') return { id: row.id, e2e: 'no', reason: row.reason };
    return Object.assign({ id: row.id, kind: row.kind, name: row.name }, seenOf(row, snap));
  });
}

function walkFiles(dir, out, max) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) walkFiles(full, out, max);
    else if (entry.isFile() && !BINARY_EXT.has(path.extname(entry.name).toLowerCase()) && out.length < max) out.push(full);
  }
}

async function scanMarkers(top, places) {
  const hits = [];
  const counts = {};
  let files = 0;
  for (const place of places) {
    const list = [];
    if (place.file) {
      if (fs.existsSync(place.file)) list.push(place.file);
    } else if (place.dir) {
      walkFiles(place.dir, list, DEFAULTS.maxFiles);
    }
    counts[place.kind] = list.length;
    files += list.length;
    for (const file of list) {
      const rel = path.relative(top, file).split(path.sep).join('/');
      hits.push(...await markers.scanFile(file, { label: rel.startsWith('..') ? path.basename(file) : rel }));
    }
  }
  return { hits, files, counts };
}

function probeOf(top, run) {
  const results = inside(top, typeof run.results === 'string' ? run.results : '.dev/results') || path.join(top, '.dev', 'results');
  try {
    const id = otlp.normTraceId(fs.readFileSync(path.join(results, 'e2e', 'trace-probe.txt'), 'utf8').trim());
    return { exists: true, id: TRACE_ID.test(id) ? id : null };
  } catch (err) {
    return { exists: false, id: null };
  }
}

function probeProblems(probe, need, parsed, snap) {
  if (!probe.exists) return need ? ['trace probe: .dev/results/e2e/trace-probe.txt is missing'] : [];
  if (probe.id === null) return ['trace probe: trace-probe.txt does not hold a 32-hex trace id'];
  const out = [];
  for (const row of parsed.health) {
    if (!snap.probeServices.has(row.service)) out.push(`trace probe: no span of ${row.service} has the trace id`);
  }
  if (!snap.probeErrorLog) out.push('trace probe: no error log (severity 17 or higher) has the trace id');
  return out;
}

function unlistedMetrics(snap, parsed) {
  const named = new Set(parsed.rows.filter((row) => row.kind === 'metric').map((row) => row.name));
  return [...snap.scopes.keys()].filter((name) => !named.has(name) && !AUTO_SCOPE.test(snap.scopes.get(name))).sort();
}

function requirementsNotSeen(ctx, parsed, states) {
  const seen = new Set();
  const all = new Set();
  const byId = new Map(states.map((item) => [item.id, item]));
  for (const row of parsed.rows) {
    for (const target of row.for.filter((item) => /^R-\d{3}$/.test(item))) {
      all.add(target);
      if (byId.get(row.id) && byId.get(row.id).seen) seen.add(target);
    }
  }
  const specText = approvedText(ctx, 'spec.md');
  for (const req of specText === null ? [] : parseSpecSignals(specText)) {
    if (!req.withdrawn) all.add(req.id);
  }
  return [...all].filter((id) => !seen.has(id)).sort();
}

function memoryInUse(env) {
  try {
    return dockerq.memoryInUse(env);
  } catch (err) {
    return null;
  }
}

function finishObserve(ctx, record, counts) {
  record.time = nowIso(ctx);
  const file = saveRecord(ctx, 'signals-observe', record);
  ctx.append('signals.observed', {
    ok: record.result !== 'red', result: record.result, tree: record.tree, milestone: milestoneNumber(record.milestone),
    seen: counts.seen, skipped: counts.skipped, markerHits: record.markers.length, leaks: record.markers.length, record: file,
  });
  return Object.assign(record, { record: file });
}

function emptyObserve(ctx, milestone) {
  return {
    kind: 'signals-observe', schema: 1, result: 'green', tree: treeOf(ctx), milestone: milestone === null ? null : 'M' + milestone,
    tap: { lines: 0, cutLastLine: false }, signals: [], traceProbe: null, markers: [], outsideLists: [], overflow: 0, unlisted: [],
    report: { series: 0, rawRoutes: [], ramBytes: null, startMs: null }, notVerified: [], problems: [], waitedMs: 0, scanned: { files: 0, counts: {} },
  };
}

function markerPlaces(top, run, tapFile, bundleDir) {
  const places = [];
  if (tapFile) places.push({ kind: 'tap', file: tapFile });
  places.push({ kind: 'logs', dir: inside(top, run && typeof run.logs === 'string' ? run.logs : '.dev/logs') || path.join(top, '.dev', 'logs') });
  places.push({ kind: 'results', dir: inside(top, run && typeof run.results === 'string' ? run.results : '.dev/results') || path.join(top, '.dev', 'results') });
  if (bundleDir) places.push({ kind: 'bundle', dir: path.resolve(top, bundleDir) });
  return places;
}

async function addMarkers(record, top, places) {
  const scan = await scanMarkers(top, places);
  record.markers = scan.hits;
  record.scanned = { files: scan.files, counts: scan.counts };
  if (scan.hits.length > 0) record.problems.push(`${scan.hits.length} marker ${scan.hits.length === 1 ? 'hit' : 'hits'} (personal data or a secret in the output)`);
}

async function observeOutputOnly(ctx, milestone, options) {
  const record = emptyObserve(ctx, milestone);
  record.notVerified.push(`signals in a tap (${productKind(ctx)} product: only the captured output is scanned)`);
  await addMarkers(record, ctx.repo.top, markerPlaces(ctx.repo.top, null, null, options.bundleDir));
  record.result = record.problems.length > 0 ? 'red' : 'green';
  return finishObserve(ctx, record, { seen: 0, skipped: 0 });
}

function observeInputs(ctx, options) {
  const top = ctx.repo.top;
  const tierS = ctx.feature.control.tier === 'S';
  const run = readRun(top);
  if (run === null) throw refuseObserve('signals observe: the stack is not up (.dev/run.json is missing). Run ./dev up and ./dev e2e first.');
  const started = toMs(run.startedAt);
  const head = headTime(ctx);
  if (started !== null && head !== null && started < head) {
    throw refuseObserve(`signals observe: the stack was started before the last commit (${run.startedAt}). Run ./dev down, ./dev up and ./dev e2e again.`);
  }
  const tapFile = inside(top, run.tap);
  if (tapFile === null && !tierS) throw refuseObserve('signals observe: no tap in .dev/run.json. Not verified.');
  const designText = approvedText(ctx, 'design.md');
  if (designText === null && !tierS) throw refuseObserve('signals observe: no approved design.md. Approve the design gate first.');
  const planText = approvedText(ctx, 'plan.md');
  const sinceMs = toMs(options.since);
  return {
    top, tierS, run, tapFile, planText,
    parsed: designText === null ? { rows: [], health: [], alerts: [], problems: [] } : designSignals(ctx, designText),
    sinceMs: sinceMs === null ? started : sinceMs,
  };
}

function judgeTap(record, snap) {
  if (!snap.exists || snap.counted === 0) record.problems.push('no telemetry in the tap');
  for (const line of snap.brokenLines) record.problems.push(`tap is corrupt at line ${line}`);
  for (const item of record.signals) {
    if (item.e2e !== 'no' && !item.seen) record.problems.push(`${item.id} ${item.kind} "${item.name}" was not seen in the tap`);
  }
  for (const item of record.outsideLists) record.problems.push(`value outside the closed list: ${item}`);
  if (record.overflow > 0) record.problems.push(`${record.overflow} data ${record.overflow === 1 ? 'point' : 'points'} with otel.metric.overflow`);
}

/**
 * Check the signals of the e2e run in the tap and scan the output for markers: Promise of the record.
 * @remarks Writes `evidence/signals-observe-<tree>.json` and appends `signals.observed`. Refusals throw `EOBSREFUSED`. Tier S without a tap or without a running stack gives a record with `result: "skipped"`. A tap record without a time does not count when `since` is known.
 */
async function observe(ctx, options) {
  needFeature(ctx);
  const opts = Object.assign({}, options);
  let upTo = milestoneNumber(opts.milestone);
  if (upTo === null && opts.milestone === undefined) upTo = milestoneNumber(ctx.state().milestone);
  if (!isService(ctx)) return observeOutputOnly(ctx, upTo, opts);
  if (ctx.feature.control.tier === 'S' && readRun(ctx.repo.top) === null) {
    const none = Object.assign(emptyObserve(ctx, upTo), { result: 'skipped', reason: 'signals observe: the stack is not up, so there is no tap. Not verified.' });
    none.notVerified.push('signals in the tap (the stack is not up)');
    return finishObserve(ctx, none, { seen: 0, skipped: 0 });
  }
  const input = observeInputs(ctx, opts);
  const record = emptyObserve(ctx, upTo);
  if (input.tapFile === null) {
    Object.assign(record, { result: 'skipped', reason: 'signals observe: no tap in .dev/run.json. Not verified.' });
    record.notVerified.push('signals in the tap (no tap in .dev/run.json)');
    return finishObserve(ctx, record, { seen: 0, skipped: 0 });
  }
  const rows = rowsInScope(input.parsed, input.planText === null ? {} : coverageMap(ctx, input.planText), upTo);
  const probe = probeOf(input.top, input.run);
  const waitMs = Number.isFinite(opts.waitMs) ? Math.max(0, opts.waitMs) : DEFAULTS.waitMs;
  const startedAt = Date.now();
  let snap = null;
  for (;;) {
    snap = await readSnapshot(input.tapFile, input.sinceMs, closedLists(rows), probe.id);
    record.signals = signalStates(rows, snap);
    const left = startedAt + waitMs - Date.now();
    if (left <= 0 || (snap.counted > 0 && record.signals.every((item) => item.e2e === 'no' || item.seen))) break;
    await sleep(Math.min(opts.pollMs || DEFAULTS.pollMs, left));
  }
  record.waitedMs = Date.now() - startedAt;
  record.tap = { lines: snap.lines, cutLastLine: snap.cutLastLine };
  record.outsideLists = [...snap.outside].sort();
  record.overflow = snap.overflow;
  judgeTap(record, snap);
  const needProbe = !input.tierS && (upTo === null || upTo >= 1);
  if (probe.exists) record.traceProbe = { id: probe.id, services: [...snap.probeServices].sort(), errorLog: snap.probeErrorLog };
  record.problems.push(...probeProblems(probe, needProbe, input.parsed, snap));
  await addMarkers(record, input.top, markerPlaces(input.top, input.run, input.tapFile, opts.bundleDir));
  record.unlisted = unlistedMetrics(snap, input.parsed);
  record.report = { series: snap.series.size, rawRoutes: [...snap.rawRoutes].sort(), ramBytes: memoryInUse(opts.env || ctx.env), startMs: null };
  record.notVerified = requirementsNotSeen(ctx, input.parsed, record.signals);
  record.result = record.problems.length > 0 ? 'red' : 'green';
  const skipped = record.signals.filter((item) => item.e2e === 'no').length;
  return finishObserve(ctx, record, { seen: record.signals.filter((item) => item.seen).length, skipped });
}

/** The output lines of an observe record. A marker value is never in them. */
function observeLines(record) {
  const total = record.signals.length;
  const skipped = record.signals.filter((item) => item.e2e === 'no').length;
  const seen = record.signals.filter((item) => item.seen).length;
  const head = `signals observe ${record.result}  ${record.milestone || '-'}  ${total} signals: ${seen} seen, ${skipped} "e2e: no"  waited ${Math.round(record.waitedMs / 1000)} s`;
  const lines = [head];
  if (record.reason) lines.push(' ' + record.reason);
  for (const text of record.problems.slice(0, 12)) lines.push(' red: ' + text);
  if (record.problems.length > 12) lines.push(` red: ... and ${record.problems.length - 12} more`);
  if (record.traceProbe) lines.push(` trace probe: ${record.traceProbe.id || 'bad id'} in ${record.traceProbe.services.join(', ') || 'no service'}; error log ${record.traceProbe.errorLog ? 'found' : 'missing'}`);
  lines.push(` markers: ${record.markers.length} hits in ${record.scanned.files} files`);
  for (const hit of record.markers.slice(0, 8)) lines.push(`  ${hit.file}:${hit.line} ${hit.class}`);
  if (record.markers.length > 8) lines.push(`  ... and ${record.markers.length - 8} more`);
  lines.push(` closed lists: ${record.outsideLists.length === 0 ? 'ok' : record.outsideLists.length + ' outside'}   overflow: ${record.overflow}`);
  if (record.unlisted.length > 0) lines.push(' unlisted product metrics (veto list): ' + record.unlisted.slice(0, 10).join(', '));
  const ram = record.report.ramBytes === null ? 'RAM not measured' : `RAM ${(record.report.ramBytes / 1e9).toFixed(1)} GB`;
  lines.push(` report: ${record.report.series} series, ${ram}${record.report.rawRoutes.length > 0 ? ', raw ids in http.route: ' + record.report.rawRoutes.length : ''}`);
  if (record.notVerified.length > 0) {
    const ids = record.notVerified.filter((item) => /^R-\d{3}$/.test(item));
    const other = record.notVerified.filter((item) => !/^R-\d{3}$/.test(item));
    if (ids.length > 0) lines.push(` not verified: ${ids.slice(0, 12).join(', ')}${ids.length > 12 ? ', ...' : ''} ${ids.length === 1 ? 'has' : 'have'} no executed e2e path`);
    for (const text of other) lines.push(' not verified: ' + text);
  }
  return lines;
}

// #endregion

// #region Drill

function refuseDrill(text, skipped) {
  return fail('EDRILLREFUSED', text, { exit: skipped ? 0 : 1, skipped: Boolean(skipped) });
}

function httpStatus(url, timeoutMs) {
  return new Promise((resolve) => {
    let target = null;
    try {
      target = new URL(url);
    } catch (err) {
      resolve(0);
      return;
    }
    if (!LOOPBACK.has(target.hostname.toLowerCase()) || !/^https?:$/.test(target.protocol)) {
      resolve(0);
      return;
    }
    const lib = target.protocol === 'https:' ? require('node:https') : require('node:http');
    const req = lib.get(target, { timeout: timeoutMs, agent: false }, (res) => {
      res.resume();
      resolve(res.statusCode || 0);
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(0));
  });
}

async function pollUntil(check, deadlineMs, pollMs) {
  const started = Date.now();
  for (;;) {
    if (await check()) return { ok: true, ms: Date.now() - started };
    const left = started + deadlineMs - Date.now();
    if (left <= 0) return { ok: false, ms: Date.now() - started };
    await sleep(Math.min(pollMs, left));
  }
}

function joinUrl(base, suffix) {
  return String(base).replace(/\/+$/, '') + '/' + String(suffix || '').replace(/^\/+/, '');
}

function drillTargets(run, parsed) {
  const services = run.services || {};
  const apps = [];
  for (const row of parsed.health) {
    const svc = services[row.service];
    if (!svc || typeof svc.url !== 'string') throw refuseDrill(`signals drill: service "${row.service}" of the health table has no URL in .dev/run.json.`);
    apps.push({
      name: row.service, dependencies: row.dependencies,
      live: joinUrl(svc.url, svc.live || row.live), ready: joinUrl(svc.url, svc.ready || row.ready),
    });
  }
  for (const app of apps) {
    for (const dep of app.dependencies) {
      if (!services[dep]) throw refuseDrill(`signals drill: hard dependency "${dep}" is not a service in .dev/run.json.`);
    }
  }
  return apps;
}

function composer(ctx, run, opts) {
  const proc = require('./proc');
  const env = opts.env || ctx.env || {};
  const stopped = new Set();
  const call = (verb, service) => proc.run('docker', ['compose', '-p', run.instance, verb, service], { env, timeoutMs: opts.dockerMs, cwd: ctx.repo.top });
  return {
    stopped,
    stop(service) {
      stopped.add(service);
      return call('stop', service).code === 0;
    },
    start(service) {
      const ok = call('start', service).code === 0;
      if (ok) stopped.delete(service);
      return ok;
    },
    restore() {
      const failed = [];
      for (const service of [...stopped]) {
        let ok = false;
        try {
          ok = call('start', service).code === 0;
        } catch (err) {
          ok = false;
        }
        if (ok) stopped.delete(service);
        else failed.push(service);
      }
      return failed;
    },
  };
}

async function drillDependency(dep, apps, compose, opts) {
  const users = apps.filter((app) => app.dependencies.includes(dep));
  const out = { service: dep, ready503AfterMs: null, liveStayed200: false, backAfterMs: null, ok: false };
  if (!compose.stop(dep)) return Object.assign(out, { error: 'docker compose stop failed' });
  const down = await pollUntil(async () => {
    for (const app of users) {
      if ((await httpStatus(app.ready, opts.httpMs)) !== 503 || (await httpStatus(app.live, opts.httpMs)) !== 200) return false;
    }
    return true;
  }, opts.downMs, opts.pollMs);
  if (down.ok) Object.assign(out, { ready503AfterMs: down.ms, liveStayed200: true });
  if (!compose.start(dep)) return Object.assign(out, { error: 'docker compose start failed' });
  const back = await pollUntil(async () => {
    for (const app of users) {
      if ((await httpStatus(app.ready, opts.httpMs)) !== 200) return false;
    }
    return true;
  }, opts.upMs, opts.pollMs);
  if (back.ok) out.backAfterMs = back.ms;
  out.ok = down.ok && back.ok;
  return out;
}

function smokePath(ctx) {
  const planText = approvedText(ctx, 'plan.md');
  if (planText === null) return null;
  const smoke = planParts(planText).verify.smoke;
  const first = Array.isArray(smoke) ? smoke[0] : smoke;
  return typeof first === 'string' && first.trim() !== '' ? first.trim() : null;
}

async function smokeOk(ctx, apps, smoke, opts) {
  if (smoke !== null) {
    const env = Object.assign({}, opts.env || ctx.env || process.env);
    const result = await launcher.runVerb(ctx.repo.top, 'e2e', { args: ['--only', smoke], env, timeoutMs: opts.smokeMs || 600000 });
    return { ran: 'e2e', ok: result.code === 0 };
  }
  for (const app of apps) {
    if ((await httpStatus(app.ready, opts.httpMs)) !== 200) return { ran: 'ready', ok: false };
  }
  return { ran: 'ready', ok: true };
}

async function drillMonitoring(ctx, run, apps, compose, opts) {
  const monitors = servicesOf(run).filter((item) => item.role === 'telemetry' || item.role === 'monitor-ui');
  const out = { stopped: monitors.map((item) => item.name), smoke: null, ok: true, uiBack: true };
  if (monitors.length === 0) return Object.assign(out, { ok: false, uiBack: false, error: 'no service with the role telemetry or monitor-ui in .dev/run.json' });
  let stoppedAll = true;
  for (const item of monitors) stoppedAll = compose.stop(item.name) && stoppedAll;
  const smoke = smokePath(ctx);
  const ran = stoppedAll ? await smokeOk(ctx, apps, smoke, opts) : { ran: null, ok: false };
  out.smoke = ran.ran === 'e2e' ? smoke : null;
  out.smokeBy = ran.ran;
  let startedAll = true;
  for (const item of monitors) startedAll = compose.start(item.name) && startedAll;
  const uis = monitors.filter((item) => item.role === 'monitor-ui' && typeof item.url === 'string');
  const back = startedAll && uis.length > 0
    ? await pollUntil(async () => {
      for (const ui of uis) {
        if ((await httpStatus(ui.url, opts.httpMs)) !== 200) return false;
      }
      return true;
    }, opts.upMs, opts.pollMs)
    : { ok: false };
  out.uiBack = back.ok;
  out.ok = stoppedAll && ran.ok && startedAll && back.ok;
  return out;
}

function finishDrill(ctx, record) {
  record.time = nowIso(ctx);
  const file = saveRecord(ctx, 'signals-drill', record);
  ctx.append('signals.drilled', { ok: record.result !== 'red', result: record.result, tree: record.tree, record: file });
  return Object.assign(record, { record: file });
}

function skipDrill(ctx, text) {
  const record = finishDrill(ctx, { kind: 'signals-drill', schema: 1, result: 'skipped', tree: treeOf(ctx), reason: text, dependencies: [], monitoringStopped: null });
  return Object.assign(refuseDrill(text, true), { record });
}

/**
 * Stop each hard dependency and the monitoring, check the health answers, start everything again: Promise of the record.
 * @remarks Runs only `docker compose -p <instance> stop|start <service>` and HTTP GET on loopback. Every stopped service is started again, also after an error. Refusals throw `EDRILLREFUSED`; a skipped run has `err.skipped` and `err.record`.
 */
async function drill(ctx, options) {
  needFeature(ctx);
  const opts = Object.assign({}, DEFAULTS, options);
  if (!isService(ctx)) throw skipDrill(ctx, 'signals drill: not for a cli or library product.');
  const run = readRun(ctx.repo.top);
  if (run === null) throw refuseDrill('signals drill: the stack is not up.');
  if (run.runner !== 'compose') throw skipDrill(ctx, `signals drill: runner "${String(run.runner)}" is not supported (compose only). Not verified.`);
  if (!allLocal(run)) throw refuseDrill('signals drill: a service URL is not local. Refused.');
  if (typeof run.instance !== 'string' || !INSTANCE.test(run.instance)) throw refuseDrill('signals drill: the instance name in .dev/run.json is not valid. Refused.');
  const designText = approvedText(ctx, 'design.md');
  if (designText === null) throw refuseDrill('signals drill: no approved design.md. Approve the design gate first.');
  const apps = drillTargets(run, designSignals(ctx, designText));
  if (apps.length === 0) throw refuseDrill('signals drill: the approved health table has no row.');
  const compose = composer(ctx, run, opts);
  const record = { kind: 'signals-drill', schema: 1, result: 'red', tree: treeOf(ctx), dependencies: [], monitoringStopped: null, notRestored: [] };
  try {
    const deps = [...new Set(apps.flatMap((app) => app.dependencies))];
    for (const dep of deps) record.dependencies.push(await drillDependency(dep, apps, compose, opts));
    record.monitoringStopped = await drillMonitoring(ctx, run, apps, compose, opts);
  } finally {
    record.notRestored = compose.restore();
  }
  const ok = record.dependencies.every((item) => item.ok) && record.monitoringStopped.ok && record.notRestored.length === 0;
  record.result = ok ? 'green' : 'red';
  record.problems = drillLines(record).slice(1).map((line) => line.trim()).filter((line) => line.startsWith('red'));
  return finishDrill(ctx, record);
}

function seconds(ms) {
  return ms === null || ms === undefined ? '?' : String(Math.round(ms / 1000));
}

/** The output lines of a drill record. */
function drillLines(record) {
  const lines = [`signals drill ${record.result}`];
  if (record.reason) lines.push(' ' + record.reason);
  for (const item of record.dependencies) {
    const down = item.ready503AfterMs === null ? 'ready did not turn 503 with live 200' : `ready 503 after ${seconds(item.ready503AfterMs)} s, live 200`;
    const back = item.backAfterMs === null ? 'not back' : `back after ${seconds(item.backAfterMs)} s`;
    lines.push(` ${item.ok ? 'ok' : 'red'} ${item.service}: ${item.error || down + ', ' + back}`);
  }
  const mon = record.monitoringStopped;
  if (mon) {
    const how = mon.smokeBy === 'e2e' ? `smoke ${mon.smoke}` : 'ready 200 (no smoke test run)';
    lines.push(` ${mon.ok ? 'ok' : 'red'} monitoring stopped (${mon.stopped.join(', ') || 'none'}): ${mon.error || how + (mon.ok ? ' passed' : ' failed')}, dashboard ${mon.uiBack ? 'back' : 'not back'}`);
  }
  if (record.notRestored && record.notRestored.length > 0) lines.push(` red: could not start again: ${record.notRestored.join(', ')}. Run ./dev up.`);
  return lines;
}

// #endregion

// #region Trace

/** The spans and logs of one trace in a tap file: Promise of { found, spans, logs, missingServices }. */
async function trace(tapFile, traceId, options) {
  const id = otlp.normTraceId(traceId);
  if (!TRACE_ID.test(id)) throw fail('ETRACEID', 'signals trace: the trace id must be 32 hex characters.', { exit: 2 });
  const spans = [];
  const logs = [];
  await otlp.readTap(tapFile, (rec) => {
    if (rec.type === 'span' && rec.traceId === id) spans.push(rec);
    if (rec.type === 'log' && rec.traceId === id) logs.push(rec);
  });
  const services = new Set(spans.map((span) => span.service));
  const expect = (options && Array.isArray(options.expect) ? options.expect : []).filter((name) => name !== '');
  return { found: spans.length > 0, spans, logs, missingServices: expect.filter((name) => !services.has(name)) };
}

function statusText(code) {
  if (code === 2 || code === 'STATUS_CODE_ERROR') return 'error';
  if (code === 1 || code === 'STATUS_CODE_OK') return 'ok';
  return 'unset';
}

function durationText(span) {
  if (span.startNs === null || span.endNs === null) return '? ms';
  return `${Number((BigInt(span.endNs) - BigInt(span.startNs)) / 1000000n)} ms`;
}

function spanOrder(a, b) {
  const x = a.startNs === null ? 0n : BigInt(a.startNs);
  const y = b.startNs === null ? 0n : BigInt(b.startNs);
  return x < y ? -1 : x > y ? 1 : 0;
}

function spanTree(spans) {
  const ids = new Set(spans.map((span) => span.spanId).filter((id) => id !== ''));
  const children = new Map();
  const roots = [];
  for (const span of [...spans].sort(spanOrder)) {
    if (span.parentSpanId && ids.has(span.parentSpanId) && span.parentSpanId !== span.spanId) {
      if (!children.has(span.parentSpanId)) children.set(span.parentSpanId, []);
      children.get(span.parentSpanId).push(span);
    } else {
      roots.push(span);
    }
  }
  const out = [];
  const done = new Set();
  const stack = roots.reverse().map((span) => ({ span, depth: 0 }));
  while (stack.length > 0) {
    const item = stack.pop();
    if (done.has(item.span)) continue;
    done.add(item.span);
    out.push(item);
    for (const child of [...(children.get(item.span.spanId) || [])].reverse()) stack.push({ span: child, depth: item.depth + 1 });
  }
  return out;
}

/** The output of a trace: the span tree, then the logs. At most `max` lines (40). Markers are masked. */
function traceLines(result, options) {
  const max = (options && options.max) || DEFAULTS.traceLines;
  const lines = [];
  for (const item of spanTree(result.spans)) {
    const span = item.span;
    lines.push(`${' '.repeat(Math.min(item.depth, 10))}${span.service || '?'}  ${markers.mask(span.name)}  ${durationText(span)}  ${statusText(span.status)}`);
  }
  for (const log of result.logs) {
    const body = markers.mask(log.body.replace(/\s+/g, ' ')).slice(0, 120);
    lines.push(`log sev=${log.severity} ${log.service || '?'} ${log.eventName || '-'}: ${body}`);
  }
  if (lines.length <= max) return lines;
  return lines.slice(0, max - 1).concat([`... and ${lines.length - (max - 1)} more lines (${result.spans.length} spans, ${result.logs.length} logs)`]);
}

// #endregion

// #region Not verified

/** The "not verified" lines of this area for verify.md. */
function notVerifiedEntries(ctx) {
  const out = FIXED_NOT_VERIFIED.slice();
  if (!ctx || !ctx.feature) return out;
  const designText = approvedText(ctx, 'design.md') || workingText(ctx, 'design.md') || '';
  if (/mssql/i.test(designText) && process.arch === 'arm64') out.push('SQL Server runs under emulation; Microsoft does not support it');
  if (designText !== '' && designSignals(ctx, designText).rows.some((row) => row.alert !== null) && !/promtool|prom\/prometheus/i.test(designText)) out.push('alert rule tests');
  const observed = latestRecord(ctx, 'signals-observe');
  if (observed && observed.result === 'skipped') out.push('signals in the tap (signals observe was skipped)');
  const ids = observed && Array.isArray(observed.notVerified) ? observed.notVerified.filter((item) => /^R-\d{3}$/.test(item)) : [];
  if (ids.length > 0) out.push(`requirements without an executed e2e path: ${ids.join(', ')}`);
  const drilled = latestRecord(ctx, 'signals-drill');
  if (drilled && drilled.result === 'skipped') out.push('health drill (signals drill was skipped)');
  return out;
}

// #endregion

module.exports = {
  parseSpecSignals, parseSignalTable, designSignals, localStack, lint, defaultGate,
  observe, observeLines, drill, drillLines, trace, traceLines, notVerifiedEntries,
  readRun, isLocalUrl, DEFAULTS,
};
