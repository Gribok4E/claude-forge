'use strict';
const fs = require('node:fs');
const path = require('node:path');
const cites = require('../lib/cites');
const decisions = require('../lib/decisions');
const gateparts = require('../lib/gateparts');
const speclint = require('../lib/speclint');
const specdoc = require('../lib/specdoc');
const store = require('../lib/store');
const tier = require('../lib/tier');
const tracelib = require('../lib/tracelib');

const TRACE_CODES = ['T01', 'T02', 'T10', 'T15', 'T21', 'T25', 'T30', 'T60'];
const BUDGET_CODES = ['B01', 'B02'];
const CITE_CODES = ['C01', 'C02', 'C03', 'C04', 'C05'];
const PLAN_PART_CODES = ['P2', 'P3', 'P4', 'tier', 'baseline'];
const CHECKER = 'checker';
const ROW_ID = /\b[A-Z]{1,3}-\d{3}(?:\.\d+)?\b/g;
const SIGNALS = 'signals';
const RULES = 'rules';
const BR = /^BR-\d{3}$/;
const MAX_EXTRA = 20;
const MAX_LINE = 200;
const MAX_ITEMS = 6;
const MAX_SAME_RULES = 4;
const MAX_FULL_RULES = 3;
const MAX_CHANGED_RULES = 5;
const MAX_REASONS = 5;
const MAX_RULE_IDS = 60;
const MAX_VALUES = 3;
const GIVEN_CHARS = 50;
const RESULT_CHARS = 100;
const NOT_RUN = 'nothing was run. A green spec says the documents are consistent, not that the rules are right.';

const memo = new WeakMap();

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function cut(text, max) {
  const line = oneLine(text);
  return line.length > max ? line.slice(0, max - 3) + '...' : line;
}

