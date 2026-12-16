'use strict';
const fs = require('node:fs');
const path = require('node:path');
const specdoc = require('./specdoc');

const TAGS = ['money', 'permissions', 'state', 'personal-data'];
const AC_TAGS = ['calc', 'state', 'perm', 'limit', 'fail', 'manual'];
const NEED_EXAMPLE = ['calc', 'state', 'perm', 'limit'];
const ACTORS = ['user', 'careless-user', 'insider', 'competitor'];
const ROW_KINDS = ['normal', 'edge', 'abuse'];
const D_KINDS = ['rule', 'scope', 'default', 'risk', 'target'];
const D_STATES = ['open', 'decided', 'withdrawn'];
const PICKED = ['recommended', 'other', 'free', 'source', 'default', 'delegated'];
const STATUSES = ['confirmed', 'observed', 'proposed'];
const ORIGIN = /^(round-\d+|gate-[a-z0-9-]+|chat|change|checker|attacker)$/;
const GATES = ['spec', 'design', 'plan'];
const COVERAGE_END = /^(answered \(.+\)|not relevant \(.+\)|assumed \(A-\d{3}(, A-\d{3})*\)|open \(N-\d{3}(, N-\d{3})*\))$/;
const SECTIONS = {
  S: ['Summary', 'Non-goals', 'Requirements', 'Rule changes', 'Rules by example', 'Abuse cases', 'Assumptions', 'Not yet specified', 'Decisions', 'Plan'],
  M: ['Summary', 'Goals', 'Non-goals', 'Users', 'Requirements', 'Rule changes', 'Rules by example', 'State machines', 'Abuse cases',
    'Personal data and secrets', 'Assumptions', 'Not yet specified'],
};
const COVERAGE = {
  S: ['goal', 'main-flow', 'errors', 'out-of-scope'],
  M: ['goal', 'actors', 'main-flow', 'states', 'data-lifecycle', 'errors', 'limits', 'time-money', 'existing-data', 'integrations', 'rollout', 'out-of-scope'],
  L: ['goal', 'actors', 'features', 'entities', 'journeys', 'constraints', 'first-release', 'out-of-scope'],
};
const QUESTIONS = {
  L40: 'what is the right form of this table?',
  L41: 'which partition does this value belong to?',
  L43: 'which result is right?',
  L44: 'what is the result at this bound?',
  L50: 'which state is the first one?',
  L51: 'is this transition allowed?',
};
const DRAFT_CODES = ['L40', 'L41', 'L42', 'L43', 'L44', 'L50', 'L51'];
const CODES = ['L01', 'L02', 'L03', 'L04', 'L11', 'L12', 'L13', 'L14', 'L15', 'L16', 'L17', 'L20', 'L22', 'L23', 'L24', 'L25', 'L26',
  'L30', 'L31', 'L32', 'L40', 'L41', 'L42', 'L43', 'L44', 'L50', 'L51', 'L60', 'L61'];

function collector() {
  const problems = [];
  const add = (code, id, msg) => problems.push({ code, id, msg, level: 'error' });
  return { problems, add };
}

function numberOf(value) {
  const text = String(value).replace(/,/g, '').trim();
  return text === '' ? NaN : Number(text);
}

function rangeOf(part) {
  const m = /^(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)?$/.exec(part);
  return m ? { lo: Number(m[1]), hi: m[2] === undefined ? Infinity : Number(m[2]) } : null;
}

function partsOf(cond, value) {
  const hits = [];
  cond.parts.forEach((part, index) => {
    const range = rangeOf(part);
    if (range) {
      const n = numberOf(value);
      if (!Number.isNaN(n) && n >= range.lo && n <= range.hi) hits.push(index);
    } else if (part === value) {
      hits.push(index);
    }
  });
  return hits;
}

function product(lists) {
  return lists.reduce((acc, list) => acc.flatMap((head) => list.map((item) => [...head, item])), [[]]);
}

