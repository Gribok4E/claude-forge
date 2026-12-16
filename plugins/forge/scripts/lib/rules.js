'use strict';
const fs = require('node:fs');
const path = require('node:path');

const MAX_ROWS = 16;
const MAX_CASES = 64;
const MAX_SUMMARY = 12;
const ROW_KINDS = ['normal', 'edge', 'abuse'];
const DEFAULT_EXPORT = 'tests/rules';
const DEFAULT_DUMP = '.dev/routes.txt';
const SENSITIVE_TAGS = ['money', 'permissions', 'state', 'personal-data'];
const EXPORT_FILE = /^BR-\d{3}\.json$/;
const BOOL_WORDS = { yes: 'true', no: 'false' };
const ABUSE_ALIAS = { scenario: 'case', end: 'ends as' };

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

// #region Data

function loadAbuse() {
  const file = path.join(__dirname, '..', '..', 'rules', 'abuse.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (!Array.isArray(data.categories) || !Array.isArray(data.actors)) throw fail('EABUSE', 'rules/abuse.json needs "categories" and "actors"');
  return data;
}

const ABUSE = loadAbuse();
const CATEGORIES = ABUSE.categories.map((item) => ({ id: item.id, tags: item.tags.slice(), hint: item.hint }));
const ACTORS = ABUSE.actors.slice();
const CATEGORY_TAGS = new Map(CATEGORIES.map((item) => [item.id, item.tags]));

// #endregion

// #region Text

function linesOf(text) {
  return String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/);
}

function isComment(line) {
  return /^\s*<!--.*-->\s*$/.test(line);
}

/** The lines of a "## Title" section: { lines, offset } (offset = file line of the first body line), or null. */
function section(text, title) {
  const lines = linesOf(text);
  const head = new RegExp('^##\\s+' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*$', 'i');
  const start = lines.findIndex((line) => head.test(line));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^##\s+\S/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return { lines: lines.slice(start + 1, end), offset: start + 2 };
}

function cells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim());
}

function bodyOf(sec) {
  return sec.lines.map((text, index) => ({ text, line: sec.offset + index })).filter((item) => !isComment(item.text));
}

/**
 * Split a section into rule blocks: [{ id, title, line, body, form, calc }].
 * @remarks Two forms open a block: the heading "### BR-nnn Title" and the marker "<!-- forge:rule BR-nnn -->" (with " calc": several results per combination).
 * The marker "<!-- forge:states <field> initial=<state> -->" opens a block with id null: a state table with no rule id.
 */
function blocks(sec) {
  const out = [];
  let current = null;
  sec.lines.forEach((text, index) => {
    const line = sec.offset + index;
    const head = /^###\s+(BR-\d{3})\s+(.+?)\s*$/.exec(text);
    const mark = /^<!--\s*forge:rule\s+(BR-\d{3})(\s+calc)?\s*-->$/.exec(text.trim());
    const field = /^<!--\s*forge:states\s+(\S+)\s+initial=(\S+)\s*-->$/.exec(text.trim());
    if (field) {
      current = { id: null, title: field[1], line, body: [], form: 'states', calc: false, field: field[1], initial: field[2] };
      out.push(current);
    } else if (head || mark) {
      current = head
        ? { id: head[1], title: head[2], line, body: [], form: 'heading', calc: false }
        : { id: mark[1], title: mark[1], line, body: [], form: 'comment', calc: Boolean(mark[2]) };
      out.push(current);
    } else if (current && !isComment(text)) {
      current.body.push({ text, line });
    }
  });
  return out;
}

function isSeparator(text) {
  return /^\|?\s*:?-{3,}/.test(text.trim());
}

/** Tables of a body: [{ label, header, rows: [{ cells, line }] }]. The label is the last "word:" line before the table. */
function tables(body) {
  const out = [];
  let label = '';
  for (let i = 0; i < body.length; i += 1) {
    const text = body[i].text.trim();
    const named = /^([a-z][a-z -]*):\s*$/i.exec(text);
    if (named) label = named[1].toLowerCase();
    if (!text.startsWith('|') || i + 1 >= body.length || !isSeparator(body[i + 1].text)) continue;
    const table = { label, header: cells(text).map((cell) => cell.toLowerCase()), rows: [] };
    i += 2;
    while (i < body.length && body[i].text.trim().startsWith('|')) {
      table.rows.push({ cells: cells(body[i].text), line: body[i].line });
      i += 1;
    }
    i -= 1;
    out.push(table);
    label = '';
  }
  return out;
}

function cellAt(row, index) {
  return index < 0 || row.cells[index] === undefined ? '' : row.cells[index];
}

function rowIdProblem(ruleId, id) {
  const ok = new RegExp('^' + ruleId + '\\.(?:[1-9]|[1-8]\\d)$').test(id);
  return ok ? null : `row id "${id}" must be ${ruleId}.1 to ${ruleId}.89`;
}

// #endregion

// #region Decision tables

function parseRange(text) {
  const m = /^(-?\d+(?:\.\d+)?)?\.\.(-?\d+(?:\.\d+)?)?$/.exec(text.trim());
  if (!m || (m[1] === undefined && m[2] === undefined)) return null;
  return { lo: m[1] === undefined ? -Infinity : Number(m[1]), hi: m[2] === undefined ? Infinity : Number(m[2]), text: text.trim() };
}

function rangeProblems(cond) {
  const out = [];
  const decimals = (String(cond.step).split('.')[1] || '').length;
  for (const part of cond.parts) {
    if (part.lo > part.hi) out.push(`partition ${part.text} has its low bound above its high bound`);
  }
  for (let i = 1; i < cond.parts.length; i += 1) {
    const before = cond.parts[i - 1];
    const part = cond.parts[i];
    const want = Number((before.hi + cond.step).toFixed(decimals));
    if (part.lo < want || !Number.isFinite(before.hi)) out.push(`partitions ${before.text} and ${part.text} overlap`);
    else if (part.lo > want) out.push(`gap between ${before.hi} and ${part.lo} (step ${cond.step})`);
  }
  return out;
}

