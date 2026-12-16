'use strict';
const fs = require('node:fs');
const path = require('node:path');
const hash = require('./hash');
const budget = require('./budget');
const specdoc = require('./specdoc');

const BOTH = ['design', 'architecture'];
const ONLY = ['design'];
const SECTIONS = [
  { id: 'DS-01', title: 'Context and components', profiles: BOTH },
  { id: 'DS-02', title: 'Costly decisions', profiles: BOTH },
  { id: 'DS-03', title: 'Data model and data changes', profiles: ONLY },
  { id: 'DS-04', title: 'Contracts', profiles: ONLY },
  { id: 'DS-05', title: 'Local stack', profiles: BOTH },
  { id: 'DS-06', title: 'Observability', profiles: BOTH },
  { id: 'DS-07', title: 'Quality profile', profiles: BOTH },
  { id: 'DS-08', title: 'Dependency rules', profiles: BOTH },
  { id: 'DS-09', title: 'External calls', profiles: ONLY },
  { id: 'DS-10', title: 'Security', profiles: BOTH },
  { id: 'DS-11', title: 'Tools and downloads', profiles: BOTH },
  { id: 'DS-12', title: 'Migration and rollback', profiles: ONLY },
  { id: 'DS-13', title: 'Risks', profiles: BOTH },
  { id: 'DS-14', title: 'Forge decided', profiles: BOTH },
];
const PROSE_LIMIT = 200;
const SIGNALS_LINES = 40;
const KINDS = ['command', 'image', 'package', 'browser'];
const CHANGE_KINDS = ['additive', 'expand-contract', 'destructive'];
const ALWAYS_ASK = ['data-model', 'key-type', 'public-contract', 'auth-model', 'storage', 'messaging', 'new-dependency', 'transaction-border',
  'tenant-rule', 'error-contract', 'needs-data-migration-to-undo'];
const OLD_APP = /^old app on new schema:\s*(?:(?:yes|no)\s*\((D-\d{3})\)|n\/a\s*\(.+\))\s*$/i;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function linesOf(text) {
  return hash.normalize(typeof text === 'string' ? text : '').split('\n');
}

function isComment(line) {
  return /^<!--.*-->$/.test(line.trim());
}

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

// #region Parse

function tablesOf(lines) {
  const out = [];
  let table = null;
  let fence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) fence = !fence;
    if (fence || !line.trim().startsWith('|')) {
      table = null;
      continue;
    }
    const row = specdoc.cells(line);
    if (row.every((cell) => /^:?-+:?$/.test(cell))) continue;
    if (!table) {
      table = { head: row.map((cell) => cell.toLowerCase()), rows: [] };
      out.push(table);
    } else {
      table.rows.push(row);
    }
  }
  return out;
}

function sectionOf(title, body) {
  const content = body.filter((line) => line.trim() !== '' && !isComment(line));
  const na = content.length === 1 ? /^n\/a:\s*(\S.*)$/.exec(content[0].trim()) : null;
  return {
    title,
    text: body.join('\n'),
    lines: content.length,
    na: na ? na[1].trim() : null,
    inherits: content.length > 0 && /^inherits:\s*architecture\s*$/.test(content[0].trim()),
    tables: tablesOf(body),
  };
}