function lintRows(table, add) {
  const seen = new Set();
  const cover = new Map();
  const n = table.conds.length;
  for (const row of table.rows) {
    const id = row[0];
    if (!new RegExp('^' + table.id + '\\.\\d+$').test(id) || seen.has(id)) add('L40', table.id, `${table.id}: row id "${id}" must be ${table.id}.<n> and unique`);
    seen.add(id);
    if (!ROW_KINDS.includes(row[n + 2])) add('L40', table.id, `${id}: kind must be normal, edge or abuse`);
    const index = [];
    for (let c = 0; c < n; c += 1) {
      const all = table.conds[c].parts.map((_, i) => i);
      const hits = row[c + 1] === '*' ? all : partsOf(table.conds[c], row[c + 1] || '');
      if (hits.length !== 1 && row[c + 1] !== '*') {
        add('L41', table.id, `${id}: value "${row[c + 1]}" of "${table.conds[c].name}" is in ${hits.length} partitions (must be exactly 1, or "*")`);
        index.push([]);
      } else {
        index.push(hits);
      }
    }
    for (const combo of product(index)) {
      const key = combo.join(',');
      if (!cover.has(key)) cover.set(key, []);
      cover.get(key).push({ id, result: row[n + 1] });
    }
  }
  return cover;
}

function lintBounds(table, add) {
  table.conds.forEach((cond, at) => {
    for (const part of cond.parts) {
      const range = rangeOf(part);
      if (!range) continue;
      for (const bound of [range.lo, range.hi]) {
        if (!Number.isFinite(bound)) continue;
        if (!table.rows.some((row) => numberOf(row[at + 1]) === bound)) add('L44', table.id, `${table.id}: no row with ${cond.name}=${bound} (bound of ${part})`);
      }
    }
  });
}

/** Lint one rule table: header, row ids, partitions, coverage, one result per combination, range bounds. */
function lintRule(table) {
  const { problems, add } = collector();
  const want = ['row', ...table.conds.map((cond) => cond.name), 'result', 'kind'];
  if (!table.head || table.head.join('|') !== want.join('|')) {
    add('L40', table.id, `${table.id}: table header must be: ${want.join(' | ')}`);
    return problems;
  }
  if (table.rows.length > 16) add('L40', table.id, `${table.id}: ${table.rows.length} rows. A table has at most 16 rows: split the rule.`);
  const cover = lintRows(table, add);
  for (const combo of product(table.conds.map((cond) => cond.parts.map((_, i) => i)))) {
    const rows = cover.get(combo.join(',')) || [];
    const name = combo.map((i, c) => `${table.conds[c].name}=${table.conds[c].parts[i]}`).join(', ');
    if (rows.length === 0) add('L42', table.id, `${table.id}: no row for ${name}. Ask: what is the result?`);
    else if (!table.calc && new Set(rows.map((row) => row.result)).size > 1) {
      add('L43', table.id, `${table.id}: ${name} has ${rows.length} rows with different results (${rows.map((row) => row.id).join(', ')})`);
    }
  }
  lintBounds(table, add);
  return problems;
}

/** Lint one state table: header, initial state, known states and events, no double pair, every state reachable. Sets table.reject. */
function lintStates(table) {
  const { problems, add } = collector();
  const name = table.field || table.id || '(state table)';
  if (!table.head || table.head.join('|') !== 'from|event|to') {
    add('L50', name, `${name}: table header must be: from | event | to`);
    return problems;
  }
  if (!table.initial || !table.states.includes(table.initial)) add('L50', name, `${name}: initial state "${table.initial || ''}" is not in the states list`);
  const pairs = new Set();
  const moves = table.rows.filter((row) => row[2] !== 'REJECT');
  for (const [from, event, to] of table.rows) {
    const known = table.states.includes(from) && (to === 'REJECT' || table.states.includes(to));
    if (!known) add('L51', name, `${name}: "${from} -> ${to}" uses a state that is not in the states list`);
    if (!table.events.includes(event)) add('L51', name, `${name}: event "${event}" is not in the events list`);
    if (pairs.has(from + '|' + event)) add('L51', name, `${name}: (${from}, ${event}) is listed twice`);
    pairs.add(from + '|' + event);
  }
  const reach = new Set([table.initial]);
  for (let grew = true; grew;) {
    grew = false;
    for (const [from, , to] of moves) {
      if (reach.has(from) && !reach.has(to)) {
        reach.add(to);
        grew = true;
      }
    }
  }
  for (const state of table.states) if (!reach.has(state)) add('L51', name, `${name}: state "${state}" cannot be reached from "${table.initial}"`);
  table.reject = table.states.length * table.events.length - moves.length;
  return problems;
}

