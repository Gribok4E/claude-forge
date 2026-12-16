'use strict';
const fs = require('node:fs');
const path = require('node:path');
const specdoc = require('./specdoc');

const GATE_ORDER = ['spec', 'ui-kit', 'ui-flows', 'design', 'plan'];
const HOME_GATE = { 'spec.md': 'spec', 'decisions.md': 'spec', 'docs/domain.md': 'spec', 'design.md': 'design', 'plan.md': 'plan' };
const ROW_PREFIX = { id: 'BR-row', pattern: 'BR-\\d{3}\\.\\d+', file: 'spec.md' };
const SELF_CHECKED = new Set(['R', 'AC', 'AB', 'A', 'N', 'BR', 'BR-row']);
const DEFAULT_PREFIXES = [
  { id: 'R', pattern: 'R-\\d{3}', file: 'spec.md' },
  { id: 'AC', pattern: 'AC-\\d{3}\\.\\d+', file: 'spec.md' },
  { id: 'BR', pattern: 'BR-\\d{3}', file: 'docs/domain.md' },
  { id: 'A', pattern: 'A-\\d{3}', file: 'spec.md' },
  { id: 'N', pattern: 'N-\\d{3}', file: 'spec.md' },
  { id: 'D', pattern: 'D-\\d{3}', file: 'decisions.md' },
  { id: 'AB', pattern: 'AB-\\d{3}', file: 'spec.md' },
];
const MAX_IMPACT_FILES = 400;
const DOMAIN = 'docs/domain.md';

function problem(code, id, msg) {
  return { code, id, msg, level: 'error' };
}

function prefixRows(prefixes) {
  const rows = (Array.isArray(prefixes) && prefixes.length > 0 ? prefixes : DEFAULT_PREFIXES)
    .map((row) => (typeof row === 'string' ? DEFAULT_PREFIXES.find((item) => item.id === row) || { id: row, pattern: `${row}-\\d{3}`, file: null } : row));
  return rows.some((row) => row.id === 'BR') ? [ROW_PREFIX, ...rows] : rows;
}

function scanner(rows) {
  return new RegExp(`(?<![A-Za-z0-9-])(?:${rows.map((row) => `(${row.pattern})`).join('|')})(?![A-Za-z0-9])`, 'g');
}