function count(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** A module of this plugin copy that another build group owns, or null when it is not built or cannot be loaded. */
function optional(ctx, ...parts) {
  const file = path.join(ctx.pluginRoot, 'scripts', ...parts) + '.js';
  try {
    return fs.existsSync(file) ? require(file) : null;
  } catch (err) {
    return null;
  }
}

function problem(code, id, msg) {
  return { code, id, msg, level: 'error' };
}

// #region Documents

function specRel(ctx) {
  return ctx.feature.docsRel + '/spec.md';
}

function domainRel(ctx) {
  const rel = ctx.feature.control.domainPath;
  return typeof rel === 'string' && rel !== '' ? rel : 'docs/domain.md';
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (err) {
    return null;
  }
}

/** The BR- ids of the "Rule changes" section of spec.md, sorted, each once. */
function ruleIds(ctx) {
  const text = readOrNull(path.join(ctx.feature.docsAbs, 'spec.md'));
  if (text === null) return [];
  const ids = specdoc.parseSpec(text).changes.map((change) => change.id).filter((id) => typeof id === 'string' && BR.test(id));
  return [...new Set(ids)].sort();
}

function uiDocument(ctx) {
  if (ctx.feature.control.tier !== 'S') return null;
  const uiHash = optional(ctx, 'lib', 'ui-hash');
  if (!uiHash || typeof uiHash.uiSources !== 'function') return null;
  try {
    const doc = uiHash.uiSources(ctx);
    return doc !== null && typeof doc === 'object' && typeof doc.path === 'string' ? doc : null;
  } catch (err) {
    return null;
  }
}

/**
 * The documents of the gate spec: spec.md, and the blocks of the touched rules of the domain file.
 * @remarks decisions.md is not a gate document: later phases append to it.
 */
function documents(ctx) {
  const list = [{ path: specRel(ctx) }];
  const ids = ruleIds(ctx);
  const domain = domainRel(ctx);
  if (ids.length > 0) list.push({ path: domain, key: `${domain}#rules:${ids.join(',')}`, files: [domain] });
  const ui = uiDocument(ctx);
  if (ui) list.push(ui);
  return list;
}

// #endregion

// #region Checks

function stamp(file) {
  try {
    const stat = fs.statSync(file);
    return `${stat.size}:${stat.mtimeMs}`;
  } catch (err) {
    return 'none';
  }
}

/** Tier S with UI mode S: the ui folder is approved with spec.md, so it must exist before the proposal. */
function uiFolderProblems(ctx) {
  const ui = ctx.feature.control.extra && ctx.feature.control.extra.ui;
  if (ctx.feature.control.tier !== 'S' || !ui || ui.mode !== 'S' || fs.existsSync(path.join(ctx.feature.docsAbs, 'ui'))) return [];
  return [problem('ui', 'ui', `UI mode S: the folder ${ctx.feature.docsRel}/ui/ is missing. It is approved with the spec. Run: forgectl ui init --mode S , then propose again.`)];
}

function fingerprint(ctx) {
  const dir = ctx.feature.docsAbs;
  const files = ['spec.md', 'decisions.md'].map((name) => path.join(dir, name)).concat(path.join(ctx.repo.top, ...domainRel(ctx).split('/')));
  let seq = 0;
  try {
    seq = store.control(ctx).ledger.seq;
  } catch (err) {
    seq = -1;
  }
  return files.map(stamp).concat(fs.existsSync(path.join(dir, 'ui')), seq).join('|');
}

function approvedSet(ctx) {
  const record = ctx.feature.control.gates && ctx.feature.control.gates.spec;
  const set = record && record.approved ? record.approved.lintSet : null;
  return Array.isArray(set) && set.length > 0 ? set.map(String) : null;
}

function planPartProblems(ctx) {
  if (ctx.feature.control.tier !== 'S') return [];
  const plandoc = optional(ctx, 'lib', 'plandoc');
  const out = [];
  if (plandoc && typeof plandoc.lintPlan === 'function') {
    out.push(...plandoc.lintPlan(ctx, { tier: 'S' }).map((item) => ({ code: String(item.id), id: 'plan part', msg: item.msg, level: item.level === 'warn' ? 'warn' : 'error' })));
  }
  const result = require('../lib/tiercheck').recheck(ctx);
  if (!result.ok) out.push(problem('tier', 'plan part', result.message));
  const base = require('./plan').baselineLint(ctx).run();
  if (!base.ok) out.push(...base.lines.map((line) => problem('baseline', 'plan part', line)));
  return out;
}

/** The rows of the last spec-checker run of the gate spec since the last spec approval: { event, rows }, or null. */
function lastCheckerRows(ctx) {
  const list = store.events(ctx, { type: ['checker.rows', 'gate.approved'] });
  const last = list.map((event) => event.type === 'gate.approved' && event.data && event.data.gate === 'spec').lastIndexOf(true);
  const runs = list.slice(last + 1).filter((event) => event.type === 'checker.rows' && event.data && Array.isArray(event.data.rows)
    && /^(forge:)?spec-checker$/.test(String(event.data.role)) && (event.data.gate === 'spec' || event.data.gate === null || event.data.gate === undefined));
  return runs.length === 0 ? null : { event: runs[runs.length - 1], rows: runs[runs.length - 1].data.rows };
}

/** True when text names the needle as a whole word: "R-001" is not found in "BR-001" or in "R-0012". */
function names(text, needle) {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}(?![0-9])`).test(text);
}

function itemText(item) {
  return [item.q, item.text, item.resolved, item.checked].concat(Object.values(item.f || {})).filter((part) => typeof part === 'string').join(' ');
}

/**
 * The lint "checker": a blocker row of the last spec-checker run needs a D-, a question or a note.
 * @remarks A row counts as handled when one of its IDs is named by an item of the decisions dated on or after the run, or by a note after the run. A row with no ID matches on its IDs cell, else on its kind.
 */
function checkerProblems(ctx, docs) {
  const found = lastCheckerRows(ctx);
  if (found === null) return [];
  const day = String(found.event.t || '').slice(0, 10);
  const items = docs.decisions.items.filter((item) => item.id && (!item.date || item.date >= day)).map((item) => itemText(item).toLowerCase());
  const notes = store.events(ctx, { type: 'note.added', since: found.event.seq }).map((event) => String((event.data || {}).text || '').toLowerCase());
  const out = [];
  for (const row of found.rows.filter((item) => item && String(item.severity).toLowerCase() === 'blocker')) {
    const cell = String(row.ids || '').trim();
    const ids = cell.match(ROW_ID) || [];
    const needles = (ids.length > 0 ? ids : [cell !== '' && !/^(none|n\/a|-)$/i.test(cell) ? cell : String(row.kind || '')]).map((id) => id.toLowerCase()).filter(Boolean);
    const handled = needles.some((needle) => items.concat(notes).some((text) => names(text, needle)));
    if (handled) continue;
    const name = ids.length > 0 ? ids.join(', ') : cell || row.kind || 'no ID';
    out.push(problem(CHECKER, ids[0] || 'checker', `spec-checker blocker ${name} (${row.kind || 'no kind'}) has no D-, question or note: ${cut(row.scenario || '', 120)}. Ask the user, record a D-, or run forgectl note naming ${ids[0] || 'the row'}.`));
  }
  return out;
}

function committedProblems(ctx) {
  if (ctx.feature.control.tier === 'S') return [];
  const files = [...new Set(documents(ctx).flatMap((doc) => (Array.isArray(doc.files) && doc.files.length > 0 ? doc.files : [doc.path])))];
  const found = gateparts.uncommitted(ctx.repo.top, files);
  if (found.error) return [problem('committed', 'git', `git status failed: ${cut(found.error, 120)}`)];
  const open = found.names;
  if (open.length === 0) return [];
  return [problem('committed', open[0], `not committed: ${open.join(', ')}. Commit the documents of this gate first (one docs commit per proposal), then propose again.`)];
}

function conflictProblems(cite, found) {
  const out = [];
  for (const id of Object.keys(cite.computed)) {
    if (cite.computed[id] !== 'conflict' || found.some((item) => item.id === id && item.level === 'error')) continue;
    out.push(problem('L22', id, `${id} has an open conflict: ${cite.reasons[id]}. Ask the user; then add "resolved:" to ${id}.`));
  }
  return out;
}

function signalsLib(ctx) {
  const lib = optional(ctx, 'lib', 'signals');
  return lib && typeof lib.lint === 'function' ? lib : null;
}

/**
 * The signals lint of area 09a on spec.md, as problems of the lint "signals".
 * @remarks A requirement that L12 already reports is left out, so one bad "Signals:" line gives one message.
 */
function signalProblems(ctx, found) {
  const lib = signalsLib(ctx);
  if (!lib) return [];
  let result;
  try {
    result = lib.lint(ctx, 'spec');
  } catch (err) {
    return [problem(SIGNALS, 'signals', `the signals lint could not run: ${cut((err && err.message) || err, 120)}`)];
  }
  const taken = new Set(found.filter((item) => item.code === 'L12').map((item) => item.id));
  const list = result && Array.isArray(result.problems) ? result.problems : [];
  return list.filter((item) => item && !taken.has(item.id))
    .map((item) => ({ code: SIGNALS, id: item.id || 'signals', msg: oneLine(item.msg || item.text || ''), level: item.level === 'warn' ? 'warn' : 'error' }));
}

function rulesLib(ctx) {
  const lib = optional(ctx, 'lib', 'rules');
  return lib && typeof lib.lint === 'function' ? lib : null;
}

/**
 * The rules lint of area 09b on spec.md, as problems of the lint "rules". It is the same check that the gate design runs.
 * @remarks An ID that an L rule already reports as an error is left out, so one bad row gives one message.
 */
function ruleProblems(ctx, found) {
  const lib = rulesLib(ctx);
  if (!lib) return [];
  let result;
  try {
    result = lib.lint(ctx, 'spec');
  } catch (err) {
    return [problem(RULES, 'rules', `the rules lint could not run: ${cut((err && err.message) || err, 120)}`)];
  }
  const taken = new Set(found.filter((item) => /^L\d/.test(item.code) && item.level !== 'warn').map((item) => item.id));
  const errors = result && Array.isArray(result.errors) ? result.errors : [];
  const out = errors.filter((item) => item && !taken.has(item.id))
    .map((item) => problem(RULES, String(item.id || 'rules'), oneLine(`${item.id || 'rules'}${item.line > 0 ? ` line ${item.line}` : ''}: ${item.msg || ''}`)));
  const loose = result && Array.isArray(result.problems) && errors.length === 0 ? result.problems : [];
  return out.concat(loose.map((text) => problem(RULES, 'rules', oneLine(text))));
}

function collect(ctx) {
  const lint = require('../commands/lint');
  const trace = require('../commands/trace');
  const budget = require('../commands/budget');
  const docs = specdoc.loadDocs(ctx);
  const template = ctx.feature.control.tier === 'S' ? 'spec-s.md' : 'spec.md';
  if (docs.missing.includes('spec')) return { fatal: `${docs.rel.spec} does not exist. Create it from templates/${template} (forgectl guide spec).` };
  const cite = cites.syncCites(ctx, docs);
  const spec = lint.checkSpec(ctx, { docs, cite });
  const problems = spec.problems.concat(cite.problems);
  problems.push(...conflictProblems(cite, problems));
  problems.push(...trace.check(ctx, { docs }).problems);
  problems.push(...budget.measure(ctx).problems);
  problems.push(...signalProblems(ctx, problems));
  problems.push(...ruleProblems(ctx, problems));
  problems.push(...planPartProblems(ctx));
  problems.push(...uiFolderProblems(ctx));
  problems.push(...checkerProblems(ctx, docs));
  problems.push(...committedProblems(ctx));
  return { fatal: null, docs, cite, stats: spec.stats, problems };
}

/** Run every check of the gate once per state of the documents: { fatal, docs, cite, stats, problems }. Never throws. */
function compute(ctx) {
  const key = fingerprint(ctx);
  const held = memo.get(ctx);
  if (held && held.key === key) return held.value;
  let value;
  try {
    value = collect(ctx);
  } catch (err) {
    value = { fatal: oneLine((err && err.message) || err) || 'the checks could not run' };
  }
  if (value.fatal) Object.assign(value, { docs: null, cite: null, stats: null, problems: [] });
  memo.set(ctx, { key: fingerprint(ctx), value });
  return value;
}

/** The lint names of the gate. Each rule code is one lint, so the approval stores the set of rule codes. */
function lintNames(ctx) {
  const rows = tracelib.loadRules(ctx.pluginRoot).map((rule) => String(rule.code));
  const names = ['docs'].concat(speclint.CODES, TRACE_CODES, rows, BUDGET_CODES, CITE_CODES);
  if (signalsLib(ctx)) names.push(SIGNALS);
  if (rulesLib(ctx)) names.push(RULES);
  names.push(CHECKER);
  if (ctx.feature.control.tier === 'S') names.push(...PLAN_PART_CODES);
  else names.push('committed');
  return [...new Set(names)];
}

function runOne(ctx, name, names) {
  const found = compute(ctx);
  if (found.fatal) return name === 'docs' ? { ok: false, lines: [found.fatal] } : { ok: true, lines: [] };
  const mine = found.problems.filter((item) => (name === 'docs' ? !names.includes(item.code) : item.code === name));
  const lines = mine.map((item) => (name === 'docs' ? `${item.code} ${item.msg}` : item.msg));
  if (mine.length === 0) return { ok: true, lines };
  const set = approvedSet(ctx);
  if (set !== null && !set.includes(name)) return { ok: false, warn: true, lines };
  return { ok: !mine.some((item) => item.level !== 'warn'), lines };
}

/**
 * The lints of the gate: lintSpec, the joins, the budget, the cite check, "signals" and "rules" (when areas 09a and 09b are built), "checker", the plan part of tier S (baseline included) and "committed" (tier M and L).
 * @remarks A lint whose name is not in the lint set of the last approval gives a warning, not a failure. The lint "change" runs first and is never a warning.
 */
function lints(ctx) {
  const names = lintNames(ctx);
  return [gateparts.changeLint(ctx)].concat(names.map((name) => ({ name, run: () => runOne(ctx, name, names) })));
}

function redMessages(ctx) {
  const names = lintNames(ctx);
  const change = gateparts.changeLint(ctx).run();
  const out = change.ok ? [] : change.lines.slice();
  for (const name of names) {
    const result = runOne(ctx, name, names);
    if (!result.ok && result.warn !== true) out.push(...result.lines.map((line) => (name === 'docs' ? line : `${name} ${line}`)));
  }
  return out;
}

// #endregion

// #region Data targets

/** The data targets of the repo: { known, error, local, open, accepted, excluded, undecided, notRead }. Never throws. */
function targetState(ctx) {
  const empty = { known: false, error: null, local: 0, open: [], accepted: [], excluded: [], undecided: [], notRead: [], decision: null };
  const targets = optional(ctx, 'lib', 'targets');
  if (!targets || typeof targets.assess !== 'function') return empty;
  try {
    const { map, result } = targets.assess(ctx, 'unit');
    const event = store.lastEvent(ctx, 'targets.confirmed');
    const seen = new Set((event && Array.isArray(event.data.open) ? event.data.open : []).map((name) => String(name).toLowerCase()));
    const accepted = result.accepted.slice();
    const rest = result.open.filter((name) => !accepted.includes(name));
    return {
      known: true,
      error: null,
      local: typeof targets.counts === 'function' ? targets.counts(map).local : 0,
      open: result.open.slice(),
      accepted,
      excluded: rest.filter((name) => seen.has(name.toLowerCase())),
      undecided: rest.filter((name) => !seen.has(name.toLowerCase())),
      notRead: map.notRead.map((item) => item.file),
      decision: event && typeof event.data.decision === 'string' ? event.data.decision : null,
    };
  } catch (err) {
    return Object.assign(empty, { error: oneLine((err && err.message) || err) });
  }
}

function targetLine(state) {
  if (state.error) return `Data targets: not checked (${cut(state.error, 120)})`;
  if (!state.known) return null;
  const parts = [`${state.local} local`, `accepted: ${state.accepted.join(', ') || 'none'}`];
  if (state.excluded.length > 0) parts.push(`excluded: ${state.excluded.join(', ')} (integration tests not verified here)`);
  if (state.undecided.length > 0) parts.push(`NOT DECIDED: ${state.undecided.join(', ')}`);
  return 'Data targets: ' + parts.join('; ');
}

// #endregion

// #region Summary

function labels(docs) {
  const map = new Map();
  for (const req of docs.spec.reqs) map.set(req.id, req.title);
  for (const item of docs.decisions.items) {
    if (!item.id) continue;
    const asked = /^Q:\s*(.*?)\s*(?:A:|$)/.exec(item.q || '');
    const text = asked ? asked[1] : String(item.text || '').split(/(?<=[.?])\s/)[0];
    if (text) map.set(item.id, text.replace(/[.?]$/, ''));
  }
  return (id) => (map.has(id) ? `${id} ${cut(map.get(id), 48)}` : id);
}

function listed(items, more) {
  const shown = items.slice(0, MAX_ITEMS);
  return shown.join(', ') + (items.length > shown.length ? `, and ${items.length - shown.length} more${more || ''}` : '');
}

function previousSpec(ctx) {
  const approved = optional(ctx, 'lib', 'approved');
  if (!approved) return null;
  const rel = specRel(ctx);
  try {
    const shown = approved.presented(ctx, 'spec').find((item) => item.rel === rel);
    return shown ? shown.text : approved.text(ctx, 'spec', rel);
  } catch (err) {
    return null;
  }
}

function changedLine(ctx, docs, label) {
  const before = previousSpec(ctx);
  if (typeof before !== 'string') return null;
  const diff = specdoc.diffIds(before, docs.texts.spec);
  const items = diff.changed.map((id) => `${label(id)} (text)`)
    .concat(diff.added.map((id) => `${label(id)} (new)`), diff.removed.map((id) => `${id} (removed)`));
  return items.length === 0 ? null : 'Changed since you last saw it: ' + listed(items, ' (see the full diff)');
}

function manualText(docs) {
  const manual = docs.spec.reqs.filter((req) => !req.withdrawn).flatMap((req) => req.acs)
    .filter((ac) => !ac.withdrawn && ac.tags.some((tag) => tag.startsWith('manual')));
  if (manual.length === 0) return '';
  const shown = manual.slice(0, 3).map((ac) => {
    const tag = ac.tags.find((item) => item.startsWith('manual'));
    const why = tag.replace(/^manual:?\s*/, '');
    return why ? `${ac.id} ${why}` : ac.id;
  });
  return ` (${manual.length} manual: ${shown.join('; ')}${manual.length > shown.length ? '; ...' : ''})`;
}

/** Text of each BR- rule of the "Rule changes" section: its kind, its blocks in the domain file (when given) and its tables in spec.md. */
function ruleTexts(specText, domainText) {
  const plain = (text) => String(text || '').replace(/\r\n?/g, '\n');
  const spec = specdoc.parseSpec(plain(specText));
  const domain = typeof domainText === 'string' ? specdoc.parseDomain(plain(domainText)) : null;
  const out = new Map();
  for (const change of spec.changes.filter((item) => item.id)) {
    const blocks = domain ? domain.rules.filter((rule) => rule.id === change.id).map((rule) => `${rule.under || ''}\n${rule.block.join('\n')}`) : [];
    const tables = spec.rules.filter((table) => table.id === change.id).map((table) => JSON.stringify([table.head, table.rows, table.properties, table.conds]));
    out.set(change.id, [change.how].concat(blocks, tables).join('\n'));
  }
  return out;
}

/** The approved spec.md and domain file of the last spec approval: { spec, domain }, or null when there is no approval. */
function approvedRuleTexts(ctx) {
  const record = ctx.feature.control.gates && ctx.feature.control.gates.spec;
  const approved = record && record.approved ? optional(ctx, 'lib', 'approved') : null;
  if (!approved) return null;
  try {
    const spec = approved.text(ctx, 'spec', specRel(ctx));
    return spec === null ? null : { spec, domain: approved.text(ctx, 'spec', domainRel(ctx)) };
  } catch (err) {
    return null;
  }
}

/**
 * Each rule of the "Rule changes" section against the last spec approval: new, changed or unchanged, and removed rules.
 * <remarks>"new", "changed" and "relied on" in spec.md say what the feature does to the product; this list says what changed since the approval.</remarks>
 */
function rulesSinceApproval(ctx, docs) {
  const before = approvedRuleTexts(ctx);
  if (before === null) return null;
  const domainNow = before.domain === null ? null : docs.texts.domain;
  const now = ruleTexts(docs.texts.spec, domainNow);
  const old = ruleTexts(before.spec, before.domain);
  const how = (id) => (now.get(id) || '').split(/\r?\n/)[0];
  const items = [...now.keys()].map((id) => {
    if (!old.has(id)) return `${id} new (spec: ${how(id)})`;
    return `${id} ${old.get(id) === now.get(id) ? 'unchanged' : 'changed'} (spec: ${how(id)})`;
  });
  items.push(...[...old.keys()].filter((id) => !now.has(id)).map((id) => `${id} removed`));
  return items;
}

/**
 * The rules against the last approval as one text: changed, new and removed rules first, then the count of the unchanged ones.
 * @remarks A summary line is cut at MAX_LINE. A rule that changed must never stand behind the rules that did not.
 */
function sinceText(since) {
  const same = since.filter((item) => / unchanged \(/.test(item));
  const other = since.filter((item) => !same.includes(item));
  if (other.length === 0) return same.length <= MAX_SAME_RULES ? same.join(', ') : `no rule changed (${same.length} unchanged)`;
  const short = other.length <= MAX_FULL_RULES ? other : other.map((item) => item.replace(/ \(spec: [^)]*\)$/, ''));
  const shown = short.slice(0, MAX_CHANGED_RULES).join(', ');
  const rest = other.length - MAX_CHANGED_RULES;
  return `${shown}${rest > 0 ? `, and ${rest} more changed (see the full diff)` : ''}${same.length > 0 ? `, ${same.length} unchanged` : ''}`;
}

function rulesLine(ctx, docs, stats) {
  const since = rulesSinceApproval(ctx, docs);
  const changes = docs.spec.changes.filter((change) => change.id).map((change) => `${change.id} ${change.how}`);
  const parts = [];
  if (since !== null && since.length > 0) parts.push(`Rules since the last approval: ${sinceText(since)}.`);
  else if (changes.length > 0) parts.push(`Rules: ${listed(changes)}.`);
  parts.push(`Edge rows ${stats.edge}, abuse rows ${stats.abuse}${stats.reject > 0 ? `, ${count(stats.reject, 'unlisted state pair')} rejected` : ''}.`);
  return parts.join(' ');
}

/** One line of a cell: runs of white space shrink to one space, but not inside a `code span`, where every space is part of the value. */
function exactLine(text) {
  return String(text).split(/(`[^`\n]*`)/).map((part, i) => (i % 2 === 1 ? part.replace(/[\t\r\n]/g, ' ') : part.replace(/\s+/g, ' '))).join('').trim();
}