function normalCategories(categories) {
  if (!Array.isArray(categories)) return null;
  return categories.map((item) => ({ id: item.id, tags: Array.isArray(item.tags) ? item.tags : [item.tag].filter(Boolean) }));
}

/** The abuse categories and actors of rules/abuse.json: { categories: [{ id, tags }], actors }; null lists when the file is missing. */
function loadAbuse(pluginRoot) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(pluginRoot, 'rules', 'abuse.json'), 'utf8').replace(/^\uFEFF/, ''));
    return { categories: normalCategories(data.categories), actors: Array.isArray(data.actors) ? data.actors : null };
  } catch (err) {
    return { categories: null, actors: null };
  }
}

function domainIndex(domain, add) {
  const rules = new Map();
  for (const rule of domain.rules) {
    if (rules.has(rule.id)) add('L31', rule.id, `${rule.id} is defined twice in domain.md (lines ${rules.get(rule.id).line} and ${rule.line}). Renumber the newer one.`);
    else rules.set(rule.id, rule);
    if (!rule.status) add('L30', rule.id, `${rule.id} has no status line`);
    else if (!STATUSES.includes(rule.status)) add('L30', rule.id, `${rule.id}: status "${rule.status}" must be confirmed, observed or proposed`);
    for (const tag of rule.tags) if (!TAGS.includes(tag)) add('L30', rule.id, `${rule.id}: unknown tag "${tag}"`);
  }
  return rules;
}

function lintAc(req, ac, add) {
  if (!ac.id.startsWith('AC-' + req.id.slice(2) + '.')) add('L02', ac.id, `${ac.id} does not belong to ${req.id}`);
  if (ac.withdrawn) return;
  for (const tag of ac.tags) if (!AC_TAGS.includes(tag.split(':')[0].trim())) add('L14', ac.id, `${ac.id}: unknown tag "${tag}"`);
  if (!/\bgiven\b.*\bwhen\b.*\bthen\b/is.test(ac.text)) add('L14', ac.id, `${ac.id} must have the form "Given ..., when ..., then ..."`);
  if (ac.tags.some((tag) => NEED_EXAMPLE.includes(tag)) && !/Example: \S/.test(ac.text)) {
    add('L15', ac.id, `${ac.id} is tagged [${ac.tags.join(', ')}] and has no "Example:" with real values or rule rows`);
  }
  const manual = ac.tags.find((tag) => tag.startsWith('manual'));
  if (manual && !/^manual: .+/.test(manual)) add('L16', ac.id, `${ac.id}: [manual] needs a reason: [manual: <reason>]`);
}

