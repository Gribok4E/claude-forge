'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hash = require('./hash');

const MARKERS = {
  spec: '<!-- forge:doc spec v1 -->',
  decisions: '<!-- forge:doc decisions v1 -->',
  domain: '<!-- forge:doc domain v1 -->',
};
const D_HEAD = /^- (D-\d{3}) (\S+) (\S+) (\d{4}-\d{2}-\d{2}) (\S+)$/;
const AN_HEAD = /^- ([AN]-\d{3}) (\S+) (\d{4}-\d{2}-\d{2}) (\S+)(?:\s+(\S.*))?$/s;
const BR_HEAD = /^- (BR-\d{3})(?: \[([^\]]*)\])? (.+)$/s;
const TOP_ITEM = /^(?:[-*+]|0*1[.)])(?:\s|$)/;
const HEADING = /^#{1,6}(?:\s|$)/;
const INDENTED = /^(?: {2,}| ?\t)/;

function linesOf(text) {
  return hash.normalize(typeof text === 'string' ? text : '').split('\n');
}

function cells(line) {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function isSeparator(row) {
  return row.length > 0 && row.every((cell) => /^:?-+:?$/.test(cell));
}

function isComment(line) {
  return /^<!--.*-->$/.test(line.trim());
}

function hasMarker(text, marker) {
  return linesOf(text).some((line) => line.trim() === marker);
}

function listOf(text, separator) {
  return text.split(separator).map((part) => part.trim()).filter(Boolean);
}

/** The lines of every "## " section: Map of title -> lines. Headings inside a code fence do not count. */
function sections(text) {
  const out = new Map();
  let current = null;
  let fence = false;
  for (const line of linesOf(text)) {
    if (/^```/.test(line)) fence = !fence;
    const head = fence ? null : /^## (.+)$/.exec(line);
    if (head) {
      current = head[1].trim();
      if (!out.has(current)) out.set(current, []);
    } else if (current !== null) {
      out.get(current).push(line);
    }
  }
  return out;
}

function readShape(lines) {
  const shape = {};
  const line = lines.find((item) => item.startsWith('Shape:'));
  if (!line) return shape;
  for (const pair of listOf(line.slice('Shape:'.length), /[;,]/)) {
    const at = pair.indexOf('=');
    if (at > 0) shape[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
  }
  return shape;
}

function readReqs(lines) {
  const reqs = [];
  let req = null;
  for (const line of lines) {
    let m;
    if ((m = /^### (R-\d{3})(?: (.*))?$/s.exec(line))) {
      const title = (m[2] || '').trim();
      req = { id: m[1], title, withdrawn: /^\(withdrawn\)/.test(title), source: null, visible: null, signals: null, acs: [], bad: [] };
      reqs.push(req);
    } else if (/^#{1,3} /.test(line)) {
      req = null;
    } else if (!req) {
      continue;
    } else if ((m = /^source:\s*(.*)$/.exec(line))) {
      req.source = listOf(m[1], ',');
    } else if ((m = /^user-visible:\s*(.*)$/.exec(line))) {
      req.visible = m[1].trim();
    } else if ((m = /^Signals:\s*(.*)$/.exec(line))) {
      req.signals = m[1].trim();
    } else if ((m = /^- (AC-\d{3}\.\d+) \(withdrawn\)/.exec(line))) {
      req.acs.push({ id: m[1], tags: [], text: '', withdrawn: true });
    } else if ((m = /^- (AC-\d{3}\.\d+)(?: \[([^\]]*)\])?: (.+)$/s.exec(line))) {
      req.acs.push({ id: m[1], tags: m[2] ? listOf(m[2], ',') : [], text: m[3].trim(), withdrawn: false });
    } else if (/^- AC-/.test(line)) {
      req.bad.push(line);
    }
  }
  return reqs;
}

function readChanges(lines) {
  const changes = [];
  for (const line of lines) {
    const text = line.trim();
    if (text === '' || text === 'none' || isComment(text)) continue;
    const m = /^- (BR-\d{3}) (new|changed|relied on)$/.exec(text);
    changes.push(m ? { id: m[1], how: m[2] } : { bad: text });
  }
  return changes;
}

function newRule(id, calc, form) {
  return { id, calc, form, conds: [], head: null, rows: [], properties: [] };
}

function readRuleLine(table, line, mode) {
  let m;
  if (!line.startsWith('|')) {
    if (table.form === 'comment' && !table.head && (m = /^- ([\w-]+): (.+)$/.exec(line))) table.conds.push({ name: m[1], parts: listOf(m[2], '|') });
    else if ((m = /^property (BR-\d{3}\.\d+): (.+)$/.exec(line))) table.properties.push({ id: m[1], text: m[2].trim() });
    return;
  }
  const row = cells(line);
  if (isSeparator(row)) return;
  if (mode === 'conditions') {
    if (row[0] !== 'condition') table.conds.push({ name: row[0], type: row[1] || '', parts: listOf(row[2] || '', ',') });
  } else if (!table.head) {
    table.head = row[0] === 'id' ? ['row', ...row.slice(1)] : row;
  } else {
    table.rows.push(row);
  }
}

function readRules(lines) {
  const rules = [];
  const noTable = [];
  let table = null;
  let mode = null;
  for (const line of lines) {
    let m;
    if ((m = /^<!-- forge:rule (BR-\d{3})( calc)? -->$/.exec(line.trim()))) {
      table = newRule(m[1], Boolean(m[2]), 'comment');
      mode = 'examples';
      rules.push(table);
    } else if ((m = /^### (BR-\d{3})\b/.exec(line))) {
      table = newRule(m[1], false, 'heading');
      mode = null;
      rules.push(table);
    } else if ((m = /^no table: (BR-\d{3}) \((.+)\)$/.exec(line.trim()))) {
      noTable.push({ id: m[1], reason: m[2] });
    } else if (table && table.form === 'heading' && /^(conditions|examples):$/.test(line.trim())) {
      mode = line.trim().slice(0, -1);
    } else if (table && !isComment(line)) {
      readRuleLine(table, line, mode);
    }
  }
  return { rules, noTable };
}

function newStates(fields) {
  return Object.assign({ id: null, field: null, initial: null, states: [], events: [], head: null, rows: [], ids: [], form: 'comment' }, fields);
}

function readStateNames(st, text) {
  for (const part of listOf(text, st.form === 'heading' ? ',' : '|')) {
    const m = /^(.+?)\s*\((initial|final)\)$/.exec(part);
    st.states.push(m ? m[1] : part);
    if (m && m[2] === 'initial') st.initial = m[1];
  }
}

function readStateRow(st, row) {
  if (!st.head) {
    st.head = row;
    return;
  }
  const idAt = st.head.indexOf('id');
  if (idAt !== -1 && /^BR-\d{3}\.\d+$/.test(row[idAt] || '')) st.ids.push(row[idAt]);
  if (st.form !== 'heading') {
    st.rows.push(row);
    return;
  }
  const at = (name) => st.head.indexOf(name);
  if (at('from') === -1 || at('event') === -1 || at('to') === -1) return;
  st.rows.push([row[at('from')], row[at('event')], row[at('to')]]);
}

function readStates(lines) {
  const out = [];
  let st = null;
  for (const line of lines) {
    let m;
    if ((m = /^<!-- forge:states (\S+) initial=(\S+) -->$/.exec(line.trim()))) {
      st = newStates({ field: m[1], initial: m[2] });
      out.push(st);
    } else if ((m = /^### (BR-\d{3})\b/.exec(line))) {
      st = newStates({ id: m[1], form: 'heading' });
      out.push(st);
    } else if (!st) {
      continue;
    } else if ((m = /^(?:- )?states: (.+)$/.exec(line))) {
      readStateNames(st, m[1]);
    } else if ((m = /^(?:- )?events: (.+)$/.exec(line))) {
      st.events = listOf(m[1], st.form === 'heading' ? ',' : '|');
    } else if (st.form === 'heading' && (m = /^field: (\S+)$/.exec(line))) {
      st.field = m[1];
    } else if (line.startsWith('|')) {
      const row = cells(line);
      if (!isSeparator(row)) readStateRow(st, row);
    }
  }
  for (const item of out) {
    if (item.form === 'heading' && item.head && ['from', 'event', 'to'].every((name) => item.head.includes(name))) item.head = ['from', 'event', 'to'];
    if (!item.field) item.field = item.id;
  }
  return out;
}

function readAbuse(lines) {
  const abuse = [];
  const na = [];
  let head = null;
  for (const line of lines) {
    const m = /^n\/a: ([\w-]+) \((.+)\)$/.exec(line.trim());
    if (m) na.push({ category: m[1], reason: m[2] });
    if (!line.startsWith('|')) continue;
    const row = cells(line);
    if (isSeparator(row)) continue;
    if (!head) {
      head = row;
      continue;
    }
    const cell = (...names) => {
      const at = head.findIndex((name) => names.includes(name));
      return at === -1 ? '' : row[at] || '';
    };
    abuse.push({ id: cell('id'), category: cell('category'), actor: cell('actor'), scenario: cell('scenario', 'case'), end: cell('end', 'ends as') });
  }
  return { abuse, na, head };
}

function readPersonal(lines) {
  const out = [];
  let none = false;
  for (const line of lines) {
    const text = line.trim();
    if (text === '' || isComment(text)) continue;
    if (text === 'none') {
      none = true;
      continue;
    }
    const m = /^- (.+?): (pii|secret) \((.+)\)$/.exec(text);
    out.push(m ? { field: m[1], mark: m[2] } : { bad: text });
  }
  return { personal: out, none };
}

function readNotes(lines, pattern) {
  const out = [];
  for (const line of lines) {
    const m = pattern.exec(line);
    if (m) out.push({ id: m[1], text: m[2].trim() });
  }
  return out;
}

function subDocument(lines) {
  return lines.map((line) => (line.startsWith('### ') ? line.slice(1) : line)).join('\n');
}

/** Parse spec.md (both table forms: the comment form of the spec area and the heading form of templates/parts/spec-rules.md). */
function parseSpec(text) {
  const all = sections(text);
  const get = (name) => all.get(name) || [];
  const rules = readRules(get('Rules by example'));
  const abuse = readAbuse(get('Abuse cases'));
  const personal = readPersonal(get('Personal data and secrets'));
  return {
    hasMarker: hasMarker(text, MARKERS.spec),
    sections: [...all.keys()],
    shape: readShape(get('Summary')),
    reqs: readReqs(get('Requirements')),
    changes: readChanges(get('Rule changes')),
    rules: rules.rules,
    noTable: rules.noTable,
    states: readStates(get('State machines')),
    abuse: abuse.abuse,
    abuseNa: abuse.na,
    abuseHead: abuse.head,
    personal: personal.personal,
    personalNone: personal.none,
    assumptions: readNotes(get('Assumptions'), /^- (A-\d{3}): (.+)$/s),
    open: readNotes(get('Not yet specified'), /^- (N-\d{3}): (.+)$/s).map((item) => Object.assign(item, {
      owner: (/owner: ([^.]+)\./.exec(item.text) || [])[1] || null,
      due: (/due: ([\w-]+)/.exec(item.text) || [])[1] || null,
    })),
    decisionsText: all.has('Decisions') ? subDocument(get('Decisions')) : null,
    planText: all.has('Plan') ? get('Plan').join('\n') : null,
  };
}

function readFields(item, text) {
  for (const piece of text.split(';')) {
    const m = /^\s*([a-z][\w-]*):\s*(.*)$/.exec(piece);
    if (m) item.f[m[1]] = m[2].trim();
  }
}

function readItemLine(item, text) {
  if (/^Q: /.test(text)) {
    item.q = text;
  } else if (/^checked:/.test(text)) {
    item.checked = text.slice('checked:'.length).trim();
  } else if (/^resolved:/.test(text)) {
    item.resolved = text.slice('resolved:'.length).trim();
  } else if (/^D-/.test(item.id)) {
    readFields(item, text);
  } else {
    item.text = item.text || text;
    for (const m of text.matchAll(/(?:^|[\s;.])(by|state): ([^;]+)/g)) item.f[m[1]] = m[2].trim();
  }
}

function newItem(fields, line) {
  const item = Object.assign({ q: null, text: null, f: {}, checked: null, resolved: null }, fields);
  return Object.defineProperty(item, 'lines', { value: [line], enumerable: false });
}

/** Parse decisions.md (or the "Decisions" part of a tier S spec). Each entry holds its raw `lines` (not enumerable): exactly the lines that were read into it. */
function parseDecisions(text) {
  const all = sections(text);
  const get = (name) => all.get(name) || [];
  const out = { hasMarker: hasMarker(text, MARKERS.decisions), sections: [...all.keys()], idea: '', context: [], coverage: [], items: [] };
  out.idea = get('Idea').join('\n').trim();
  out.context = get('Context').map((line) => line.trim()).filter((line) => line !== '' && !isComment(line));
  for (const line of get('Coverage')) {
    const m = /^- ([\w-]+):\s*(.*)$/.exec(line);
    if (m) out.coverage.push({ line: m[1], end: m[2].trim() });
  }
  let item = null;
  for (const line of get('Log')) {
    let m;
    if ((m = D_HEAD.exec(line))) {
      item = newItem({ id: m[1], kind: m[2], state: m[3], date: m[4], origin: m[5] }, line);
      out.items.push(item);
    } else if ((m = AN_HEAD.exec(line))) {
      item = newItem({ id: m[1], kind: m[1][0], state: m[2], date: m[3], origin: m[4] }, line);
      out.items.push(item);
      if (m[5]) readItemLine(item, m[5].trim());
    } else if (item && /^ {2,}\S/.test(line)) {
      item.lines.push(line);
      readItemLine(item, line.trim());
    } else if (line.startsWith('- ')) {
      item = null;
      out.items.push({ bad: line });
    }
  }
  return out;
}

function readStatus(rule, line) {
  let m;
  if ((m = /status: ([\w-]+)(?: \(([^)]*)\))?/.exec(line))) {
    rule.status = m[1];
    rule.statusRef = m[2] || null;
  }
  if ((m = /area: ([^;]+)/.exec(line))) rule.area = m[1].trim();
}

/** True when Markdown joins the line to the list item above it: text right below it, or after a blank line text with an indent. */
function joins(line, afterBlank) {
  if (INDENTED.test(line)) return true;
  return !afterBlank && !HEADING.test(line) && !TOP_ITEM.test(line) && !isComment(line);
}

/** Parse docs/domain.md: glossary lines and BR- blocks. under is the "### Area:" heading above the rule. */
function parseDomain(text) {
  const out = { hasMarker: hasMarker(text, MARKERS.domain), glossary: [], rules: [] };
  let section = null;
  let area = null;
  let rule = null;
  let fence = false;
  let blank = false;
  linesOf(text).forEach((line, index) => {
    let m;
    if (/^```/.test(line)) {
      fence = !fence;
      rule = null;
    } else if (fence) {
      return;
    } else if ((m = /^## (.+)$/.exec(line))) {
      section = m[1].trim();
      rule = null;
    } else if ((m = /^### Area: (.+)$/.exec(line))) {
      area = m[1].trim();
      rule = null;
    } else if ((m = BR_HEAD.exec(line))) {
      rule = { id: m[1], tags: m[2] ? listOf(m[2], ',') : [], text: m[3].trim(), line: index + 1, block: [line.trimEnd()], status: null, statusRef: null, area, under: area };
      blank = false;
      out.rules.push(rule);
    } else if (rule && line.trim() === '') {
      blank = true;
    } else if (rule && joins(line, blank)) {
      blank = false;
      rule.block.push(line.trimEnd());
      readStatus(rule, line);
    } else {
      rule = null;
      if (section === 'Glossary' && (m = /^- ([^:]+): (.+)$/.exec(line))) out.glossary.push({ term: m[1].trim(), text: m[2].trim() });
    }
  });
  return out;
}

const WITHDRAWN_LINE = /^- (BR-\d{3}\.\d+):? \(withdrawn\)$/;
const STRUCTURE_LINE = /^(#{2,6} (R|BR)-\d{3}\b|(conditions|examples):$|- (AC-\d{3}\.\d+|R-\d{3}|BR-\d{3}(\.\d+)?):? \(?withdrawn\)?$)/;

/**
 * Count prose lines: not empty, not in a code fence, not a table row, not an HTML comment. options.untilMarker: stop at that line.
 * The structure lines that the templates require do not count: the R- and BR- headings, the "conditions:" and "examples:" labels and withdrawn stubs.
 * options.skipLog: the entries of the decisions log ("### Log") do not count. Other text under that heading counts.
 */
function proseLines(text, options) {
  const until = options && options.untilMarker ? options.untilMarker : null;
  const skipLog = Boolean(options && options.skipLog);
  let count = 0;
  let fence = false;
  let log = false;
  let entry = false;
  for (const line of linesOf(text)) {
    const trimmed = line.trim();
    if (until && trimmed === until) break;
    if (skipLog && !fence) {
      if (/^#{1,3} /.test(line)) log = trimmed === '### Log';
      entry = log && (D_HEAD.test(line) || AN_HEAD.test(line) || (entry && /^ {2,}\S/.test(line)));
      if (entry) continue;
    }
    if (/^```/.test(trimmed)) {
      fence = !fence;
      continue;
    }
    if (fence || trimmed === '' || trimmed.startsWith('|') || isComment(trimmed) || STRUCTURE_LINE.test(trimmed)) continue;
    count += 1;
  }
  return count;
}

/** 'sha256:<hex>' over the area names and the blocks of the given BR- ids in domain.md. Another rule or the glossary does not change it. */
function rulesHash(domainText, ids) {
  const rules = parseDomain(domainText).rules;
  const parts = [];
  for (const id of [...new Set(ids)].sort()) {
    const blocks = rules.filter((rule) => rule.id === id);
    if (blocks.length === 0) parts.push(`${id} missing`);
    for (const rule of blocks) parts.push(`Area: ${rule.under || ''}`, rule.block.join('\n'));
  }
  return hash.docHash(parts.join('\n'));
}

function idTexts(specText) {
  const spec = parseSpec(specText);
  const out = new Map();
  for (const req of spec.reqs) {
    out.set(req.id, [req.title, (req.source || []).join(','), req.visible, req.signals].join('|'));
    for (const ac of req.acs) out.set(ac.id, ac.withdrawn ? '(withdrawn)' : `[${ac.tags.join(',')}] ${ac.text}`);
  }
  for (const table of spec.rules) for (const row of table.rows) out.set(row[0], row.join('|'));
  for (const row of spec.abuse) out.set(row.id, [row.category, row.actor, row.scenario, row.end].join('|'));
  for (const item of spec.assumptions.concat(spec.open)) out.set(item.id, item.text);
  for (const line of linesOf(specText)) {
    const m = WITHDRAWN_LINE.exec(line.trim());
    if (m && !out.has(m[1])) out.set(m[1], '(withdrawn)');
  }
  return out;
}

/** IDs of R, AC, rule rows, AB, A and N that were added, removed or changed between two spec texts. */
function diffIds(oldSpecText, newSpecText) {
  const before = idTexts(oldSpecText);
  const after = idTexts(newSpecText);
  const added = [...after.keys()].filter((id) => !before.has(id)).sort();
  const removed = [...before.keys()].filter((id) => !after.has(id)).sort();
  const changed = [...after.keys()].filter((id) => before.has(id) && before.get(id) !== after.get(id)).sort();
  return { added, removed, changed };
}

/** The parsed documents from their texts: { tier, texts, spec, decisions, domain, missing }. A missing text is null. */
function fromTexts(texts, tier) {
  const spec = parseSpec(texts.spec || '');
  const useSpecPart = tier === 'S' && typeof texts.decisions !== 'string';
  const decisionsText = useSpecPart ? spec.decisionsText : texts.decisions;
  const missing = [];
  if (typeof texts.spec !== 'string') missing.push('spec');
  if (typeof decisionsText !== 'string') missing.push('decisions');
  if (typeof texts.domain !== 'string') missing.push('domain');
  return {
    tier,
    texts: { spec: texts.spec || '', decisions: decisionsText || '', domain: texts.domain || '' },
    spec,
    decisions: parseDecisions(decisionsText || ''),
    domain: parseDomain(texts.domain || ''),
    decisionsIn: useSpecPart ? 'spec' : 'decisions',
    missing,
  };
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR') return null;
    throw err;
  }
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo) throw Object.assign(new Error('no forge feature on this branch'), { code: 'ENOFEATURE' });
  if (!ctx.feature.docsAbs) throw Object.assign(new Error('the feature record has no docs folder'), { code: 'ENODOCS' });
  return ctx.feature;
}

/** Read and parse spec.md, decisions.md and the domain file of the feature: fromTexts plus { paths, rel }. */
function loadDocs(ctx) {
  const feature = needFeature(ctx);
  const control = feature.control;
  const domainRel = typeof control.domainPath === 'string' && control.domainPath !== '' ? control.domainPath : 'docs/domain.md';
  const paths = {
    spec: path.join(feature.docsAbs, 'spec.md'),
    decisions: path.join(feature.docsAbs, 'decisions.md'),
    domain: path.join(ctx.repo.top, ...domainRel.split('/')),
  };
  const docs = fromTexts({ spec: readText(paths.spec), decisions: readText(paths.decisions), domain: readText(paths.domain) }, control.tier);
  const plan = control.tier === 'S' ? null : readText(path.join(feature.docsAbs, 'plan.md'));
  if (plan !== null) docs.texts.plan = plan;
  docs.paths = paths;
  docs.rel = { spec: feature.docsRel + '/spec.md', decisions: feature.docsRel + '/decisions.md', domain: domainRel };
  return docs;
}

/** The entries of the decisions log: [{ id, state, kind, picked }] (D-, A- and N- entries). */
function decisions(ctx) {
  return loadDocs(ctx).decisions.items.filter((item) => item.id)
    .map((item) => ({ id: item.id, state: item.f.state && !/^D-/.test(item.id) ? item.f.state : item.state, kind: item.kind, picked: item.f.picked || null }));
}

/** The tags of every rule in the domain file: { 'BR-007': [tags] }. */
function domainTags(ctx) {
  const out = {};
  for (const rule of loadDocs(ctx).domain.rules) out[rule.id] = rule.tags.slice();
  return out;
}

module.exports = {
  parseSpec, parseDecisions, parseDomain, proseLines, rulesHash, diffIds, fromTexts, loadDocs, decisions, domainTags,
  sections, linesOf, cells, MARKERS,
};