function exactCut(text, max) {
  const line = exactLine(text);
  return line.length > max ? line.slice(0, max - 3) + '...' : line;
}

/** The edge and abuse rows the user must check, one line per row. The given values may be cut; the result is shown whole up to RESULT_CHARS. */
function valuesLines(docs) {
  const rows = [];
  for (const table of docs.spec.rules) {
    for (const row of table.rows) {
      if (row[row.length - 1] === 'normal' || row.length < 4) continue;
      const given = row.slice(1, -2).map((cell, i) => `${table.head[i + 1] || 'value'} ${cell}`).join(', ');
      rows.push(`${row[0]} ${exactCut(given, GIVEN_CHARS)} -> ${exactCut(row[row.length - 2], RESULT_CHARS)}`);
    }
  }
  const shown = rows.slice(0, MAX_VALUES).map((row, i) => (i === 0 ? 'Please check these values: ' : 'Please check also: ') + row);
  if (rows.length > shown.length) shown.push(`... and ${rows.length - shown.length} more edge rows in the tables`);
  return shown;
}

function decisionLines(docs, stats, label) {
  const decided = docs.decisions.items.filter((item) => item.id && item.state === 'decided');
  const noSource = [...new Set(stats.noEvidence.concat(stats.unverified))];
  const resolved = decided.filter((item) => item.resolved).map((item) => item.id);
  const risks = decided.filter((item) => item.kind === 'risk').map((item) => item.id);
  const assumed = docs.decisions.items.filter((item) => item.id && /^A-/.test(item.id) && item.f.state === 'open').map((item) => item.id);
  const due = new Map(docs.spec.open.map((item) => [item.id, item]));
  const open = docs.decisions.items.filter((item) => item.id && /^N-/.test(item.id) && item.f.state !== 'answered').map((item) => {
    const row = due.get(item.id);
    return label(item.id) + (row && (row.owner || row.due) ? ` (owner: ${row.owner || 'none'}, due: ${row.due || 'none'})` : '');
  });
  const out = [];
  const add = (head, ids, plain) => {
    if (ids.length > 0) out.push(`${head}: ${listed(plain ? ids : ids.map(label))}`);
  };
  add('Accepted without evidence', noSource);
  add('Conflicts you decided', resolved);
  add('Taken from sources, not asked', stats.fromSources);
  add('Your "use the recommendations" answers', stats.delegated);
  add('Accepted risks', risks);
  add('Open assumptions', assumed);
  add('Not yet specified', open, true);
  return out;
}