function lintReqs(spec, add, uniq) {
  for (const req of spec.reqs) {
    uniq(req.id);
    for (const ac of req.acs) uniq(ac.id);
    for (const ac of req.acs) lintAc(req, ac, add);
    for (const line of req.bad || []) add('L14', req.id, `${req.id}: bad criterion line "${line.slice(0, 80)}" (use "- AC-nnn.n [tags]: Given ..., when ..., then ...")`);
    if (req.withdrawn) continue;
    const live = req.acs.filter((ac) => !ac.withdrawn);
    if (!['yes', 'no'].includes(req.visible)) add('L11', req.id, `${req.id} needs the line "user-visible: yes" or "user-visible: no"`);
    if (!req.signals || !(/^ok=.+; fail=.+$/.test(req.signals) || /^none \(.+\)$/.test(req.signals))) {
      add('L12', req.id, `${req.id} needs "Signals: ok=...; fail=..." or "Signals: none (reason)"`);
    }
    if (live.length === 0) add('L13', req.id, `${req.id} has no acceptance criterion`);
    const hasFail = live.some((ac) => ac.tags.includes('fail'));
    const hasNormal = live.some((ac) => !ac.tags.includes('fail'));
    if (req.visible === 'yes' && !(hasFail && hasNormal)) add('L13', req.id, `${req.id} is user-visible: it needs one normal criterion and one tagged [fail]`);
  }
}

function lintChanges(spec, rules, add) {
  const touched = new Set();
  const noTable = new Set(spec.noTable.map((item) => item.id));
  const hasTable = (id) => spec.rules.some((table) => table.id === id) || spec.states.some((table) => table.id === id) || noTable.has(id);
  for (const change of spec.changes) {
    if (change.bad) {
      add('L32', 'Rule changes', `bad line: "${change.bad}" (use "- BR-nnn new|changed|relied on")`);
      continue;
    }
    const rule = rules.get(change.id);
    if (!rule || change.how === 'relied on') continue;
    touched.add(change.id);
    if (rule.status !== 'confirmed') add('L32', change.id, `${change.id} is ${change.how} by this feature but its status is "${rule.status}". The user must confirm it.`);
    if (!hasTable(change.id)) add('L32', change.id, `${change.id} is ${change.how} by this feature and has no table in "Rules by example"`);
  }
  for (const table of spec.rules.concat(spec.states.filter((item) => item.id))) {
    if (!spec.changes.some((change) => change.id === table.id)) add('L32', table.id, `${table.id} has a rule table but is not listed in "Rule changes"`);
  }
  return touched;
}

function lintAbuse(spec, opts, touched, rules, add, uniq) {
  const categories = opts.categories;
  const actors = opts.actors || ACTORS;
  const wantHead = spec.abuseHead && ['id', 'category', 'actor'].every((name) => spec.abuseHead.includes(name))
    && spec.abuseHead.some((name) => name === 'scenario' || name === 'case') && spec.abuseHead.some((name) => name === 'end' || name === 'ends as');
  if (spec.abuseHead && !wantHead) add('L60', 'Abuse cases', 'the abuse table header must be: id | category | actor | scenario | end');
  for (const row of wantHead ? spec.abuse : []) {
    uniq(row.id);
    if (!/^AB-\d{3}$/.test(row.id)) add('L60', row.id, `abuse row id "${row.id}" must be AB-nnn`);
    if (categories && !categories.some((item) => item.id === row.category)) add('L60', row.id, `${row.id}: unknown category "${row.category}"`);
    if (!actors.includes(row.actor)) add('L60', row.id, `${row.id}: actor must be one of ${actors.join(', ')}`);
    const end = /^(R-\d{3}|AC-\d{3}\.\d+|BR-\d{3}\.\d+|risk D-\d{3}|n\/a)$/.exec(row.end || '');
    if (!end) add('L60', row.id, `${row.id}: end must be an R, a rule row, "risk D-nnn" or "n/a"`);
    else if (end[1] === 'n/a' && !/^n\/a \(.+\)$/.test(row.scenario)) add('L60', row.id, `${row.id}: an n/a row needs the reason in the scenario cell: n/a (<reason>)`);
  }
  if (!categories) return;
  const tags = new Set([...touched].flatMap((id) => rules.get(id).tags));
  if (spec.shape.routes === 'yes') tags.add('route');
  const used = new Set(spec.abuse.map((row) => row.category).concat(spec.abuseNa.map((item) => item.category)));
  for (const tag of tags) {
    const fit = categories.filter((item) => item.tags.includes(tag)).map((item) => item.id);
    if (fit.length > 0 && !fit.some((id) => used.has(id))) {
      add('L61', tag, `the feature touches "${tag}" and has no abuse row for it (categories: ${fit.join(', ')}). Add a row or "n/a (reason)".`);
    }
  }
}