function defStart(line) {
  const m = /^\s*(?:#{1,6} |[-*] |\| ?|property )/.exec(line);
  return m ? m[0].length : -1;
}

/** Find the IDs of a text: { defs: [{ id, line, prefix, heading }], refs: [{ id, line, prefix }] }. A definition starts a heading, a list item or a table row. */
function scanIds(text, prefixes) {
  const rows = prefixRows(prefixes);
  const pattern = scanner(rows);
  const defs = [];
  const refs = [];
  let fence = false;
  specdoc.linesOf(text).forEach((line, index) => {
    if (/^\s*```/.test(line)) fence = !fence;
    if (fence) return;
    const start = defStart(line);
    for (const m of line.matchAll(pattern)) {
      const prefix = rows[m.slice(1).findIndex((group) => group !== undefined)].id;
      const entry = { id: m[0], line: index + 1, prefix };
      if (m.index === start) defs.push(Object.assign(entry, { heading: /^\s*#/.test(line) }));
      else refs.push(entry);
    }
  });
  return { defs, refs };
}

function liveReqs(spec) {
  return spec.reqs.filter((req) => !req.withdrawn);
}

function specIds(docs) {
  const { spec, decisions, domain } = docs;
  return {
    items: new Map(decisions.items.filter((item) => item.id).map((item) => [item.id, item])),
    rules: new Map(domain.rules.map((rule) => [rule.id, rule])),
    rows: new Set([...spec.rules.flatMap((table) => table.rows.map((row) => row[0])), ...spec.states.flatMap((table) => table.ids || [])]),
    withdrawn: new Set([
      ...spec.reqs.filter((req) => req.withdrawn).map((req) => req.id),
      ...spec.reqs.flatMap((req) => req.acs.filter((ac) => ac.withdrawn || req.withdrawn).map((ac) => ac.id)),
    ]),
    own: new Set([
      ...spec.reqs.map((req) => req.id),
      ...spec.reqs.flatMap((req) => req.acs.map((ac) => ac.id)),
      ...spec.abuse.map((row) => row.id),
      ...spec.assumptions.map((item) => item.id),
      ...spec.open.map((item) => item.id),
    ]),
  };
}

function traceSources(docs, known, ticket, out) {
  for (const req of liveReqs(docs.spec)) {
    if (!req.source || req.source.length === 0) {
      out.push(problem('T10', req.id, `${req.id} has no source: nobody asked for it. Remove it or ask the user.`));
      continue;
    }
    for (const source of req.source) {
      const rule = known.rules.get(source);
      const ok = /^D-/.test(source) ? known.items.has(source) : (rule && rule.status === 'confirmed') || (Boolean(ticket) && source === ticket) || source === 'idea';
      if (!ok) out.push(problem('T10', req.id, `${req.id}: source "${source}" is not a decision, a confirmed rule, the ticket ${ticket || '(none)'} or "idea"`));
    }
  }
}

function traceExamples(docs, known, out) {
  for (const req of liveReqs(docs.spec)) {
    for (const ac of req.acs) {
      const example = /Example: (.+)$/.exec(ac.text || '');
      if (!example) continue;
      for (const m of example[1].matchAll(/(BR-\d{3})\.(\d+)(?:-(\d+))?/g)) {
        for (let n = Number(m[2]); n <= Number(m[3] || m[2]) && n < Number(m[2]) + 100; n += 1) {
          if (!known.rows.has(`${m[1]}.${n}`)) out.push(problem('T15', ac.id, `${ac.id}: example row ${m[1]}.${n} does not exist`));
        }
      }
    }
  }
}

/** The task cards of the plan: plan.md, or the plan part of a tier S spec.md: { live, withdrawn } (sets of IDs). */
function cardIds(docs) {
  const plandoc = require('./plandoc');
  const text = (docs.tier === 'S' ? docs.texts.spec : docs.texts.plan) || '';
  const ids = (list) => new Set(list.map((card) => card.id));
  return { live: ids(plandoc.parseTasks(text)), withdrawn: ids(plandoc.withdrawnTasks(text)) };
}

/**
 * T21: each decided rule or scope decision names what carries it.
 * @remarks A task card of plan.md (tier S: of spec.md) carries a scope decision only. A rule needs an ID that a test can prove.
 */
function traceCarriers(docs, known, out) {
  const cards = cardIds(docs);
  for (const item of docs.decisions.items) {
    if (!item.id || !/^D-/.test(item.id) || item.state !== 'decided' || !['rule', 'scope'].includes(item.kind)) continue;
    const carrier = item.f.carrier || '';
    if (carrier === '') {
      out.push(problem('T21', item.id, `${item.id} has no carrier (R, AC, BR, A) and no "no effect (reason)"`));
    } else if (!/^no effect \(.+\)$/.test(carrier)) {
      for (const id of carrier.split(',').map((part) => part.trim()).filter(Boolean)) {
        if (known.withdrawn.has(id) || (cards.withdrawn.has(id) && !cards.live.has(id))) out.push(problem('T21', item.id, `${item.id}: carrier ${id} is withdrawn`));
        else if (cards.live.has(id)) {
          if (item.kind !== 'scope') out.push(problem('T21', item.id, `${item.id}: carrier ${id} is a task card. A rule decision needs an R, AC, BR or A`));
        } else if (!known.own.has(id) && !known.rules.has(id) && !known.rows.has(id)) out.push(problem('T21', item.id, `${item.id}: carrier ${id} does not exist`));
      }
    }
  }
}

function traceAbuse(docs, known, out) {
  for (const row of docs.spec.abuse) {
    const end = /^(R-\d{3}|AC-\d{3}\.\d+|BR-\d{3}\.\d+|risk (D-\d{3}))$/.exec(row.end || '');
    if (!end) continue;
    const risk = end[2] ? known.items.get(end[2]) : null;
    if (end[2] && !(risk && risk.kind === 'risk')) out.push(problem('T60', row.id, `${row.id}: ${end[2]} is not a decision of kind "risk"`));
    else if (/^(R|AC)-/.test(end[1]) && !known.own.has(end[1])) out.push(problem('T60', row.id, `${row.id}: ${end[1]} does not exist`));
    else if (/^BR-/.test(end[1]) && !known.rows.has(end[1])) out.push(problem('T60', row.id, `${row.id}: row ${end[1]} does not exist`));
  }
}

/** The joins inside spec.md, decisions.md and domain.md: problems T10, T15, T21, T25, T30, T60. */
function traceSpec(docs, options) {
  const ticket = options && options.ticket ? options.ticket : null;
  const known = specIds(docs);
  const out = [];
  traceSources(docs, known, ticket, out);
  traceExamples(docs, known, out);
  traceCarriers(docs, known, out);
  for (const open of docs.spec.open) if (!known.items.has(open.id)) out.push(problem('T25', open.id, `${open.id} is not in the decisions log`));
  for (const change of docs.spec.changes) if (change.id && !known.rules.has(change.id)) out.push(problem('T30', change.id, `${change.id} is not in domain.md`));
  traceAbuse(docs, known, out);
  return out;
}

function gateRank(gate) {
  const at = GATE_ORDER.indexOf(gate);
  return at === -1 ? GATE_ORDER.length : at;
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

function cataloguePrefixes(ctx) {
  try {
    const cat = JSON.parse(fs.readFileSync(path.join(ctx.pluginRoot, 'rules', 'catalogue.json'), 'utf8').replace(/^\uFEFF/, ''));
    const rows = (cat.prefixes || []).filter((row) => HOME_GATE[row.file] !== undefined && typeof row.pattern === 'string');
    return rows.length > 0 ? rows : DEFAULT_PREFIXES;
  } catch (err) {
    return DEFAULT_PREFIXES;
  }
}

/** The rows of rules/trace-rules.json, or [] when the file is missing or broken. */
function loadRules(pluginRoot) {
  try {
    const rows = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'rules', 'trace-rules.json'), 'utf8').replace(/^\uFEFF/, ''));
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    return [];
  }
}

function featureDocs(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo || !ctx.feature.docsAbs) throw Object.assign(new Error('no forge feature on this branch'), { code: 'ENOFEATURE' });
  const domainRel = ctx.feature.control.domainPath || 'docs/domain.md';
  const files = new Map();
  for (const name of ['spec.md', 'decisions.md', 'design.md', 'plan.md']) files.set(name, readOrNull(path.join(ctx.feature.docsAbs, name)));
  files.set(DOMAIN, readOrNull(path.join(ctx.repo.top, ...domainRel.split('/'))));
  return files;
}

function homeOf(row, tier, files) {
  if (row.file === 'decisions.md' && tier === 'S' && files.get('decisions.md') === null) return 'spec.md';
  return row.file;
}

function scanAll(files, rows) {
  const scans = new Map();
  for (const [name, text] of files) {
    if (text === null) continue;
    const scan = scanIds(text, rows);
    if (name === DOMAIN) {
      scan.defs = scan.defs.filter((entry) => entry.prefix === 'BR');
      scan.refs = scan.refs.filter((entry) => entry.prefix === 'BR');
    }
    scans.set(name, scan);
  }
  return scans;
}

function ruleProblems(rule, files, scans, manual) {
  const from = scans.get(rule.definedIn);
  const target = files.get(rule.mustAppearIn);
  const out = [];
  if (!from) return out;
  const there = target === null || target === undefined ? { defs: [], refs: [] } : scans.get(rule.mustAppearIn);
  const seen = new Set(there.defs.concat(there.refs).map((entry) => entry.id));
  for (const id of new Set(from.defs.filter((entry) => entry.prefix === rule.prefix).map((entry) => entry.id))) {
    if (seen.has(id) || (rule.except === 'manual' && manual.has(id))) continue;
    out.push(problem(rule.code, id, String(rule.message || '{id} is not in ' + rule.mustAppearIn).replace(/\{id\}/g, id)));
  }
  return out;
}

/** T01, T02 and the rows of trace-rules.json over all documents of the feature: { problems, defined, references }. options: { gate, rules, prefixes }. */
function traceDocs(ctx, options) {
  const opts = options || {};
  const gate = opts.gate || 'spec';
  const files = featureDocs(ctx);
  const tier = ctx.feature.control.tier;
  const rows = prefixRows(opts.prefixes || cataloguePrefixes(ctx)).map((row) => Object.assign({}, row, { file: homeOf(row, tier, files) }));
  const scans = scanAll(files, rows);
  const home = new Map(rows.map((row) => [row.id, row.file]));
  const defined = new Map();
  const problems = [];
  let references = 0;
  for (const [name, scan] of scans) {
    const byId = new Map();
    for (const def of scan.defs) {
      if (home.get(def.prefix) !== name) continue;
      if (!byId.has(def.id)) byId.set(def.id, []);
      byId.get(def.id).push(def);
    }
    for (const [id, list] of byId) {
      const headings = list.filter((def) => def.heading);
      const counted = headings.length > 0 ? headings : list;
      defined.set(id, { file: name, line: counted[0].line });
      if (counted.length > 1 && !SELF_CHECKED.has(counted[0].prefix)) {
        problems.push(problem('T02', id, `${id} is defined twice in ${name} (lines ${counted[0].line} and ${counted[1].line})`));
      }
    }
  }
  const missing = new Set();
  for (const [name, scan] of scans) {
    for (const entry of scan.defs.concat(scan.refs)) {
      const homeFile = home.get(entry.prefix);
      const isDef = scan.defs.includes(entry) && homeFile === name;
      if (isDef) continue;
      references += 1;
      const foreignHeading = entry.heading && homeFile !== name && !(entry.prefix === 'BR' && name === 'spec.md');
      if (foreignHeading && defined.has(entry.id)) problems.push(problem('T02', entry.id, `${entry.id} is defined in ${homeFile} and again in ${name}:${entry.line}`));
      if (defined.has(entry.id) || missing.has(entry.id) || gateRank(HOME_GATE[homeFile]) > gateRank(gate)) continue;
      missing.add(entry.id);
      problems.push(problem('T01', entry.id, `${entry.id} (${name}:${entry.line}) is defined nowhere`));
    }
  }
  const manual = new Set(files.get('spec.md') === null ? [] : specdoc.parseSpec(files.get('spec.md')).reqs
    .flatMap((req) => req.acs.filter((ac) => ac.tags.some((tag) => tag.startsWith('manual'))).map((ac) => ac.id)));
  for (const rule of Array.isArray(opts.rules) ? opts.rules : loadRules(ctx.pluginRoot)) {
    if (gateRank(rule.gate) <= gateRank(gate)) problems.push(...ruleProblems(rule, files, scans, manual));
  }
  return { problems, defined: defined.size, references };
}

function markdownFiles(dir, prefix, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return out;
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (out.length >= MAX_IMPACT_FILES) break;
    const rel = prefix === '' ? entry.name : prefix + '/' + entry.name;
    if (entry.isDirectory() && !entry.name.startsWith('.')) markdownFiles(path.join(dir, entry.name), rel, out);
    else if (entry.isFile() && /\.md$/i.test(entry.name)) out.push(rel);
  }
  return out;
}

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function impactPattern(id) {
  const parts = [escape(id) + '(?![0-9])'];
  const req = /^R-(\d{3})$/.exec(id);
  if (req) parts.push(`AC-${req[1]}\\.\\d+`);
  return new RegExp(`(?<![A-Za-z0-9-])(?:${parts.join('|')})`);
}

/** Every document line that refers to one of the IDs: [{ id, file, line, text }]. file is relative to the repo. */
function impact(ctx, ids) {
  if (!ctx || !ctx.feature || !ctx.repo || !ctx.feature.docsAbs) throw Object.assign(new Error('no forge feature on this branch'), { code: 'ENOFEATURE' });
  const domainRel = ctx.feature.control.domainPath || 'docs/domain.md';
  const files = markdownFiles(ctx.feature.docsAbs, '', []).map((rel) => ctx.feature.docsRel + '/' + rel);
  if (!files.includes(domainRel)) files.push(domainRel);
  const out = [];
  for (const id of ids) {
    const pattern = impactPattern(id);
    for (const file of files) {
      const text = readOrNull(path.join(ctx.repo.top, ...file.split('/')));
      if (text === null) continue;
      specdoc.linesOf(text).forEach((line, index) => {
        if (pattern.test(line)) out.push({ id, file, line: index + 1, text: line.trim() });
      });
    }
  }
  return out;
}

/** The forms of an ID in a test name: 'AC-001.2' -> ['AC-001.2', 'AC_001_2', 'AC001_2']. */
function idPatterns(id) {
  const text = String(id);
  const under = text.replace(/[-.]/g, '_');
  const at = under.indexOf('_');
  const short = at === -1 ? under : under.slice(0, at) + under.slice(at + 1);
  return [...new Set([text, under, short])];
}

function holdsId(name, id) {
  return idPatterns(id).some((form) => new RegExp(`(?<![A-Za-z0-9])${escape(form)}(?![0-9])`).test(name));
}

/** Join IDs with a merged test result: { passed, failed, missing, matchedTests }. Red when failed or missing is not empty, or matchedTests is 0. */
function traceTests(ids, mergedResult) {
  const tests = mergedResult && Array.isArray(mergedResult.tests) ? mergedResult.tests : [];
  const matched = new Set();
  const out = { passed: [], failed: [], missing: [], matchedTests: 0 };
  for (const id of ids) {
    const hits = tests.filter((test) => holdsId(`${test.className || ''} ${test.name || ''}`, id));
    for (const test of hits) matched.add(test);
    if (hits.some((test) => test.outcome === 'failed')) out.failed.push(id);
    else if (hits.some((test) => test.outcome === 'passed')) out.passed.push(id);
    else out.missing.push(id);
  }
  out.matchedTests = matched.size;
  return out;
}

module.exports = { scanIds, traceSpec, traceDocs, impact, idPatterns, traceTests, loadRules, gateRank, GATE_ORDER };