/** Parse design.md or architecture.md: { sections: { 'DS-01': { title, text, lines, na, inherits, tables: [{ head, rows }] } }, order, twice }. */
function parse(text) {
  const sections = {};
  const order = [];
  const twice = [];
  let current = null;
  let fence = false;
  const close = () => {
    if (!current) return;
    if (sections[current.id]) twice.push(current.id);
    else {
      sections[current.id] = sectionOf(current.title, current.body);
      order.push(current.id);
    }
  };
  for (const line of linesOf(text)) {
    if (/^\s*```/.test(line)) fence = !fence;
    const head = fence ? null : /^##\s+(DS-\d{2})(?:\s+(.*))?$/.exec(line);
    if (head) {
      close();
      current = { id: head[1], title: (head[2] || '').trim(), body: [] };
    } else if (!fence && /^#{1,2}\s/.test(line)) {
      close();
      current = null;
    } else if (current) {
      current.body.push(line);
    }
  }
  close();
  return { sections, order, twice };
}

function rowsWith(parsed, id, names) {
  const section = parsed.sections[id];
  const out = [];
  for (const table of section ? section.tables : []) {
    if (!names.some((name) => table.head.includes(name))) continue;
    for (const row of table.rows) {
      out.push((...keys) => {
        const at = table.head.findIndex((name) => keys.includes(name));
        return at === -1 ? '' : (row[at] || '').trim();
      });
    }
  }
  return out;
}

function decisionId(cell) {
  const m = /D-\d{3}/.exec(cell);
  return m ? m[0] : null;
}

/** The rows of DS-02 "Costly decisions": [{ d, decision, options, choice, why, undo }]. */
function costly(text) {
  return rowsWith(parse(text), 'DS-02', ['d']).map((cell) => ({
    d: decisionId(cell('d')), decision: cell('decision'), options: cell('options'), choice: cell('choice'), why: cell('why'), undo: cell('undo cost', 'undo'),
  }));
}

/**
 * The summary line of the costly decisions. items: the entries of the decisions log.
 * @remarks A decision with "picked: source" follows from a document. The user was not asked, so it is not shown as an answer.
 */
function costlyLine(text, items) {
  const sourced = new Set((items || []).filter((item) => item.f && item.f.picked === 'source').map((item) => item.id));
  const show = (rows) => rows.map((row) => `${row.d || '?'} ${row.decision} = ${row.choice}`).join('; ');
  const rows = costly(text);
  const found = rows.filter((row) => sourced.has(row.d));
  const asked = `costly decisions (your answers): ${show(rows.filter((row) => !sourced.has(row.d))) || 'none'}`;
  return found.length > 0 ? `${asked}. Not asked, they follow a source: ${show(found)}` : asked;
}

/** The rows of DS-14 "Forge decided": [{ d, detail, chosen, undo }]. */
function vetoList(text) {
  return rowsWith(parse(text), 'DS-14', ['d']).map((cell) => ({
    d: decisionId(cell('d')), detail: cell('detail'), chosen: cell('chosen'), undo: cell('undo cost', 'undo'),
  }));
}

function kindOf(kind, name) {
  if (KINDS.includes(kind.toLowerCase())) return kind.toLowerCase();
  if (/playwright|chromium|firefox|webkit|browser/i.test(name)) return 'browser';
  return /^[a-z0-9][a-z0-9._/-]*:[\w][\w.-]*$/.test(name) ? 'image' : 'command';
}

function hereOf(cell) {
  if (/^yes$/i.test(cell)) return true;
  return /^no$/i.test(cell) ? false : null;
}

/** The rows of DS-11 "Tools and downloads": [{ name, kind, version, size, sendsOut, licence, here, install, needed, for }]. here: true, false or null (no cell). */
function toolsList(text) {
  return rowsWith(parse(text), 'DS-11', ['name', 'tool or image', 'tool']).map((cell) => {
    const name = cell('name', 'tool or image', 'tool').replace(/^`|`$/g, '');
    return {
      name,
      kind: kindOf(cell('kind'), name),
      version: cell('version', 'version (pinned)'),
      size: cell('size'),
      sendsOut: cell('sends out'),
      licence: cell('licence', 'license', 'licence or eula'),
      here: hereOf(cell('here')),
      install: cell('install', 'install command'),
      needed: /^optional$/i.test(cell('needed')) ? 'optional' : 'must',
      for: cell('for', 'needed for'),
    };
  });
}

/** The rows of DS-03 "Data model and data changes": [{ change, kind, rollback, loses, d }]. */
function dataChanges(text) {
  return rowsWith(parse(text), 'DS-03', ['change']).map((cell) => ({
    change: cell('change'), kind: cell('kind').toLowerCase(), rollback: cell('rollback'), loses: cell('data lost on rollback', 'loses'), d: decisionId(cell('d')),
  }));
}

/** Counts for a gate summary: { prose, sections, na, inherits }. */
function stats(text) {
  const parsed = parse(text);
  const list = parsed.order.map((id) => parsed.sections[id]);
  return { prose: budget.count(text).prose, sections: list.length, na: list.filter((item) => item.na).length, inherits: list.filter((item) => item.inherits).length };
}

// #endregion

// #region Lint

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR') return null;
    throw err;
  }
}

function lintSections(parsed, profile, isProgram, add) {
  const wanted = SECTIONS.filter((row) => row.profiles.includes(profile));
  const present = wanted.filter((row) => parsed.sections[row.id]).map((row) => row.id);
  const found = parsed.order.filter((id) => present.includes(id));
  for (const row of wanted) {
    const section = parsed.sections[row.id];
    if (!section) add('D1', `section "## ${row.id} ${row.title}" is missing (a section that does not apply holds one line "n/a: <reason>")`);
    else if (section.lines === 0) add('D1', `${row.id} is empty: write the content or one line "n/a: <reason>"`);
    else if (section.inherits && !isProgram) add('D1', `${row.id} says "inherits: architecture", but the feature belongs to no program`);
    else if (section.title !== row.title) add('D1', `${row.id} has the title "${section.title}", expected "${row.title}"`, 'warn');
  }
  if (found.join(' ') !== present.join(' ')) add('D1', `the sections are out of order: ${found.join(', ')}`);
  for (const id of parsed.twice) add('D1', `${id} is there twice`);
  for (const id of parsed.order) {
    if (!wanted.some((row) => row.id === id)) add('D1', `${id} is not a section of ${profile}.md`);
  }
}

function lintSize(name, text, parsed, add) {
  const counted = budget.count(text);
  if (counted.prose > PROSE_LIMIT) add('D2', `${name} has ${counted.prose} prose lines, budget ${PROSE_LIMIT}. Split the feature. Do not shorten to fit.`);
  for (const table of counted.tables) {
    if (table.rows > budget.TABLE_ROWS) add('D2', `the table at line ${table.line} has ${table.rows} rows, at most ${budget.TABLE_ROWS}`);
  }
  const signals = parsed.sections['DS-06'];
  if (signals && signals.lines > SIGNALS_LINES) add('D2', `DS-06 has ${signals.lines} lines, at most ${SIGNALS_LINES}`);
}

function decisionIndex(docs) {
  const out = new Map();
  for (const item of docs.decisions.items) {
    if (!item.id || !/^D-/.test(item.id)) continue;
    const forge = item.state === 'decided' && item.f.picked === 'default';
    out.set(item.id, {
      state: item.state,
      answered: item.state === 'decided' && !forge,
      forgeDecided: forge,
      topic: item.f.topic || null,
      neededBy: item.f['needed-by'] || null,
    });
  }
  return out;
}

function optionCount(cell) {
  return cell.split(/;|\s\/\s|\bor\b|,/).map((part) => part.trim()).filter(Boolean).length;
}

function lintCostly(text, decisions, add) {
  for (const row of costly(text)) {
    const entry = row.d ? decisions.get(row.d) : null;
    const name = row.d || `"${row.decision}"`;
    if (!row.d) add('D3', `DS-02 row ${name} names no D-nnn`);
    else if (!entry) add('D3', `DS-02: ${row.d} is not in the decisions log`);
    else if (!entry.answered) add('D3', `DS-02: ${row.d} is not answered by the user (state ${entry.state}${entry.forgeDecided ? ', picked: default' : ''}). Ask the user. Never pick a costly decision yourself.`);
    if (optionCount(row.options) < 2 && !/^no real alternative: follows \S+/.test(row.options)) {
      add('D3', `DS-02 ${name}: the options cell needs 2 options or "no real alternative: follows <ID or file:line>"`);
    }
  }
}

function lintVeto(text, decisions, alwaysAsk, add) {
  for (const row of vetoList(text)) {
    const entry = row.d ? decisions.get(row.d) : null;
    if (!row.d) add('D4', `DS-14 row "${row.detail}" names no D-nnn`);
    else if (!entry) add('D4', `DS-14: ${row.d} is not in the decisions log`);
    else if (!entry.forgeDecided) add('D4', `DS-14: ${row.d} is not a decision of forge (it needs state decided and "picked: default")`);
    else if (entry.topic && alwaysAsk.includes(entry.topic)) add('D4', `DS-14: ${row.d} has the topic "${entry.topic}". Forge never decides this topic: ask the user and move the row to DS-02.`);
    if (row.undo === '') add('D4', `DS-14 ${row.d || row.detail}: the undo cost is empty`);
  }
}

function lintOpen(docs, decisions, add) {
  for (const [id, entry] of decisions) {
    if (entry.state === 'open' && entry.neededBy === 'design') add('D5', `${id} is open and needed by the design. Ask the user first.`);
  }
  const states = new Map(docs.decisions.items.filter((item) => item.id).map((item) => [item.id, item.f.state || item.state]));
  for (const item of docs.spec.open) {
    const waits = item.due === 'design' || /needed before:\s*design/.test(item.text);
    if (waits && states.get(item.id) !== 'answered') add('D5', `${item.id} of spec.md must be answered before the design`);
  }
}

function imagesNamed(sectionText) {
  const out = new Set();
  for (const m of String(sectionText || '').matchAll(/`([^`\s]+)`/g)) {
    const parts = /^([a-z0-9][a-z0-9._/-]*):([\w][\w.-]*)$/.exec(m[1]);
    if (parts && !(/\.[a-z]{1,6}$/i.test(parts[1]) && /^\d+$/.test(parts[2])) && !/^(https?|file|localhost)$/.test(parts[1])) out.add(m[1]);
  }
  return [...out];
}

function lintTools(parsed, text, options, add) {
  const rows = toolsList(text);
  const envcheck = guarded('./envcheck');
  const check = options.check || (envcheck ? envcheck.check : null);
  const checked = check ? check(rows, { env: options.env }) : [];
  rows.forEach((row, index) => {
    if (row.name === '') return add('D6', `DS-11 row ${index + 1} has no name`);
    if (row.version === '' || /latest|<.*>/i.test(row.version)) add('D6', `DS-11 ${row.name}: pin the version (never "latest")`);
    for (const [key, label] of [['sendsOut', 'sends out'], ['licence', 'licence'], ['install', 'install']]) {
      if (row[key] === '') add('D6', `DS-11 ${row.name}: the cell "${label}" is empty`);
    }
    const now = checked[index];
    if (row.here === null) add('D6', `DS-11 ${row.name}: the cell "here" must be yes or no`);
    else if (now && !now.unchecked && now.here !== row.here) {
      add('D6', `DS-11 ${row.name}: the cell "here" says ${row.here ? 'yes' : 'no'}, this machine says ${now.here ? 'yes' : 'no'}${now.found ? ` (${now.found})` : ''}. Run forgectl baseline env.`);
    }
    return null;
  });
  const names = new Set(rows.flatMap((row) => [row.name, `${row.name}:${row.version}`]));
  for (const id of ['DS-05', 'DS-06', 'DS-07']) {
    for (const image of imagesNamed(parsed.sections[id] ? parsed.sections[id].text : '')) {
      if (!names.has(image)) add('D6', `${id} names the image ${image}, which has no row in DS-11`);
    }
  }
}

function lintScreens(ctx, parsed, add) {
  const approved = guarded('./approved');
  const list = approved ? approved.text(ctx, 'ui-flows', `${ctx.feature.docsRel}/ui/screens.md`) : null;
  if (list === null) return;
  const section = parsed.sections['DS-04'];
  const rowText = section ? section.tables.flatMap((table) => table.rows.map((row) => row.join(' | '))).join('\n') : '';
  for (const id of new Set(list.match(/SC-\d{3}/g) || [])) {
    if (!new RegExp(id + '(?![\\w.-])').test(rowText)) add('D7', `${id} of the approved screen list is in no row of DS-04`);
  }
}

function lintData(text, parsed, decisions, unrecorded, add) {
  const rows = dataChanges(text);
  for (const row of rows) {
    if (!CHANGE_KINDS.includes(row.kind)) add('D8', `DS-03 "${row.change}": the kind must be ${CHANGE_KINDS.join(', ')}`);
    const entry = row.d ? decisions.get(row.d) : null;
    if (row.kind === 'destructive' && !(entry && entry.answered)) add('D8', `DS-03 "${row.change}" is destructive: it needs a D-nnn that the user answered`);
    else if (row.kind === 'destructive' && unrecorded(row.d)) add('D8', `DS-03 "${row.change.slice(0, 40)}" is destructive: ${unrecorded(row.d)}`);
  }
  if (rows.length === 0) return;
  const section = parsed.sections['DS-12'];
  const line = section ? section.text.split(/\r?\n/).map((item) => item.trim().replace(/^[-*]\s+/, '')).find((item) => /^old app on new schema:/i.test(item)) : null;
  const m = line ? OLD_APP.exec(line) : null;
  if (!m) add('D8', 'DS-03 has data changes: DS-12 needs the line "old app on new schema: yes|no (D-nnn)" or "old app on new schema: n/a (reason)"');
  else if (m[1] && !(decisions.get(m[1]) && decisions.get(m[1]).state === 'decided')) add('D8', `DS-12: ${m[1]} of the line "old app on new schema" is not a decided decision`);
}

function lintIds(ctx, add) {
  const tracelib = guarded('./tracelib');
  if (!tracelib) return;
  for (const problem of tracelib.traceDocs(ctx, { gate: 'design' }).problems) add('D9', `${problem.code}: ${problem.msg}`);
}

function headText(top, rel) {
  const shown = require('./git').git(top, ['show', `HEAD:${rel}`]);
  return shown.code === 0 ? shown.stdout : null;
}

function lintProgram(ctx, add) {
  const control = ctx.feature.control;
  const stored = control.extra && control.extra.programHashes;
  if (!control.program || !stored) return;
  const root = path.posix.join(path.posix.dirname(ctx.feature.docsRel), control.program);
  for (const name of ['product', 'architecture']) {
    const text = headText(ctx.repo.top, `${root}/${name}.md`);
    if (stored[name] && (text === null || hash.docHash(text) !== stored[name])) add('D10', `${name}.md of the program changed after its approval. Approve the gate product again on the program branch.`);
  }
}

function lintPatterns(ctx, parsed, add) {
  const rows = rowsWith(parsed, 'DS-01', ['concern']);
  if (rows.length === 0) return add('D11', 'an existing repo needs the table "Patterns to follow" in DS-01 (Concern | Standard | Example file:line) with one row or more');
  for (const cell of rows) {
    const example = cell('example file:line', 'example').replace(/^`|`$/g, '');
    const m = /^(.+):(\d+)$/.exec(example);
    const text = m ? headText(ctx.repo.top, m[1].replace(/\\/g, '/')) : null;
    if (!m) add('D11', `pattern "${cell('concern')}": the example must be file:line`);
    else if (text === null) add('D11', `pattern "${cell('concern')}": ${m[1]} does not exist at HEAD`);
    else if (Number(m[2]) < 1 || Number(m[2]) > linesOf(text).length) add('D11', `pattern "${cell('concern')}": ${m[1]} has no line ${m[2]}`);
  }
  return null;
}

function alwaysAskOf(ctx) {
  const catalogue = guarded('./catalogue');
  try {
    const list = catalogue ? catalogue.load(ctx.pluginRoot).alwaysAsk : null;
    return Array.isArray(list) && list.length > 0 ? list : ALWAYS_ASK;
  } catch (err) {
    return ALWAYS_ASK;
  }
}

/**
 * Lint design.md (profile 'design') or an architecture.md (profile 'architecture', options.file): [{ id: 'D1'..'D11', level, msg }].
 * options.check replaces envcheck.check (tests). Throws EDESIGN_NOFILE.
 */
function lintDesign(ctx, options) {
  const opts = options || {};
  const profile = opts.profile || 'design';
  if (!ctx || !ctx.feature || !ctx.repo) throw fail('ENOFEATURE', 'no forge feature on this branch');
  const file = opts.file || path.join(ctx.feature.docsAbs, 'design.md');
  const text = readOrNull(file);
  if (text === null) throw fail('EDESIGN_NOFILE', `${path.basename(file)} does not exist. Create it from templates/${profile}.md.`);
  const problems = [];
  const seen = new Set();
  const add = (id, msg, level) => {
    if (seen.has(id + msg)) return;
    seen.add(id + msg);
    problems.push({ id, level: level || 'error', msg });
  };
  const control = ctx.feature.control;
  const parsed = parse(text);
  const docs = specdoc.loadDocs(ctx);
  const decisions = decisionIndex(docs);
  lintSections(parsed, profile, Boolean(control.program), add);
  lintSize(path.basename(file), text, parsed, add);
  lintCostly(text, decisions, add);
  lintVeto(text, decisions, alwaysAskOf(ctx), add);
  lintOpen(docs, decisions, add);
  lintTools(parsed, text, { check: opts.check, env: ctx.env }, add);
  if (profile !== 'design') return problems;
  if (control.ui === true) lintScreens(ctx, parsed, add);
  lintData(text, parsed, decisions, (id) => require('./decisions').unrecorded(ctx, id), add);
  lintIds(ctx, add);
  lintProgram(ctx, add);
  if (control.repoType === 'existing') lintPatterns(ctx, parsed, add);
  return problems;
}

// #endregion

module.exports = { SECTIONS, ALWAYS_ASK, parse, costly, costlyLine, vetoList, toolsList, dataChanges, stats, lintDesign };