function lintPersonal(spec, add) {
  if (!spec.sections.includes('Personal data and secrets')) return;
  for (const item of spec.personal) if (item.bad) add('L17', 'Personal data and secrets', `bad line: "${item.bad}" (use "- <field>: pii|secret (<note>)" or "none")`);
  if (spec.personal.length === 0 && !spec.personalNone) add('L17', 'Personal data and secrets', 'the section "Personal data and secrets" is empty: list the fields or write "none"');
}

function logPlace(docs) {
  return docs && docs.decisionsIn === 'spec' ? 'the part "Decisions" of spec.md' : 'decisions.md';
}

function lintLog(decisions, computed, add, docs, hints) {
  const place = logPlace(docs);
  if (docs.decisionsIn === 'decisions' && !decisions.hasMarker) add('L20', 'decisions', `decisions.md has no line ${specdoc.MARKERS.decisions}`);
  for (const item of decisions.items) {
    if (item.bad) {
      add('L20', 'decisions', `bad line: "${item.bad}"`);
      continue;
    }
    if (!ORIGIN.test(item.origin)) add('L20', item.id, `${item.id}: origin "${item.origin}" must be round-<n>, gate-<name>, chat, change, checker or attacker`);
    if (!/^D-/.test(item.id)) continue;
    if (!D_KINDS.includes(item.kind)) add('L20', item.id, `${item.id}: kind "${item.kind}" must be one of ${D_KINDS.join(', ')}`);
    if (!D_STATES.includes(item.state)) add('L20', item.id, `${item.id}: state "${item.state}" must be one of ${D_STATES.join(', ')}`);
    if (item.state === 'withdrawn') continue;
    if (item.state === 'open') {
      add('L22', item.id, `${item.id} is still open`);
      continue;
    }
    if (!item.q) add('L20', item.id, `${item.id} has no "Q: ... A: ..." line`);
    if (!PICKED.includes(item.f.picked)) add('L20', item.id, `${item.id}: "picked:" must be one of ${PICKED.join(', ')}`);
    if (item.f.picked === 'recommended' && !item.f.basis) add('L23', item.id, `${item.id}: "picked: recommended" needs "basis:" (an ID, path:line, the ticket, or "none")`);
    if (item.kind !== 'rule') continue;
    const want = computed[item.id] || 'unverified';
    const hint = (hints || {})[item.id];
    if (item.f.check !== want) add('L22', item.id, `${item.id}: ${place} says "${item.f.check || ''}", ${hint ? `not proven yet. ${hint}` : `computed from the cite records: "${want}". Change the text to "${want}".`}`);
    if (want === 'conflict') add('L22', item.id, `${item.id} has an open conflict between sources. Ask the user.`);
  }
}

function coverageList(coverageLines, tier) {
  if (Array.isArray(coverageLines)) return coverageLines;
  const table = coverageLines && typeof coverageLines === 'object' ? coverageLines : COVERAGE;
  return table[tier] || table.M || COVERAGE.M;
}

function lintCoverage(decisions, list, add) {
  for (const name of list) if (!decisions.coverage.some((item) => item.line === name)) add('L24', name, `coverage line "${name}" is missing in the decisions`);
  for (const item of decisions.coverage) if (!COVERAGE_END.test(item.end)) add('L24', item.line, `coverage line "${item.line}" is blank or malformed`);
}