function checkerLine(ctx) {
  const events = store.events(ctx, { type: 'agent.stopped' });
  const runs = (role) => events.filter((event) => event.data && (event.data.role === role || event.data.role === 'forge:' + role)).length;
  const parts = ['spec-checker', 'attacker'].filter((role) => runs(role) > 0).map((role) => `${role} (${count(runs(role), 'run')})`);
  return parts.length > 0 ? 'Checked by: ' + parts.join(', ') : 'Checked by: no checker run is recorded';
}

const ANSWERED = ['recommended', 'other', 'free'];
const AFTER_CHECK = /^(gate-[a-z0-9-]+|checker|attacker)$/;

/**
 * The decisions that answer a closed finding: the D- ids of the note, or [] when one of them is no answer of the user to a finding.
 * @remarks A decision from a question round before the checkers ran is no answer about the finding. Nor is a row that Claude picked itself.
 */
function answersOf(docs, text) {
  const ids = [...new Set(text.match(/\bD-\d{3}\b/g) || [])];
  const rows = ids.map((id) => docs.decisions.items.find((item) => item.id === id));
  return rows.every((row) => row && row.state === 'decided' && ANSWERED.includes(row.f.picked) && AFTER_CHECK.test(row.origin)) ? ids : [];
}

/**
 * The checker findings that were closed with a note since the last spec approval: one line each, with who decided.
 * @remarks They are the notes "closed ..." of step 12 of the guide spec. Claude writes the note and the decision row, so the line says what the user did not record.
 */