function readCondition(row, err) {
  const [name, typeText, partsText] = [cellAt(row, 0), cellAt(row, 1), cellAt(row, 2)];
  const type = /^(enum|bool|range)(?:\((\d+(?:\.\d+)?)\))?$/.exec(typeText);
  if (name === '' || !type) {
    err(row.line, `condition ${name || '(no name)'}: type must be enum, bool or range(step)`);
    return null;
  }
  const cond = { name: name.toLowerCase(), type: type[1], step: type[2] ? Number(type[2]) : 1, parts: [] };
  if (cond.type === 'range' && !(cond.step > 0)) {
    err(row.line, `condition ${name}: the step of a range must be above 0`);
    return null;
  }
  if (cond.type === 'bool') {
    cond.parts = [{ text: 'true' }, { text: 'false' }];
  } else if (cond.type === 'enum') {
    cond.parts = partsText.split(',').map((part) => ({ text: part.trim() })).filter((part) => part.text !== '');
    if (new Set(cond.parts.map((part) => part.text.toLowerCase())).size !== cond.parts.length) err(row.line, `condition ${name}: a partition is listed twice`);
  } else {
    cond.parts = partsText.split(',').map((part) => parseRange(part));
    if (cond.parts.some((part) => !part)) {
      err(row.line, `condition ${name}: a range partition is "low..high", "low.." or "..high"`);
      return null;
    }
    for (const problem of rangeProblems(cond)) err(row.line, `condition ${name}: ${problem}`);
  }
  if (cond.parts.length < 2) err(row.line, `condition ${name}: fewer than 2 partitions decides nothing`);
  return cond;
}

function matchCell(cond, cell) {
  if (cell === '*') return { match: cond.parts.map((_, index) => index), given: '*' };
  const value = cond.type === 'bool' && BOOL_WORDS[cell.toLowerCase()] ? BOOL_WORDS[cell.toLowerCase()] : cell;
  if (cond.type === 'range') {
    const n = Number(value.replace(/,/g, ''));
    const index = value.trim() === '' || Number.isNaN(n) ? -1 : cond.parts.findIndex((part) => n >= part.lo && n <= part.hi);
    return index < 0 ? null : { match: [index], given: n };
  }
  const index = cond.parts.findIndex((part) => part.text.toLowerCase() === value.toLowerCase());
  return index < 0 ? null : { match: [index], given: cond.parts[index].text };
}

function readExample(block, conds, col, row, seen, err) {
  const id = cellAt(row, col('id'));
  const idProblem = rowIdProblem(block.id, id);
  if (idProblem) err(row.line, idProblem);
  if (seen.has(id)) err(row.line, `row id ${id} is used twice`);
  seen.add(id);
  const kind = cellAt(row, col('kind'));
  if (!ROW_KINDS.includes(kind)) err(row.line, `${id}: kind must be normal, edge or abuse`);
  const result = cellAt(row, col('result'));
  if (result === '') err(row.line, `${id}: the result is empty. Ask the user for it`);
  const given = {};
  const shown = {};
  const match = [];
  for (const cond of conds) {
    const value = cellAt(row, col(cond.name));
    shown[cond.name] = value;
    const found = matchCell(cond, value);
    if (!found) {
      err(row.line, `${id}: ${cond.name} = "${value}" is in no partition`);
      match.push([]);
      continue;
    }
    match.push(found.match);
    given[cond.name] = found.given;
  }
  return { id, given, shown, match, result, kind, line: row.line };
}

function comboProblems(block, conds, rows, err) {
  const oneResult = !block.calc;
  const combos = conds.reduce((all, cond) => all.flatMap((combo) => cond.parts.map((_, index) => [...combo, index])), [[]]);
  for (const combo of combos) {
    const hit = rows.filter((row) => row.match.every((list, index) => list.includes(combo[index])));
    const name = combo.map((part, index) => `${conds[index].name}=${conds[index].parts[part].text}`).join(', ');
    if (hit.length === 0) err(block.line, `no row for: ${name}`);
    else if (oneResult && new Set(hit.map((row) => row.result)).size > 1) err(hit[1].line, `two results for: ${name} (${hit.map((row) => row.id).join(', ')})`);
  }
}

function boundProblems(block, conds, rows, err) {
  for (const cond of conds) {
    if (cond.type !== 'range') continue;
    for (const part of cond.parts) {
      for (const bound of [part.lo, part.hi]) {
        if (Number.isFinite(bound) && !rows.some((row) => row.given[cond.name] === bound)) err(block.line, `no row at the bound ${cond.name} = ${bound}`);
      }
    }
  }
}

function readProperties(block, err) {
  const out = [];
  for (const item of block.body) {
    const m = /^property\s+(BR-\d{3})\.(\d+):\s*(.*)$/.exec(item.text.trim());
    if (!m) continue;
    const n = Number(m[2]);
    if (m[1] !== block.id || n < 90 || n > 99) err(item.line, `property id must be ${block.id}.90 to ${block.id}.99`);
    else if (m[3].trim() === '') err(item.line, `property ${m[1]}.${m[2]} has no text`);
    else out.push({ id: `${m[1]}.${m[2]}`, text: m[3].trim() });
  }
  return out;
}

function stepOf(parts) {
  const bounds = parts.flatMap((part) => part.split('..')).filter((bound) => bound !== '');
  const decimals = Math.max(0, ...bounds.map((bound) => (bound.split('.')[1] || '').length));
  return decimals === 0 ? '1' : '0.' + '0'.repeat(decimals - 1) + '1';
}

function typeOf(parts) {
  if (parts.length > 0 && parts.every((part) => parseRange(part))) return `range(${stepOf(parts)})`;
  const words = parts.map((part) => BOOL_WORDS[part.toLowerCase()] || part.toLowerCase()).sort().join(',');
  return words === 'false,true' ? 'bool' : 'enum';
}

/** The condition rows of a marker block: lines "- name: a | b" before the table. The type comes from the partitions. */
function conditionLines(block) {
  const out = [];
  for (const item of block.body) {
    if (item.text.trim().startsWith('|')) break;
    const m = /^-\s+([\w-]+):\s*(.+)$/.exec(item.text.trim());
    if (!m) continue;
    const parts = m[2].split('|').map((part) => part.trim()).filter((part) => part !== '');
    out.push({ cells: [m[1], typeOf(parts), parts.join(', ')], line: item.line });
  }
  return out;
}

function decisionTables(block) {
  const found = tables(block.body);
  if (block.form === 'comment') return { condRows: conditionLines(block), exampleTable: found[0] || null };
  const condTable = found.find((table) => table.label === 'conditions');
  return { condRows: condTable ? condTable.rows : null, exampleTable: found.find((table) => table.label === 'examples') || null };
}