function lintOpen(spec, decisions, gate, add) {
  const items = new Map(decisions.items.filter((item) => item.id).map((item) => [item.id, item]));
  for (const open of spec.open) {
    if (!open.owner || !open.due) add('L25', open.id, `${open.id} needs "owner: <who>." and "due: <gate>."`);
    const item = items.get(open.id);
    const isOpen = item && (item.f.state || item.state) === 'open';
    if (isOpen && GATES.includes(open.due) && GATES.indexOf(open.due) <= GATES.indexOf(gate)) {
      add('L25', open.id, `${open.id} is due at the gate "${open.due}" and is still open. Answer it, or move its due gate in spec.md.`);
    }
  }
}

function roleRan(events, role) {
  return events.some((event) => event.type === 'agent.stopped' && event.data && (event.data.role === role || event.data.role === 'forge:' + role));
}

function attackerDue(tier, spec, touched, rules) {
  if (tier !== 'S') return true;
  const tagged = [...touched].some((id) => rules.get(id).tags.length > 0);
  return tagged || spec.shape.contract === 'add' || spec.shape.routes === 'yes';
}

function lintRuns(opts, spec, touched, rules, add) {
  if (!Array.isArray(opts.events)) return false;
  const due = attackerDue(opts.tier, spec, touched, rules);
  if (opts.tier !== 'S' && !opts.events.some((event) => event.type === 'playback.confirmed')) {
    add('L03', 'playback', 'the user has not confirmed the playback (no playback.confirmed event). Show the playback, then run forgectl intake confirm.');
  }
  if (!roleRan(opts.events, 'spec-checker')) add('L04', 'spec-checker', 'no finished forge:spec-checker run since intake. Start the spec-checker.');
  if (due && !roleRan(opts.events, 'attacker')) add('L04', 'attacker', 'attacker: due. No finished forge:attacker run since intake. Start the attacker.');
  return due;
}

function statsOf(spec, decisions, prose, computed) {
  const rows = spec.rules.flatMap((table) => table.rows);
  const decided = decisions.items.filter((item) => item.id && /^D-/.test(item.id) && item.state === 'decided');
  const picked = (value) => decided.filter((item) => item.f.picked === value).map((item) => item.id);
  return {
    reqs: spec.reqs.filter((req) => !req.withdrawn).length,
    acs: spec.reqs.reduce((n, req) => n + req.acs.filter((ac) => !ac.withdrawn).length, 0),
    tables: spec.rules.length,
    rows: rows.length,
    edge: rows.filter((row) => row[row.length - 1] !== 'normal').length,
    reject: spec.states.reduce((n, table) => n + (table.reject || 0), 0),
    states: spec.states.length,
    abuse: spec.abuse.length,
    prose,
    noEvidence: decided.filter((item) => ['rule', 'scope'].includes(item.kind) && item.f.basis === 'none').map((item) => item.id),
    unverified: decided.filter((item) => item.kind === 'rule' && (computed[item.id] || 'unverified') === 'unverified').map((item) => item.id),
    fromSources: picked('source'),
    defaults: picked('default'),
    delegated: picked('delegated'),
  };
}

function applyLintSet(problems, lintSet) {
  if (!Array.isArray(lintSet)) return problems;
  for (const problem of problems) if (!lintSet.includes(problem.code)) problem.level = 'warn';
  return problems;
}

function lintTables(spec, add) {
  const push = (list) => list.forEach((problem) => add(problem.code, problem.id, problem.msg));
  for (const table of spec.rules) push(lintRule(table));
  for (const table of spec.states) push(lintStates(table));
}