function closedLines(ctx, docs) {
  const list = store.events(ctx, { type: ['note.added', 'gate.approved'] });
  const last = list.map((event) => event.type === 'gate.approved' && event.data && event.data.gate === 'spec').lastIndexOf(true);
  const notes = list.slice(last + 1).filter((event) => event.type === 'note.added' && /^closed\b/i.test(String((event.data || {}).text || '').trim()));
  return notes.map((event) => {
    const text = String(event.data.text).trim().replace(/^closed\s*/i, '');
    const ids = answersOf(docs, text);
    const open = ids.filter((id) => decisions.unrecorded(ctx, id) !== null);
    const who = ids.length === 0 ? 'by Claude, not asked' : `with your answer in ${ids.join(', ')}${open.length > 0 ? ' (written by Claude: check it)' : ''}`;
    return `checker finding closed ${who}: ${cut(text, 120)}`;
  });
}

function planLines(ctx, docs) {
  if (ctx.feature.control.tier !== 'S') return [];
  const plandoc = optional(ctx, 'lib', 'plandoc');
  if (!plandoc || typeof plandoc.summaryLines !== 'function') return [];
  try {
    return plandoc.summaryLines(docs.texts.spec).slice(0, 6).map((line) => 'Plan ' + line);
  } catch (err) {
    return [];
  }
}