function lintDecision(block, errors) {
  const own = [];
  const err = (line, msg) => own.push({ id: block.id, line, msg });
  const done = (value) => {
    errors.push(...own);
    return value;
  };
  const { condRows, exampleTable } = decisionTables(block);
  if (!condRows || !exampleTable) {
    err(block.line, block.form === 'comment' ? 'needs lines "- <condition>: <a> | <b>" and one table' : 'needs a "conditions:" table and an "examples:" table');
    return done(null);
  }
  const conds = condRows.map((row) => readCondition(row, err)).filter(Boolean);
  if (conds.length === 0) err(block.line, block.form === 'comment' ? 'has no condition line' : 'the conditions table has no row');
  const col = (name) => (name === 'id' && exampleTable.header.indexOf('id') < 0 ? exampleTable.header.indexOf('row') : exampleTable.header.indexOf(name));
  for (const need of ['id', 'result', 'kind', ...conds.map((cond) => cond.name)]) {
    if (col(need) < 0) err(block.line, `examples table has no column "${need}"`);
  }
  if (own.length > 0) return done(null);
  if (exampleTable.rows.length > MAX_ROWS) err(block.line, `${exampleTable.rows.length} rows; the limit is ${MAX_ROWS}: split the rule`);
  const seen = new Set();
  const rows = exampleTable.rows.map((row) => readExample(block, conds, col, row, seen, err));
  const cases = rows.reduce((sum, row) => sum + row.match.reduce((product, list) => product * Math.max(list.length, 1), 1), 0);
  if (cases > MAX_CASES) err(block.line, `expands to ${cases} cases (limit ${MAX_CASES}). Split the rule or replace "*" by values`);
  comboProblems(block, conds, rows, err);
  boundProblems(block, conds, rows, err);
  const properties = readProperties(block, err);
  return done({
    id: block.id, title: block.title, kind: 'decision', line: block.line,
    conditions: conds.map((cond) => Object.assign({ name: cond.name, type: cond.type }, cond.type === 'range' ? { step: cond.step } : {}, { partitions: cond.parts.map((part) => part.text) })),
    rows, properties, conds, generated: [],
  });
}

// #endregion

// #region State tables

function fieldOf(block, key) {
  const head = new RegExp('^(?:-\\s+)?' + key + ':\\s*(.*)$', 'i');
  for (const entry of block.body) {
    const m = head.exec(entry.text.trim());
    if (m) return m[1].trim();
  }
  return null;
}

function readStates(text) {
  return text.split(/[,|]/).map((part) => part.trim()).filter((part) => part !== '').map((part) => {
    const m = /^(.+?)(?:\s*\((initial|final)\))?$/.exec(part);
    return { name: m[1].trim(), mark: m[2] || '' };
  });
}

function readStateRow(block, states, events, col, row, pairs, err) {
  const out = {
    id: cellAt(row, col('id')), from: cellAt(row, col('from')), event: cellAt(row, col('event')), to: cellAt(row, col('to')),
    guard: cellAt(row, col('guard')) || '-', kind: col('kind') < 0 ? 'normal' : cellAt(row, col('kind')), line: row.line,
  };
  const name = col('id') < 0 ? `${out.from} + ${out.event}` : out.id;
  const idProblem = col('id') < 0 ? null : rowIdProblem(block.id, out.id);
  if (idProblem) err(row.line, idProblem);
  if (!ROW_KINDS.includes(out.kind)) err(row.line, `${name}: kind must be normal, edge or abuse`);
  if (!states.some((state) => state.name === out.from)) err(row.line, `${name}: unknown state "${out.from}"`);
  if (out.to !== 'REJECT' && !states.some((state) => state.name === out.to)) err(row.line, `${name}: unknown state "${out.to}"`);
  if (!events.includes(out.event)) err(row.line, `${name}: unknown event "${out.event}"`);
  const key = out.from + '|' + out.event;
  const before = pairs.get(key) || [];
  if (before.length > 0 && (out.guard === '-' || before.some((other) => other.guard === '-'))) {
    err(row.line, `${name}: the pair (${out.from}, ${out.event}) is listed twice without guards`);
  }
  pairs.set(key, before.concat(out));
  return out;
}

function reachProblems(block, states, rows, err, warn) {
  const reach = new Set(states.filter((state) => state.mark === 'initial').map((state) => state.name));
  for (let changed = true; changed;) {
    changed = false;
    for (const row of rows) {
      if (row.to !== 'REJECT' && reach.has(row.from) && !reach.has(row.to)) {
        reach.add(row.to);
        changed = true;
      }
    }
  }
  for (const state of states) {
    if (!reach.has(state.name)) err(block.line, `state "${state.name}" cannot be reached`);
    const exits = rows.filter((row) => row.from === state.name && row.to !== 'REJECT' && row.to !== state.name).length;
    if (state.mark === 'final' && exits > 0) err(block.line, `final state "${state.name}" has an outgoing row`);
    if (state.mark !== 'final' && exits === 0) warn(block.line, `state "${state.name}" is a dead end; mark it (final)`);
  }
}

function generatedRows(ruleId, states, events, pairs, used) {
  const out = [];
  let n = 101;
  for (const state of states) {
    for (const event of events) {
      if (pairs.has(state.name + '|' + event)) continue;
      while (used && used.has(`${ruleId}.${n}`)) n += 1;
      out.push({ id: `${ruleId}.${n}`, from: state.name, event, to: 'REJECT', guard: '-', kind: 'generated' });
      n += 1;
    }
  }
  return out;
}

function lintState(block, errors, warnings) {
  const own = [];
  const err = (line, msg) => own.push({ id: block.id, line, msg });
  const warn = (line, msg) => warnings.push({ id: block.id, line, msg });
  const done = (value) => {
    errors.push(...own);
    return value;
  };
  const statesText = fieldOf(block, 'states');
  const eventsText = fieldOf(block, 'events');
  const table = tables(block.body)[0];
  if (!statesText || !eventsText || !table) {
    err(block.line, 'needs "states:", "events:" and one table');
    return done(null);
  }
  const states = readStates(statesText);
  const events = eventsText.split(/[,|]/).map((part) => part.trim()).filter((part) => part !== '');
  const initial = states.filter((state) => state.mark === 'initial');
  if (initial.length !== 1) err(block.line, `exactly one state must be marked (initial); found ${initial.length}`);
  if (new Set(states.map((state) => state.name)).size !== states.length) err(block.line, 'a state is listed twice');
  const col = (name) => table.header.indexOf(name);
  for (const need of ['from', 'event', 'to']) {
    if (col(need) < 0) err(block.line, `table has no column "${need}"`);
  }
  if (own.length > 0) return done(null);
  if (table.rows.length > MAX_ROWS) err(block.line, `${table.rows.length} rows; the limit is ${MAX_ROWS}: split the machine`);
  const pairs = new Map();
  const seen = new Set();
  const rows = table.rows.map((row) => {
    const out = readStateRow(block, states, events, col, row, pairs, err);
    if (out.id !== '' && seen.has(out.id)) err(row.line, `row id ${out.id} is used twice`);
    seen.add(out.id);
    return out;
  });
  reachProblems(block, states, rows, err, warn);
  return done({
    id: block.id, title: block.title, kind: 'state', line: block.line, field: fieldOf(block, 'field'), hasIds: col('id') >= 0,
    states, events, rows, generated: generatedRows(block.id, states, events, pairs, seen), properties: [],
  });
}