/** All L rules on the parsed documents: { problems: [{ code, id, msg, level }], stats }. */
function lintSpec(options) {
  const opts = Object.assign({ tier: 'M', gate: 'spec', computed: {}, categories: null, actors: null, events: null, lintSet: null, previousSpec: null }, options);
  const { spec, decisions, domain } = opts.docs;
  const { problems, add } = collector();
  const ids = new Set();
  const uniq = (id) => {
    if (ids.has(id)) add('L02', id, `${id} is used twice`);
    ids.add(id);
  };
  opts.categories = normalCategories(opts.categories);
  if (!spec.hasMarker) add('L01', 'spec.md', `spec.md has no line ${specdoc.MARKERS.spec}`);
  for (const name of SECTIONS[opts.tier === 'S' ? 'S' : 'M']) {
    if (!spec.sections.includes(name)) add('L01', 'spec.md', `spec.md has no section "## ${name}" (write "none" inside when it is empty)`);
  }
  if (!spec.reqs.some((req) => !req.withdrawn)) add('L01', 'spec.md', 'spec.md has no requirement (### R-nnn <title>). Zero requirements is never green.');
  if (typeof opts.previousSpec === 'string') {
    for (const id of specdoc.diffIds(opts.previousSpec, opts.docs.texts.spec).removed) {
      add('L02', id, `${id} was used before and is gone. Never renumber: keep a removed item as "(withdrawn)".`);
    }
  }
  const rules = domainIndex(domain, add);
  lintReqs(spec, add, uniq);
  lintPersonal(spec, add);
  const touched = lintChanges(spec, rules, add);
  lintTables(spec, add);
  lintAbuse(spec, opts, touched, rules, add, uniq);
  lintLog(decisions, opts.computed, add, opts.docs, opts.hints);
  lintCoverage(decisions, coverageList(opts.coverageLines, opts.tier), add);
  lintOpen(spec, decisions, opts.gate, add);
  const due = lintRuns(opts, spec, touched, rules, add);
  const stats = statsOf(spec, decisions, specdoc.proseLines(opts.docs.texts.spec), opts.computed);
  stats.attackerDue = Array.isArray(opts.events) ? due : attackerDue(opts.tier, spec, touched, rules);
  return { problems: applyLintSet(problems, opts.lintSet), stats };
}

/** The table rules only (L40-L44, L50, L51); every message ends with a question to ask the user. */
function lintDraft(docs) {
  const { problems, add } = collector();
  lintTables(docs.spec, add);
  for (const problem of problems) {
    if (!problem.msg.endsWith('?')) problem.msg = `${problem.msg.replace(/[.]$/, '')}. Ask: ${QUESTIONS[problem.code]}`;
  }
  return problems;
}

/** L20-L25 on the decisions log and the coverage lines: { problems }. */
function lintDecisions(options) {
  const opts = Object.assign({ tier: 'M', gate: 'spec', computed: {} }, options);
  const { problems, add } = collector();
  lintLog(opts.docs.decisions, opts.computed, add, opts.docs, opts.hints);
  lintCoverage(opts.docs.decisions, coverageList(opts.coverageLines, opts.tier), add);
  lintOpen(opts.docs.spec, opts.docs.decisions, opts.gate, add);
  return { problems };
}

/** L30 and L31 on domain.md: { problems }. */
function lintDomain(docs) {
  const { problems, add } = collector();
  if (!docs.domain.hasMarker) add('L30', 'domain.md', `domain.md has no line ${specdoc.MARKERS.domain}`);
  domainIndex(docs.domain, add);
  return { problems };
}

/** The next free ID of a prefix over all given texts, for example 'BR-018'. IDs inside HTML comments do not count. */
function nextId(prefix, texts) {
  const width = prefix === 'DS' || prefix === 'F' ? 2 : 3;
  const pattern = new RegExp(`(?<![A-Za-z0-9-])${prefix}-(\\d{${width}})(?![0-9])`, 'g');
  let max = 0;
  for (const text of texts) {
    const visible = String(text || '').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
    for (const m of visible.matchAll(pattern)) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${String(max + 1).padStart(width, '0')}`;
}

module.exports = {
  lintSpec, lintDraft, lintDecisions, lintDomain, lintRule, lintStates, nextId, loadAbuse,
  CODES, DRAFT_CODES, SECTIONS, COVERAGE, ACTORS, TAGS, AC_TAGS,
};