function gatesAfter(ctx) {
  const propose = optional(ctx, 'commands', 'propose');
  const control = ctx.feature.control.ui !== true && uiTrack(ctx) ? Object.assign({}, ctx.feature.control, { ui: true }) : ctx.feature.control;
  const all = propose && propose.lib ? propose.lib.gatesOf(control) : tier.baseGates(control.tier);
  return all.filter((name) => name !== 'spec').join(', ') || 'none';
}

function capped(lines) {
  const clean = lines.filter(Boolean).map((line) => exactCut(line, MAX_LINE));
  if (clean.length <= MAX_EXTRA) return clean;
  return clean.slice(0, MAX_EXTRA - 1).concat(`(${clean.length - MAX_EXTRA + 1} more lines are left out: run forgectl lint all)`);
}

/** The proposal summary of the gate spec. Empty lists are left out. */
function summary(ctx) {
  const control = ctx.feature.control;
  const found = compute(ctx);
  const title = control.extra && typeof control.extra.title === 'string' && control.extra.title !== '' ? `"${cut(control.extra.title, 60)}" ` : '';
  const head = `Spec ${title}(${ctx.feature.name}): size ${control.tier}, depth ${control.depth}. Gates after this: ${gatesAfter(ctx)}`;
  if (found.fatal) return { what: [head], sourcesNotChecked: [], weakened: [], notVerified: [NOT_RUN, found.fatal], veto: [], extra: [] };
  const { docs, cite, stats } = found;
  const label = labels(docs);
  const targets = targetState(ctx);
  const what = [
    head,
    `Read: ${docs.rel.spec} (${count(stats.prose, 'prose line')}, ${count(stats.tables + stats.states, 'table')})`,
    `Requirements ${stats.reqs}, criteria ${stats.acs}${manualText(docs)}`,
  ];
  const extra = [changedLine(ctx, docs, label), rulesLine(ctx, docs, stats), ...valuesLines(docs)];
  if (cite.modelRead.length > 0) extra.push('Read by Claude, not checked by a script: ' + listed(cite.modelRead));
  extra.push(...decisionLines(docs, stats, label), targetLine(targets), checkerLine(ctx), ...planLines(ctx, docs));
  const notVerified = [NOT_RUN];
  if (targets.excluded.length > 0) notVerified.push(`integration tests against ${targets.excluded.join(', ')} (target excluded)`);
  if (targets.notRead.length > 0) notVerified.push(`data targets in ${listed(targets.notRead)} (file not read)`);
  return {
    what,
    sourcesNotChecked: cite.notChecked.map((item) => `${item.source} (${count(item.count, 'rule')})`),
    weakened: targets.accepted.map((name) => `data target ${name} is not local and accepted${targets.decision ? ` (${targets.decision})` : ''}`).concat(closedLines(ctx, docs)),
    notVerified,
    veto: stats.defaults.map(label),
    extra: capped(extra),
  };
}