// #endregion

// #region Abuse register

function readNa(body, errors) {
  const out = [];
  for (const item of body) {
    const m = /^n\/a:\s*([a-z-]+)\s*\((.*)\)\s*$/.exec(item.text.trim());
    if (!m) continue;
    if (!CATEGORY_TAGS.has(m[1])) errors.push({ id: 'AB', line: item.line, msg: `unknown category "${m[1]}"` });
    else if (m[2].trim().split(/\s+/).filter(Boolean).length < 3) errors.push({ id: 'AB', line: item.line, msg: `n/a for ${m[1]} needs a reason of 3 words or more` });
    else out.push(m[1]);
  }
  return out;
}

function readAbuseRow(table, row, known, errors, out) {
  const col = (name) => table.header.indexOf(name);
  const item = {
    id: cellAt(row, col('id')), category: cellAt(row, col('category')), actor: cellAt(row, col('actor')),
    text: cellAt(row, col('case')), touches: cellAt(row, col('touches')), ends: cellAt(row, col('ends as')), line: row.line,
  };
  const err = (msg) => errors.push({ id: item.id || 'AB', line: row.line, msg });
  if (!/^AB-\d{3}$/.test(item.id)) err('id must be AB-nnn');
  if (out.rows.concat(out.naRows).some((other) => other.id === item.id)) err(`id ${item.id} is used twice`);
  if (!CATEGORY_TAGS.has(item.category)) err(`unknown category "${item.category}"`);
  if (!ACTORS.includes(item.actor)) err('actor must be one of: ' + ACTORS.join(', '));
  const risk = /^risk (D-\d{3})$/.exec(item.ends);
  if (item.ends === 'n/a') {
    if (!/^n\/a \(.+\)$/.test(item.text)) err('an n/a row needs the reason in the case cell: n/a (<reason>)');
    else if (CATEGORY_TAGS.has(item.category)) out.na.push(item.category);
    out.naRows.push(item);
    return;
  }
  if (risk) {
    if (!known.answered.has(risk[1])) err(`accepted risk needs an answered ${risk[1]} in the decisions`);
    else if (known.unrecorded(risk[1])) err(`accepted risk: ${known.unrecorded(risk[1])}`);
    else out.risks.push(`${item.id} -> ${risk[1]}`);
  } else if (item.ends === 'open') {
    if (!known.draft) err('ends as "open": must end as R-nnn, AC-nnn.n, a rule row or "risk D-nnn"');
  } else if (!known.ids.has(item.ends)) {
    err(`ends as "${item.ends}": no such requirement, criterion or rule row`);
  }
  out.rows.push(item);
}

function lintAbuse(sec, known, errors) {
  const out = { rows: [], na: [], naRows: [], generatedNa: [], risks: [] };
  if (!sec) {
    if (known.selected.length > 0) errors.push({ id: 'AB', line: 0, msg: 'section "Abuse cases" is missing; categories needed: ' + known.selected.join(', ') });
    out.generatedNa = CATEGORIES.map((item) => item.id).filter((id) => !known.selected.includes(id));
    return out;
  }
  const body = bodyOf(sec);
  out.na = readNa(body, errors);
  const table = tables(body)[0];
  if (table) {
    table.header = table.header.map((name) => ABUSE_ALIAS[name] || name);
    const missing = ['id', 'category', 'actor', 'case', 'ends as'].filter((name) => table.header.indexOf(name) < 0);
    for (const name of missing) errors.push({ id: 'AB', line: sec.offset, msg: `table has no column "${name}"` });
    if (missing.length > 0) return out;
    if (table.rows.length > MAX_ROWS) errors.push({ id: 'AB', line: sec.offset, msg: `${table.rows.length} rows; the limit is ${MAX_ROWS}` });
    for (const row of table.rows) readAbuseRow(table, row, known, errors, out);
  }
  const covered = (id) => out.rows.some((row) => row.category === id) || out.na.includes(id);
  for (const tag of known.tags) {
    const fit = CATEGORIES.filter((item) => item.tags.includes(tag)).map((item) => item.id);
    if (fit.length === 0 || fit.some(covered)) continue;
    errors.push({ id: 'AB', line: sec.offset, msg: `the feature touches "${tag}" and has no abuse row for it (categories: ${fit.join(', ')}). Add an AB row or a line "n/a: <category> (reason)"` });
  }
  out.generatedNa = CATEGORIES.map((item) => item.id).filter((id) => !known.selected.includes(id) && !covered(id));
  return out;
}

// #endregion

// #region Lint

function touchedIds(specText) {
  const text = linesOf(specText).filter((line) => !isComment(line)).join('\n');
  return [...new Set(text.match(/\bBR-\d{3}\b/g) || [])].sort();
}

function definedIds(specText) {
  const out = [];
  for (const line of linesOf(specText)) {
    const m = /^\s*(?:[-*]\s+|#{2,6}\s+)(R-\d{3}|AC-\d{3}\.\d+)\b/.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

/** The section "Rule changes": Map of BR id -> 'new' | 'changed' | 'relied on', or null when the spec has no such section. */
function ruleChanges(specText) {
  const sec = section(specText, 'Rule changes');
  if (!sec) return null;
  const out = new Map();
  for (const item of bodyOf(sec)) {
    const m = /^-\s+(BR-\d{3})\s+(new|changed|relied on)$/.exec(item.text.trim());
    if (m) out.set(m[1], m[2]);
  }
  return out;
}

function noTableIds(sec) {
  const out = new Set();
  if (!sec) return out;
  for (const item of bodyOf(sec)) {
    const m = /^no table:\s*(BR-\d{3})\s*\((.+)\)\s*$/.exec(item.text.trim());
    if (m) out.add(m[1]);
  }
  return out;
}

/**
 * Lint the rule tables, state tables and abuse register of a spec text.
 * Returns { errors: [{ id, line, msg }], warnings, rules, touched, tags, selected, markerStates, abuse: { rows, na, naRows, generatedNa, risks } }.
 * @remarks lint(ctx, gate) is the call of the gate modules: it returns the result of gateLint.
 * It accepts every form that specdoc.parseSpec reads. With a section "Rule changes", a rule that is only "relied on" needs no table and gives no tag.
 * A state table of the marker form "forge:states" has no rule id: it is counted in markerStates and gives no row id and no export file.
 * warnings are not red: a money rule without a property line, a dead-end state without (final).
 */
function lint(specText, options) {
  if (specText !== null && typeof specText === 'object') return gateLint(specText, options);
  const { domainTags = {}, answered = new Set(), unrecorded = () => null, draft = false } = options || {};
  const errors = [];
  const warnings = [];
  const rules = [];
  const decisionPart = section(specText, 'Rules by example');
  const statePart = section(specText, 'State machines');
  const decisionBlocks = (decisionPart ? blocks(decisionPart) : []).filter((block) => block.id !== null);
  const allStates = statePart ? blocks(statePart) : [];
  const stateBlocks = allStates.filter((block) => block.id !== null);
  for (const block of decisionBlocks) {
    const rule = lintDecision(block, errors);
    if (rule) rules.push(rule);
  }
  for (const block of stateBlocks) {
    const rule = lintState(block, errors, warnings);
    if (rule) rules.push(rule);
  }
  const have = new Set();
  for (const block of decisionBlocks.concat(stateBlocks)) {
    if (have.has(block.id)) errors.push({ id: block.id, line: block.line, msg: 'has two blocks; a rule has one table' });
    have.add(block.id);
  }
  const noTable = noTableIds(decisionPart);
  const touched = touchedIds(specText);
  const changes = ruleChanges(specText);
  const relied = (id) => changes !== null && changes.get(id) === 'relied on';
  for (const id of touched) {
    if (!Object.prototype.hasOwnProperty.call(domainTags, id)) errors.push({ id, line: 0, msg: 'is not in the domain file. Every BR- needs a line there with its tags' });
    else if (!have.has(id) && !noTable.has(id) && !relied(id)) errors.push({ id, line: 0, msg: `has no table and no "no table: ${id} (reason)" line` });
  }
  for (const rule of rules) {
    if ((domainTags[rule.id] || []).includes('money') && rule.properties.length === 0 && rule.kind === 'decision') {
      warnings.push({ id: rule.id, line: rule.line, msg: `money rule needs a line "property ${rule.id}.90: <invariant>"` });
    }
  }
  const tags = new Set(touched.filter((id) => !relied(id)).flatMap((id) => domainTags[id] || []));
  const selected = CATEGORIES.filter((item) => item.tags.some((tag) => tags.has(tag))).map((item) => item.id);
  const ids = new Set([...definedIds(specText), ...rules.flatMap((rule) => rule.rows.map((row) => row.id).filter(Boolean))]);
  const abuse = lintAbuse(section(specText, 'Abuse cases'), { selected, tags: [...tags].sort(), ids, answered, unrecorded, draft }, errors);
  return { errors, warnings, rules, touched, tags: [...tags].sort(), selected, markerStates: allStates.length - stateBlocks.length, abuse };
}

// #endregion

// #region Export

function caseValues(cond, given) {
  if (given !== '*') return [cond.type === 'bool' ? given === 'true' : given];
  return cond.parts.map((part) => {
    if (cond.type === 'range') return Number.isFinite(part.lo) ? part.lo : part.hi;
    return cond.type === 'bool' ? part.text === 'true' : part.text;
  });
}

function decisionExport(rule) {
  const rows = rule.rows.map((row) => {
    let cases = [{}];
    for (const cond of rule.conds) {
      const values = caseValues(cond, row.given[cond.name]);
      cases = cases.flatMap((one) => values.map((value) => Object.assign({}, one, { [cond.name]: value })));
    }
    return { id: row.id, kind: row.kind, result: row.result, cases };
  });
  return {
    data: { forge: 1, id: rule.id, title: rule.title, kind: 'decision', conditions: rule.conditions, rows, properties: rule.properties },
    cases: rows.reduce((sum, row) => sum + row.cases.length, 0),
  };
}

function stateExport(rule) {
  const initial = rule.states.find((state) => state.mark === 'initial');
  const plain = ({ id, from, event, to, guard, kind }) => ({ id: id === '' ? null : id, from, event, to, guard, kind });
  const rows = rule.rows.map(plain).concat(rule.generated.map(plain));
  return {
    data: {
      forge: 1, id: rule.id, title: rule.title, kind: 'state', field: rule.field, states: rule.states.map((state) => state.name),
      initial: initial ? initial.name : null, events: rule.events, rows,
    },
    cases: rows.length,
  };
}

/** Export linted rules: { files: [{ name, json, cases }], cases, tooLarge: [{ id, cases }] }. One file per rule, sorted by id, 2 spaces, LF. */
function exportRules(rules) {
  const files = [];
  const tooLarge = [];
  for (const rule of [...rules].sort((a, b) => a.id.localeCompare(b.id))) {
    const built = rule.kind === 'state' ? stateExport(rule) : decisionExport(rule);
    if (rule.kind === 'decision' && built.cases > MAX_CASES) tooLarge.push({ id: rule.id, cases: built.cases });
    files.push({ name: rule.id + '.json', json: JSON.stringify(built.data, null, 2) + '\n', cases: built.cases });
  }
  return { files, cases: files.reduce((sum, file) => sum + file.cases, 0), tooLarge };
}

// #endregion

// #region Feature documents

function needFeature(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return ctx.feature;
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    return null;
  }
}

function domainRelOf(ctx) {
  const rel = ctx.feature.control.domainPath;
  return typeof rel === 'string' && rel !== '' ? rel : 'docs/domain.md';
}

function specRel(ctx) {
  return ctx.feature.docsRel + '/spec.md';
}

function approvedText(ctx, gate, rel) {
  return require('./approved').text(ctx, gate, rel);
}

function answeredSet(ctx) {
  const specdoc = require('./specdoc');
  const out = new Set();
  for (const item of specdoc.decisions(ctx)) {
    if (/^D-\d{3}$/.test(item.id) && item.state === 'decided' && item.picked !== 'default') out.add(item.id);
  }
  return out;
}

/** What lint needs from the feature: { specText, domainTags, answered, domainRel, domainMissing }. options.approved reads the approved spec copy. */
function inputs(ctx, options) {
  needFeature(ctx);
  const specdoc = require('./specdoc');
  const approved = Boolean(options && options.approved);
  const specText = approved ? approvedText(ctx, 'spec', specRel(ctx)) : readOrNull(path.join(ctx.feature.docsAbs, 'spec.md'));
  const domainRel = domainRelOf(ctx);
  const domainMissing = readOrNull(path.join(ctx.repo.top, ...domainRel.split('/'))) === null;
  const unrecorded = approved ? () => null : (id) => require('./decisions').unrecorded(ctx, id);
  return { specText, domainTags: specdoc.domainTags(ctx), answered: answeredSet(ctx), unrecorded, domainRel, domainMissing };
}

/** Lint the spec of the feature: the result of lint plus { specText, specHash, domainRel, domainMissing }; null when there is no spec text. */
function lintFeature(ctx, options) {
  const given = inputs(ctx, options);
  if (given.specText === null) return null;
  const result = lint(given.specText, { domainTags: given.domainTags, answered: given.answered, unrecorded: given.unrecorded, draft: Boolean(options && options.draft) });
  return Object.assign(result, { specText: given.specText, specHash: require('./hash').docHash(given.specText), domainRel: given.domainRel, domainMissing: given.domainMissing });
}

function problemText(error) {
  return `${error.id}${error.line > 0 ? ` line ${error.line}` : ''}: ${error.msg}`;
}

/**
 * The lint of a gate module: gateLint(ctx, 'spec' | 'design') -> { ok, problems: [string], errors, warnings: [string] }. A warning is not red.
 * Gate design adds the "Security" tables of design.md. It reads the working documents and appends no event.
 */
function gateLint(ctx, gate) {
  const name = gate === 'design' ? 'design' : 'spec';
  const docs = ctx.feature.docsRel;
  if (name === 'design' && ctx.feature.control.tier === 'S') return { ok: true, problems: [], errors: [], warnings: [] };
  const result = lintFeature(ctx, {});
  if (result === null) return { ok: false, problems: [`${docs}/spec.md does not exist`], errors: [], warnings: [] };
  const errors = result.errors.slice();
  if (result.domainMissing && result.touched.length > 0) errors.push({ id: result.domainRel, line: 0, msg: 'is missing. Every BR- needs a line there with its tags' });
  if (name === 'design') {
    const text = readOrNull(path.join(ctx.feature.docsAbs, 'design.md'));
    if (text === null) return { ok: false, problems: [`${docs}/design.md does not exist`], errors, warnings: result.warnings.map(problemText) };
    const options = { specLint: result, tier: ctx.feature.control.tier, architectureText: architectureText(ctx) };
    for (const item of require('./threat').lintSecurity(text, options)) errors.push({ id: item.table, line: item.line, msg: item.msg });
  }
  return { ok: errors.length === 0, problems: errors.map(problemText), errors, warnings: result.warnings.map(problemText) };
}

/** The working architecture.md of the program of the feature, or null (no program, no file). */
function architectureText(ctx) {
  try {
    const program = require('./program').programOf(ctx);
    return program ? readOrNull(path.join(ctx.repo.top, ...program.docsRel.split('/'), 'architecture.md')) : null;
  } catch (err) {
    return null;
  }
}

function bestLint(ctx) {
  return lintFeature(ctx, { approved: true }) || lintFeature(ctx, {});
}

/** The ids that a passed test must carry: [{ id, kind: 'row'|'generated'|'property', rule }]. */
function requiredRows(ctx) {
  const result = bestLint(ctx);
  if (!result) return [];
  const out = [];
  for (const rule of result.rules) {
    for (const row of rule.rows) if (row.id !== '') out.push({ id: row.id, kind: 'row', rule: rule.id });
    for (const row of rule.generated) out.push({ id: row.id, kind: 'generated', rule: rule.id });
    for (const prop of rule.properties) out.push({ id: prop.id, kind: 'property', rule: rule.id });
  }
  return out;
}

/** The ids of requiredRows as plain strings: the form that the trace of the evidence module reads. */
function requiredIds(ctx) {
  return requiredRows(ctx).map((row) => row.id);
}

function edgeLine(rule, row) {
  if (rule.kind === 'state') return `${row.id || rule.id} ${row.kind}: ${row.from} + ${row.event} -> ${row.to}`;
  const given = rule.conds.map((cond) => `${cond.name}=${row.given[cond.name] === undefined ? row.shown[cond.name] : row.given[cond.name]}`).join(', ');
  return `${row.id} ${row.kind}: ${given} -> ${row.result}`;
}

/** At most 12 lines for the spec gate: edge rows, abuse rows and accepted risks. */
function gateSummary(ctx) {
  const result = lintFeature(ctx, {});
  if (!result) return [];
  const lines = [];
  for (const rule of result.rules) {
    for (const row of rule.rows) {
      if (row.kind === 'edge' || row.kind === 'abuse') lines.push(edgeLine(rule, row));
    }
  }
  for (const row of result.abuse.rows) lines.push(`${row.id} ${row.category} (${row.actor}): ${row.text} -> ${row.ends}`);
  for (const risk of result.abuse.risks) lines.push(`accepted risk: ${risk}`);
  if (lines.length <= MAX_SUMMARY) return lines;
  const risks = lines.filter((line) => line.startsWith('accepted risk: ')).slice(0, MAX_SUMMARY - 2);
  const head = lines.filter((line) => !line.startsWith('accepted risk: ')).slice(0, MAX_SUMMARY - 1 - risks.length);
  return head.concat(risks, [`... ${lines.length - head.length - risks.length} more rows (forgectl rules lint)`]);
}

function sensitiveTags(ctx) {
  const text = readOrNull(path.join(ctx.pluginRoot || path.join(__dirname, '..', '..'), 'rules', 'catalogue.json'));
  try {
    const list = text === null ? null : JSON.parse(text).sensitiveTags;
    return Array.isArray(list) && list.length > 0 ? list : SENSITIVE_TAGS;
  } catch (err) {
    return SENSITIVE_TAGS;
  }
}

function lastRoutes(ctx) {
  try {
    return require('./store').lastEvent(ctx, 'rules.routes-checked');
  } catch (err) {
    return null;
  }
}

/** Tier S trigger of the attacker: { sensitive, tags, newRoutes }. */
function sensitive(ctx) {
  const result = lintFeature(ctx, {});
  const tags = result ? result.tags : [];
  const event = lastRoutes(ctx);
  const newRoutes = event && event.data && Array.isArray(event.data.newSince) ? event.data.newSince.length : 0;
  const wanted = sensitiveTags(ctx);
  return { sensitive: tags.some((tag) => wanted.includes(tag)) || newRoutes > 0, tags, newRoutes };
}

/**
 * The done list facts that this area knows: doneFacts(ctx) -> { sensitive?, 'has-matrix'? } (booleans).
 * @remarks A fact that cannot be read is left out, so its item stays in the list. The matrix is read from the approved design, else from the working design.
 */
function doneFacts(ctx) {
  const out = {};
  try {
    out.sensitive = sensitive(ctx).sensitive;
  } catch (err) {
    delete out.sensitive;
  }
  if (ctx.feature.control.tier === 'S') {
    out['has-matrix'] = false;
    return out;
  }
  try {
    const text = approvedText(ctx, 'design', designRel(ctx)) || readOrNull(path.join(ctx.feature.docsAbs, 'design.md'));
    if (text !== null) out['has-matrix'] = require('./threat').matrix(text).operations.length > 0;
  } catch (err) {
    delete out['has-matrix'];
  }
  return out;
}

// #endregion

// #region Export run

function repoPath(ctx, rel) {
  const clean = String(rel).replace(/\\/g, '/').replace(/\/+$/, '');
  if (clean === '' || path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean) || clean.split('/').includes('..')) return null;
  return { rel: clean, abs: path.join(ctx.repo.top, ...clean.split('/')) };
}

function contractOrNull(ctx) {
  try {
    return require('./plandoc').loadContract(ctx, { approved: true });
  } catch (err) {
    if (err && (err.code === 'EPLAN_NOFILE' || err.code === 'ENOFEATURE')) return null;
    throw err;
  }
}

function treeOf(ctx) {
  try {
    return ctx.live.tree();
  } catch (err) {
    return null;
  }
}

function refused(lines) {
  return { ok: false, refused: true, lines, problems: lines.slice() };
}

function exportPlan(ctx, check) {
  const result = lintFeature(ctx, { approved: true });
  if (!result) return refused(['rules export: the spec gate is not approved. Export uses the approved text only.']);
  const contract = contractOrNull(ctx);
  if (!contract) return refused(['rules export: the plan gate is not approved. The export writes test data into the code tree.']);
  const built = exportRules(result.rules);
  if (built.tooLarge.length > 0) {
    return refused(built.tooLarge.map((item) => `rules export: ${item.id} expands to ${item.cases} cases (limit ${MAX_CASES}). Split the rule or replace "*" by values.`));
  }
  if (result.errors.length > 0) return refused(['rules export: the approved spec has lint errors (forgectl rules lint).']);
  const folder = repoPath(ctx, contract.verify['rules-export'] || DEFAULT_EXPORT);
  if (!folder) return refused([`rules export${check ? ' --check' : ''}: the plan line "rules-export:" must be a folder inside the repo.`]);
  return { ok: true, built, folder, specHash: result.specHash };
}

function staleFiles(folder, built) {
  let names = [];
  try {
    names = fs.readdirSync(folder.abs);
  } catch (err) {
    return [];
  }
  const wanted = new Set(built.files.map((file) => file.name));
  return names.filter((name) => EXPORT_FILE.test(name) && !wanted.has(name)).sort();
}

function sameText(a, b) {
  return a !== null && a.replace(/\r\n/g, '\n') === b;
}

function checkExport(plan) {
  const lines = [];
  for (const file of plan.built.files) {
    const have = readOrNull(path.join(plan.folder.abs, file.name));
    if (!sameText(have, file.json)) {
      lines.push(`rules export --check: ${plan.folder.rel}/${file.name} ${have === null ? 'is missing' : 'differs from the approved spec'}. Run forgectl rules export. Do not edit this file by hand.`);
    }
  }
  for (const name of staleFiles(plan.folder, plan.built)) {
    lines.push(`rules export --check: ${plan.folder.rel}/${name} is for a rule that the approved spec does not hold. Run forgectl rules export.`);
  }
  return lines;
}

function writeExport(plan) {
  fs.mkdirSync(plan.folder.abs, { recursive: true });
  for (const name of staleFiles(plan.folder, plan.built)) fs.rmSync(path.join(plan.folder.abs, name), { force: true });
  for (const file of plan.built.files) fs.writeFileSync(path.join(plan.folder.abs, file.name), file.json);
}

function exportLine(plan, check) {
  const parts = plan.built.files.map((file) => `${file.name} ${file.cases}`).join(', ');
  const n = plan.built.files.length;
  const head = `rules export${check ? ' --check' : ''}: ${n} ${n === 1 ? 'file' : 'files'}, ${plan.built.cases} cases`;
  return `${head} ${check ? '==' : '->'} ${plan.folder.rel}/${parts === '' ? '' : ` (${parts})`}`;
}

/**
 * Write the rule files of the approved spec, or compare them with options.check.
 * Returns { ok, check, lines, problems, files, cases, refused? } and appends rules.exported.
 */
function exportRun(ctx, options) {
  needFeature(ctx);
  const check = Boolean(options && options.check);
  const plan = exportPlan(ctx, check);
  if (!plan.ok) {
    ctx.append('rules.exported', { ok: false, check, files: 0, cases: 0, specHash: null, tree: treeOf(ctx), reason: plan.lines[0] });
    return Object.assign(plan, { check, files: 0, cases: 0 });
  }
  const problems = check ? checkExport(plan) : [];
  if (!check) writeExport(plan);
  const ok = problems.length === 0;
  ctx.append('rules.exported', { ok, check, files: plan.built.files.length, cases: plan.built.cases, specHash: plan.specHash, tree: treeOf(ctx) });
  return { ok, check, lines: ok ? [exportLine(plan, check)] : problems, problems, files: plan.built.files.length, cases: plan.built.cases, folder: plan.folder.rel };
}

function exportState(plan, rel, now) {
  const name = rel.slice(rel.lastIndexOf('/') + 1);
  if (!plan || !plan.ok || rel !== `${plan.folder.rel}/${name}` || !EXPORT_FILE.test(name)) return null;
  const want = plan.built.files.find((file) => file.name === name);
  return (want ? sameText(now, want.json) : now === null) ? 'fresh' : 'changed';
}

function ruleBlocks(text) {
  const out = new Map();
  for (const rule of require('./specdoc').parseDomain(text || '').rules) out.set(rule.id, `${out.get(rule.id) || ''}${rule.under || ''}\n${rule.block.join('\n')}\n`);
  return out;
}

function domainState(ctx, now, before) {
  const gate = ctx.feature.control.gates && ctx.feature.control.gates.spec;
  if (now === null || !gate || !gate.approved) return 'changed';
  const hashes = gate.approved.hashes || {};
  const head = `${domainRelOf(ctx)}#rules:`;
  const key = Object.keys(hashes).find((name) => name.startsWith(head));
  const approved = key ? key.slice(head.length).split(',') : [];
  if (key && require('./specdoc').rulesHash(now, approved) !== hashes[key]) return 'changed';
  const [a, b] = [ruleBlocks(before), ruleBlocks(now)];
  return [...a.keys(), ...b.keys()].every((id) => approved.includes(id) || a.get(id) === b.get(id)) ? 'fresh' : 'changed';
}

/**
 * The files that forge itself makes: ownFiles(ctx) -> state(rel, now, before), with now and before as the new and the old text of the file (null = no file).
 * 'fresh': a rule file that equals a fresh export, a rule file that the export removed, or the domain file when every changed rule has its approved text.
 * 'changed': such a file with other content. null: not a file of forge.
 * @remarks Writes no file and no event. Without an approved spec and plan a rule file gives null.
 */
function ownFiles(ctx) {
  needFeature(ctx);
  let plan = null;
  try {
    plan = exportPlan(ctx, true);
  } catch (err) {
    plan = null;
  }
  return (rel, now, before) => (rel === domainRelOf(ctx) ? domainState(ctx, now, before) : exportState(plan, rel, now));
}

/** The milestone check of the verify command: the rule files equal the approved spec. { ok, problems, lines }. */
function exportCheck(ctx) {
  return exportRun(ctx, { check: true });
}

// #endregion

// #region Routes run

function seenFile(ctx) {
  return path.join(ctx.feature.dir, 'routes.seen.json');
}

function baseFile(ctx) {
  return path.join(ctx.feature.dir, 'routes.base');
}

function readSeen(ctx) {
  try {
    const data = JSON.parse(fs.readFileSync(seenFile(ctx), 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch (err) {
    return {};
  }
}

function milestoneOf(ctx) {
  try {
    const n = Number(ctx.state().milestone);
    return Number.isInteger(n) && n > 0 ? n : 0;
  } catch (err) {
    return 0;
  }
}

function previousRoutes(seen, milestone) {
  const older = Object.keys(seen).map(Number).filter((n) => Number.isInteger(n) && n < milestone).sort((a, b) => b - a);
  return older.length > 0 ? { label: 'M' + older[0], routes: seen[String(older[0])] } : null;
}

function listOrNone(list) {
  return list.length === 0 ? 'none' : list.join('   ');
}

function routeLines(result) {
  const lines = [`rules routes: ${result.running} running, ${result.inMatrix} in the matrix: ${result.ok ? 'GREEN' : 'RED'}`];
  lines.push('  not in the matrix: ' + listOrNone(result.unknown));
  lines.push('  in the matrix, not running: ' + listOrNone(result.notRunning));
  if (result.notVerified > 0) lines.push(`  not verified: ${result.notVerified} running routes are not in the matrix and there is no baseline (forgectl rules routes --dump <file> --baseline at plan time)`);
  if (result.newSince.length > 0) lines.push(`  new since ${result.since}: ${result.newSince.join('  ')}  -> attacker pass is due for this milestone`);
  return lines;
}

function designRel(ctx) {
  return ctx.feature.docsRel + '/design.md';
}

function writeText(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function routesBaseline(ctx, threat, dump, dumpText) {
  const routes = threat.readDump(dumpText);
  writeText(baseFile(ctx), routes.join('\n') + (routes.length > 0 ? '\n' : ''));
  const data = { ok: true, baseline: true, running: routes.length, inMatrix: 0, unknown: [], notRunning: [], newSince: [], notVerified: 0, tree: treeOf(ctx) };
  ctx.append('rules.routes-checked', data);
  return Object.assign({ lines: [`rules routes: baseline stored, ${routes.length} routes of ${dump.rel}`], problems: [] }, data);
}

/**
 * Compare a route dump with the authorization matrix of the approved design.
 * options: { dump (repo path; default: plan line route-dump), baseline }. Returns { ok, lines, problems, running, inMatrix, unknown, notRunning, newSince, notVerified, skipped? }.
 */
function routesRun(ctx, options) {
  needFeature(ctx);
  const opts = options || {};
  const threat = require('./threat');
  const contract = contractOrNull(ctx);
  const dump = repoPath(ctx, opts.dump || (contract && contract.verify['route-dump']) || DEFAULT_DUMP);
  if (!dump) return refused(['rules routes: the dump file must be a path inside the repo.']);
  const dumpText = readOrNull(dump.abs);
  if (opts.baseline) {
    if (dumpText === null) return refused([`rules routes: ${dump.rel} not found. Start the product and let its route dump test write the file.`]);
    return routesBaseline(ctx, threat, dump, dumpText);
  }
  if (ctx.feature.control.tier === 'S') return { ok: true, skipped: true, reason: 'no design.md in tier S', lines: ['rules routes: no design.md in tier S. Nothing to compare.'], problems: [] };
  const designText = approvedText(ctx, 'design', designRel(ctx));
  if (designText === null) return refused(['rules routes: the design gate is not approved. The matrix comes from the approved design.']);
  const matrix = threat.matrix(designText);
  if (matrix.operations.length === 0) {
    return { ok: true, skipped: true, reason: 'the approved design has no authorization matrix', lines: ['rules routes: the approved design has no authorization matrix. Nothing to compare.'], problems: [] };
  }
  if (dumpText === null) return refused([`rules routes: ${dump.rel} not found. The attack suite writes it; run the milestone verify first.`]);
  const milestone = milestoneOf(ctx);
  const seen = readSeen(ctx);
  const existing = ctx.feature.control.repoType === 'existing' || matrix.scope === 'changed';
  const result = threat.compareRoutes(dumpText, matrix, readOrNull(baseFile(ctx)), { existing, previous: previousRoutes(seen, milestone) });
  result.ok = result.unknown.length === 0 && result.notRunning.length === 0;
  seen[String(milestone)] = threat.readDump(dumpText);
  writeText(seenFile(ctx), JSON.stringify(seen, null, 2) + '\n');
  ctx.append('rules.routes-checked', {
    ok: result.ok, running: result.running, inMatrix: result.inMatrix, unknown: result.unknown, notRunning: result.notRunning,
    newSince: result.newSince, notVerified: result.notVerified, tree: treeOf(ctx),
  });
  const lines = routeLines(result);
  return Object.assign(result, { lines, problems: result.ok ? [] : lines.slice(1, 3) });
}

/** The milestone check of the verify command: running routes against the matrix. { ok, problems, lines }. */
function routesCheck(ctx) {
  return routesRun(ctx, {});
}

// #endregion

module.exports = {
  lint, gateLint, exportRules, requiredIds, requiredRows, gateSummary, sensitive, doneFacts, lintFeature, architectureText, exportRun, exportCheck, ownFiles, routesRun, routesCheck,
  section, tables, linesOf, CATEGORIES, ACTORS, MAX_ROWS, MAX_CASES,
};