// #endregion

// #region Approval

/**
 * True when the UI track starts at this approval: tier M or L and a UI mode that is not none or S.
 * <remarks>Before "forgectl ui init" ran, an intake shape with UI gets the mode that ui init would compute from the spec.</remarks>
 */
function uiTrack(ctx) {
  const control = ctx.feature.control;
  if (control.tier === 'S') return false;
  const extra = control.extra || {};
  const ui = extra.ui !== null && typeof extra.ui === 'object' ? extra.ui : {};
  let mode = typeof ui.mode === 'string' ? ui.mode : null;
  const shape = extra.shape !== null && typeof extra.shape === 'object' ? extra.shape : {};
  if (mode === null && (shape.ui === 'existing' || shape.ui === 'new')) {
    const init = optional(ctx, 'lib', 'ui-init');
    try {
      mode = init && typeof init.decideMode === 'function' ? init.decideMode(ctx).mode : null;
    } catch (err) {
      mode = null;
    }
  }
  return typeof mode === 'string' && !/^(none|S)/.test(mode);
}

function shapeText(found) {
  if (found.fatal) return null;
  const parts = Object.keys(found.docs.spec.shape).map((key) => `${key}=${found.docs.spec.shape[key]}`);
  return [`req=${found.stats.reqs}`].concat(parts).join(',');
}

/**
 * May the user approve the gate now: { ok, reason, extras }.
 * @remarks Refuses on a red lint and on a data target that is not local and has no answer of the user.
 */
function canApprove(ctx) {
  const control = ctx.feature.control;
  const found = compute(ctx);
  const reasons = redMessages(ctx).slice(0, MAX_REASONS).map((line) => cut(line, MAX_LINE));
  const targets = targetState(ctx);
  if (targets.error) reasons.push(`The data targets could not be checked: ${cut(targets.error, 120)}.`);
  for (const name of targets.undecided) reasons.push(`A target that is not local is neither accepted nor excluded: ${name}.`);
  const extras = {
    ui: uiTrack(ctx),
    tier: control.tier,
    depth: control.depth,
    gates: gatesAfter(ctx).split(', '),
    shape: shapeText(found),
    ruleIds: ruleIds(ctx).slice(0, MAX_RULE_IDS),
    acceptedTargets: targets.accepted,
  };
  return { ok: reasons.length === 0, reason: reasons.join('; '), extras };
}

// #endregion

module.exports = { documents, lints, summary, canApprove, lintNames, targetState, ruleProblems, rulesLib };
