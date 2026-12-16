'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const decisions = require('./decisions');
const gitlib = require('./git');
const { withLockSync } = require('./lock');
const store = require('./store');

const SEVERITIES = ['blocker', 'major', 'minor'];
const SOURCES = ['review', 'attack', 'ui', 'human', 'ci', 'bug'];
const STRICT_SOURCES = new Set(['review', 'attack', 'ui']);
const VERDICTS = ['confirmed', 'refuted', 'unclear'];
const ENDS = ['fixed', 'refuted', 'accepted', 'deferred', 'duplicate'];
const PRACTICE_STATUS = ['ok', 'finding', 'na'];
const PRACTICE_FALLBACK = ['P-input', 'P-errors', 'P-timeout', 'P-idempotent', 'P-lists', 'P-settings', 'P-migrations', 'P-contract', 'P-glossary'];
const DOC_ID = /\b[A-Z]{1,3}-\d{1,4}(?:\.\d{1,3})?\b/g;
const PLACE = /[^\s:]+:\d+/;
const CUT = { title: 100, evidence: 600, failing: 300, note: 300 };
const MAX_DOC_DEPTH = 3;

/** Test seam: a module set here is used in place of scripts/lib/<name>.js (quality, evidence, verdict). */
const deps = {};

function fail(code, message, extra) {
  return Object.assign(new Error(message), { code }, extra);
}

function optional(name) {
  if (Object.prototype.hasOwnProperty.call(deps, name)) return deps[name];
  try {
    return require('./' + name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function cut(value, max) {
  if (typeof value !== 'string') return value === undefined ? null : value;
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 3) + '...' : text;
}

function clean(data) {
  const out = {};
  for (const key of Object.keys(data)) {
    if (data[key] !== undefined && data[key] !== null) out[key] = data[key];
  }
  return out;
}

function refsOf(finding) {
  return Array.isArray(finding.refs) ? finding.refs.filter((ref) => typeof ref === 'string' && ref.trim() !== '').map((ref) => ref.trim()) : [];
}

/** First 12 hex characters of the SHA-256 of file, first sorted ref and title. */
function fingerprint(finding) {
  const file = String(finding.file || '').replace(/\\/g, '/').toLowerCase();
  const ref = refsOf(finding).sort()[0] || '';
  const title = String(finding.title || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return crypto.createHash('sha256').update(`${file}|${ref}|${title}`, 'utf8').digest('hex').slice(0, 12);
}

/** The round limit of a review scope. */
function maxRounds(options) {
  const o = options || {};
  if (o.scope === 'milestone' || o.scope === 'fix') return 2;
  if (o.tier === 'S') return 2;
  return o.depth === 'deep' ? 5 : 3;
}

/** The practice ids a finding may cite. */
function practiceIds(ctx) {
  const quality = optional('quality');
  if (quality && typeof quality.practices === 'function') {
    try {
      const rows = quality.practices();
      if (Array.isArray(rows) && rows.length > 0) return rows.map((row) => row.id);
    } catch (err) {
      return PRACTICE_FALLBACK.slice();
    }
  }
  try {
    const data = JSON.parse(fs.readFileSync(path.join(ctx.pluginRoot, 'rules', 'quality.json'), 'utf8'));
    if (Array.isArray(data.practices) && data.practices.length > 0) return data.practices.map((row) => row.id);
  } catch (err) {
    return PRACTICE_FALLBACK.slice();
  }
  return PRACTICE_FALLBACK.slice();
}

function collectIds(dir, depth, into) {
  let items = [];
  try {
    items = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return;
  }
  for (const item of items) {
    const full = path.join(dir, item.name);
    if (item.isDirectory() && depth < MAX_DOC_DEPTH) collectIds(full, depth + 1, into);
    else if (item.isFile() && item.name.toLowerCase().endsWith('.md')) readIds(full, into);
  }
}

function readIds(file, into) {
  try {
    for (const id of fs.readFileSync(file, 'utf8').match(DOC_ID) || []) into.add(id);
  } catch (err) {
    return;
  }
}

function documentIds(ctx) {
  const ids = new Set();
  if (!ctx.feature) return ids;
  if (ctx.feature.docsAbs) collectIds(ctx.feature.docsAbs, 0, ids);
  const domain = ctx.feature.control.domainPath;
  if (typeof domain === 'string' && domain !== '') readIds(path.join(ctx.repo.top, ...domain.split('/')), ids);
  return ids;
}

function lineCount(ctx, file) {
  const rel = String(file).replace(/\\/g, '/');
  if (rel === '' || rel.startsWith('/') || rel.split('/').includes('..') || /^[a-z]:/i.test(rel)) return null;
  const r = gitlib.git(ctx.repo.top, ['show', 'HEAD:' + rel]);
  if (r.code !== 0) return null;
  if (r.stdout === '') return 0;
  return r.stdout.replace(/\r?\n$/, '').split('\n').length;
}

/**
 * Faults of one finding as message lines; an empty list means valid. options: { source, n, loose }.
 * <remarks>loose: true is for the result of the deep attack run: it has steps in place of file:line, and its ID may be a category.</remarks>
 */
function validate(finding, ctx, options) {
  const f = finding || {};
  const source = (options && options.source) || 'review';
  const tag = `finding ${(options && options.n) || 1}: `;
  const strict = STRICT_SOURCES.has(source) && !(options && options.loose === true);
  const out = [];
  if (!SEVERITIES.includes(f.severity)) out.push(tag + 'severity must be blocker, major or minor.');
  if (typeof f.title !== 'string' || f.title.trim() === '') out.push(tag + '"title" is empty.');
  const hasFile = typeof f.file === 'string' && f.file.trim() !== '';
  const hasLine = Number.isInteger(f.line) && f.line > 0;
  const noPlace = tag + 'no file:line. Give "file" and "line" of a file that exists at HEAD.';
  if (hasFile && hasLine) {
    const count = lineCount(ctx, f.file);
    if (count === null) out.push(noPlace);
    else if (f.line > count) out.push(tag + `${f.file} has only ${count} lines.`);
  } else if (strict || hasFile || (f.line !== undefined && f.line !== null)) {
    out.push(noPlace);
  }
  const refs = refsOf(f);
  if (strict && refs.length === 0) {
    out.push(tag + 'no ID in "refs". Give a document ID (R AC BR DS AB S FL SC) or a practice ID (P-...).');
  }
  if (refs.length > 0) {
    const known = documentIds(ctx);
    for (const id of practiceIds(ctx)) known.add(id);
    for (const ref of refs) {
      if (!known.has(ref)) out.push(tag + `${ref} is not in the documents of this feature and is no practice ID.`);
    }
  }
  if (typeof f.evidence !== 'string' || f.evidence.trim().length < 20) out.push(tag + '"evidence" is empty or shorter than 20 characters.');
  return out;
}

/** Faults of the practice rows of one lens file. options: { findings: the findings of the same file, ids: practice ids, required }. */
function validatePractices(rows, options) {
  const opts = options || {};
  const list = Array.isArray(rows) ? rows : [];
  const cited = new Set();
  for (const finding of opts.findings || []) for (const ref of refsOf(finding)) cited.add(ref);
  const out = [];
  for (const row of list) {
    const id = row && row.id;
    if (!PRACTICE_STATUS.includes(row && row.status)) out.push(`practice ${id}: status must be ok, finding or na.`);
    else if (row.status === 'ok' && !(typeof row.file === 'string' && row.file !== '' && Number.isInteger(row.line))) out.push(`practice ${id}: "ok" needs file and line.`);
    else if (row.status === 'na' && !(typeof row.reason === 'string' && row.reason.trim() !== '')) out.push(`practice ${id}: "na" needs a reason.`);
    else if (row.status === 'finding' && !cited.has(id)) out.push(`practice ${id}: "finding" needs a finding that cites it.`);
  }
  if (opts.required !== false) {
    const given = new Set(list.map((row) => row && row.id));
    for (const id of opts.ids || []) if (!given.has(id)) out.push(`practice ${id} is missing.`);
  }
  return out;
}

function eventsOf(ctx, type) {
  return ctx.feature ? store.events(ctx, { type }) : [];
}

function openFixEvent(ctx) {
  const opened = eventsOf(ctx, ['fix.opened', 'fix.closed']);
  const last = opened[opened.length - 1];
  return last && last.type === 'fix.opened' ? last : null;
}

function openFix(ctx) {
  const event = openFixEvent(ctx);
  return event ? event.data.n : null;
}

function currentRound(ctx) {
  const started = eventsOf(ctx, 'review.started');
  const last = started[started.length - 1] || null;
  const fix = openFixEvent(ctx);
  if (last && !(fix && fix.seq > last.seq)) {
    const d = last.data;
    return { round: d.round, scope: d.scope, milestone: d.milestone === undefined ? null : d.milestone, fix: d.fix === undefined ? null : d.fix };
  }
  return { round: 0, scope: fix ? 'fix' : 'branch', milestone: null, fix: fix ? fix.data.n : null };
}

function fold(ctx) {
  const byId = new Map();
  for (const event of eventsOf(ctx, ['finding.added', 'finding.judged', 'finding.closed', 'finding.reopened'])) {
    const d = event.data;
    if (event.type === 'finding.added') {
      byId.set(d.id, Object.assign({}, d, { seq: event.seq, verdict: null, judged: null, verdicts: [], end: null, closed: null, closedSeq: null, reopened: 0 }));
      continue;
    }
    const finding = byId.get(d.id);
    if (!finding) continue;
    if (event.type === 'finding.reopened') {
      Object.assign(finding, d, { seq: event.seq, verdict: null, judged: null, verdicts: [], end: null, closed: null, closedSeq: null, reopened: finding.reopened + 1 });
    } else if (event.type === 'finding.judged') {
      finding.verdicts.push(d.verdict);
      Object.assign(finding, { verdict: d.verdict, judged: d });
    } else Object.assign(finding, { end: d.end, closed: d, closedSeq: event.seq });
  }
  return Array.from(byId.values());
}

function evidenceScope(finding) {
  return finding.scope === 'milestone' && finding.milestone !== null && finding.milestone !== undefined ? { milestone: finding.milestone } : { final: true };
}

function testPassed(ctx, finding) {
  const name = finding.closed.test;
  if (typeof name !== 'string' || name === '') return false;
  const evidence = optional('evidence');
  if (evidence && typeof evidence.testPassed === 'function') return Boolean(evidence.testPassed(ctx, name));
  return store.evidenceState(ctx, evidenceScope(finding)) === 'fresh';
}

function resultFilesIn(dir, depth) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && depth < 4) out.push(...resultFilesIn(full, depth + 1));
    else if (entry.isFile() && /\.(trx|xml)$/i.test(entry.name)) out.push(full);
  }
  return out;
}

/** The name without a trailing argument list: "Adds(a: 1, b: 2)" -> "Adds". A name without one stays as it is. */
function withoutArgs(name) {
  const text = String(name).trim();
  if (!text.endsWith(')')) return text;
  let depth = 0;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    if (text[i] === ')') depth += 1;
    else if (text[i] === '(' && (depth -= 1) === 0) return i > 0 ? text.slice(0, i).trim() : text;
  }
  return text;
}

function namesOf(test) {
  const out = new Set();
  for (const name of [String(test.name || ''), withoutArgs(test.name || '')]) {
    out.add(name);
    if (test.className) out.add(`${test.className} :: ${name}`).add(`${test.className}.${name}`);
  }
  return Array.from(out);
}

/**
 * Is a test of this name in the newest finished evidence run of the current tree: true, false, or null when no run with result files can tell.
 * <remarks>Only the name is checked, not the outcome: a fix test may still be red before the next verify.</remarks>
 */
function testSeen(ctx, name) {
  if (typeof name !== 'string' || name.trim() === '' || !ctx || !ctx.feature) return null;
  const evidence = optional('evidence');
  const verdict = optional('verdict');
  if (!evidence || typeof evidence.list !== 'function' || !verdict || typeof verdict.readRun !== 'function') return null;
  let records = [];
  try {
    records = evidence.list(ctx, { tree: ctx.live.tree(), finished: true });
  } catch (err) {
    return null;
  }
  for (const record of records) {
    const files = resultFilesIn(path.join(ctx.feature.paths.evidence, String(record.run)), 0);
    if (files.length === 0) continue;
    let set;
    try {
      set = verdict.readRun(files, { pluginRoot: ctx.pluginRoot });
    } catch (err) {
      return null;
    }
    const tests = set && set.result && Array.isArray(set.result.tests) ? set.result.tests : [];
    if (tests.length === 0) continue;
    return tests.some((test) => namesOf(test).includes(name.trim()));
  }
  return null;
}

function isOpen(ctx, finding) {
  if (!finding.end) return true;
  if (finding.end !== 'fixed' || finding.severity === 'minor' || finding.closed.noTest) return false;
  return !testPassed(ctx, finding);
}

function nearMilestone(a, b) {
  return String(a) === String(b);
}

/** All findings with their verdict, end and open flag. filter: { open, round, scope, fix, source, milestone }. No feature: []. */
function list(ctx, filter) {
  if (!ctx || !ctx.feature) return [];
  const f = filter || {};
  return fold(ctx)
    .map((finding) => Object.assign(finding, { open: isOpen(ctx, finding) }))
    .filter((finding) => (f.open === undefined || finding.open === f.open)
      && (f.round === undefined || finding.round === f.round)
      && (f.scope === undefined || finding.scope === f.scope)
      && (f.fix === undefined || finding.fix === f.fix)
      && (f.milestone === undefined || nearMilestone(finding.milestone, f.milestone))
      && (f.source === undefined || finding.source === f.source));
}

/** The open findings of the given severities (default blocker and major). options: { severities, scope, milestone }. */
function open(ctx, options) {
  const o = options || {};
  const severities = o.severities || ['blocker', 'major'];
  return list(ctx, { open: true, scope: o.scope, milestone: o.milestone }).filter((finding) => severities.includes(finding.severity));
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'this branch has no forge feature. Findings are not recorded.');
}

function nextId(all) {
  const top = all.reduce((max, finding) => Math.max(max, Number(String(finding.id).slice(3)) || 0), 0);
  return 'FD-' + String(top + 1).padStart(3, '0');
}

function evidenceKey(text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * True when two findings with the same fingerprint name the same place.
 * <remarks>The fingerprint has no line. Two lines of one file are two findings, unless the evidence is the same text.</remarks>
 */
function samePlace(a, b) {
  const la = Number.isInteger(a.line) ? a.line : null;
  const lb = Number.isInteger(b.line) ? b.line : null;
  if (la === null || lb === null || la === lb) return true;
  const ea = evidenceKey(a.evidence);
  return ea !== '' && ea === evidenceKey(b.evidence);
}

/** The recorded finding that a new finding repeats (same fingerprint, same place), or null. */
function match(ctx, finding, all) {
  const print = fingerprint(finding);
  return (all || fold(ctx)).filter((item) => item.fingerprint === print && item.end !== 'duplicate' && samePlace(item, finding)).pop() || null;
}

/**
 * Why a repeat of a finding that was closed as fixed is an old report, or null when the finding must be reopened.
 * <remarks>Only a report on code that holds the fix counts. A review answer of the round in which the finding was closed, and an attack file added
 * again without a new attacker run, were written before the fix. The round limit of roundState ends the loop: a reopened finding counts as new there.</remarks>
 */
function staleReport(ctx, same, source) {
  const after = (type, wanted) => eventsOf(ctx, type).some((event) => event.seq > same.closedSeq && (!wanted || wanted(event.data || {})));
  if (source === 'review' || source === 'ui') {
    const rounds = eventsOf(ctx, 'review.started');
    return rounds.length === 0 || after('review.started') ? null : 'the reviewer of this round read the code before the fix';
  }
  if (source !== 'attack') return null;
  const ran = after('agent.stopped', (d) => isRole(d, 'attacker')) || after('deep.started', (d) => d.workflow === 'attack');
  return ran ? null : 'no attacker ran after the fix';
}

/** A finished run of a forge role. A stop that a hook blocked is no end of the run. */
function isRole(data, role) {
  return data.blocked !== true && (data.role === role || data.role === 'forge:' + role);
}

/**
 * Record one finding: { id, duplicateOf }. A repeat of a fixed finding reopens it: { id, duplicateOf, reopened: true }, see staleReport. options: { source, round, scope, milestone, fix, n, loose }. Throws EINVALID with .messages for a bad finding.
 */
function add(ctx, finding, options) {
  needFeature(ctx);
  const opts = options || {};
  const source = opts.source || 'review';
  if (!SOURCES.includes(source)) throw fail('EINVALID', `unknown source "${source}"`, { messages: [`unknown source "${source}"`] });
  const messages = validate(finding, ctx, { source, n: opts.n, loose: opts.loose });
  if (messages.length > 0) throw fail('EINVALID', messages[0], { messages });
  const now = currentRound(ctx);
  const print = fingerprint(finding);
  return withLockSync(path.join(ctx.feature.dir, 'findings.lock'), () => {
    const all = fold(ctx);
    const same = match(ctx, finding, all);
    if (same && !same.end) return { id: same.id, duplicateOf: same.id, known: true };
    const stale = same && same.end === 'fixed' ? staleReport(ctx, same, source) : null;
    const reopen = Boolean(same) && same.end === 'fixed' && stale === null;
    const id = reopen ? same.id : nextId(all);
    const data = {
      id,
      round: opts.round !== undefined ? opts.round : now.round,
      scope: opts.scope || now.scope,
      milestone: opts.milestone !== undefined ? opts.milestone : now.milestone,
      fix: opts.fix !== undefined ? opts.fix : now.fix,
      source,
      lens: finding.lens || null,
      severity: reopen ? heavier(same.severity, finding.severity) : finding.severity,
      title: cut(finding.title, CUT.title),
      file: typeof finding.file === 'string' && finding.file !== '' ? finding.file.replace(/\\/g, '/') : null,
      line: Number.isInteger(finding.line) ? finding.line : null,
      refs: refsOf(finding),
      evidence: cut(finding.evidence, CUT.evidence),
      failing: cut(finding.failing, CUT.failing),
      fingerprint: print,
      tree: ctx.live.tree(),
      head: headOf(ctx),
    };
    if (reopen) {
      ctx.append('finding.reopened', data);
      return { id, duplicateOf: id, reopened: true, end: same.end };
    }
    ctx.append('finding.added', data);
    if (!same) return { id, duplicateOf: null };
    ctx.append('finding.closed', { id, end: 'duplicate', duplicateOf: same.id });
    return clean({ id, duplicateOf: same.id, end: same.end, stale });
  }, { timeoutMs: 5000, staleMs: 30000 });
}

function heavier(a, b) {
  return SEVERITIES.indexOf(a) <= SEVERITIES.indexOf(b) ? a : b;
}

function headOf(ctx) {
  try {
    return gitlib.headSha(ctx.repo.top);
  } catch (err) {
    return null;
  }
}

function find(ctx, id) {
  needFeature(ctx);
  const finding = fold(ctx).find((item) => item.id === id);
  if (!finding) throw fail('ENOFINDING', `${id} is not a finding of this feature.`);
  return finding;
}

/** Record the verdict of a verifier. Throws ENOFINDING, EBADVERDICT. */
function verdict(ctx, input) {
  const v = input || {};
  const finding = find(ctx, v.id);
  if (!VERDICTS.includes(v.verdict)) throw fail('EBADVERDICT', `${v.id}: verdict must be confirmed, refuted or unclear.`);
  const earlier = finding.verdicts.find((item) => item === 'confirmed' || item === 'unclear');
  if (v.verdict === 'refuted' && earlier) {
    throw fail('EBADVERDICT', `${v.id}: it was judged ${earlier} before. A later "refuted" does not count: only the user closes it now (--accepted <D-nnn>).`);
  }
  const note = typeof v.note === 'string' ? v.note : '';
  if (v.verdict === 'confirmed') {
    const byTest = v.proof === 'test' && typeof v.test === 'string' && v.test.trim() !== '';
    const byTrace = v.proof === 'trace' && PLACE.test(note);
    if (!byTest && !byTrace) {
      throw fail('EBADVERDICT', `${v.id}: confirmed needs "proof": "test" with "test", or "trace" with a second file:line in "note".`);
    }
  }
  if (v.verdict === 'refuted' && !PLACE.test(note)) throw fail('EBADVERDICT', `${v.id}: refuted needs a file:line in "note".`);
  if (v.verdict === 'refuted' && !placeExists(ctx, note)) {
    throw fail('EBADVERDICT', `${v.id}: refuted needs a file:line in "note" that exists at HEAD.`);
  }
  ctx.append('finding.judged', clean({ id: v.id, verdict: v.verdict, proof: v.proof, test: v.test, note: cut(note, CUT.note), by: v.by || 'verifier' }));
}

/** True when one file:line of the text names a line of a file at HEAD. */
function placeExists(ctx, text) {
  for (const m of String(text).matchAll(/([^\s:"'`()]+):(\d+)/g)) {
    const file = m[1].replace(/[.,;]+$/, '');
    const count = lineCount(ctx, file);
    const line = Number(m[2]);
    if (count !== null && line > 0 && line <= count) return true;
  }
  return false;
}

/** True when D-nnn is decided by an answer. close and extend also need the record of the user: decisions.unrecorded. */
function decisionAnswered(ctx, id) {
  return decisions.isAnswered(decisions.find(ctx, id));
}

function namesFinding(ctx, decision, id) {
  const row = decisions.find(ctx, decision);
  return row !== null && new RegExp('\\b' + id + '\\b').test(row.lines.join('\n'));
}

/** The full id of the commit that a name means for git ("HEAD~1", a branch, a tag, a short id), or null. */
function commitOf(ctx, text) {
  if (typeof text !== 'string' || text === '' || text.startsWith('-')) return null;
  const found = gitlib.git(ctx.repo.top, ['rev-parse', '--verify', '--quiet', `${text}^{commit}`]);
  return found.code === 0 ? found.stdout.trim() : null;
}

function onBranch(ctx, sha) {
  try {
    return gitlib.isAncestor(ctx.repo.top, sha, 'HEAD');
  } catch (err) {
    return false;
  }
}

/** The fault of a fix commit, or null. The commit must come after the HEAD at which the finding was added and must change files. */
function fixCommitFault(ctx, finding, name) {
  const id = finding.id;
  const commit = commitOf(ctx, name);
  if (commit === null && !/^[0-9a-f]{7,40}$/i.test(String(name))) return `${id}: git knows no commit "${name || '(none)'}" in this repository.`;
  if (commit === null || !onBranch(ctx, commit)) return `${id}: commit ${name} is not on this branch.`;
  if (typeof finding.head !== 'string' || finding.head === '') return null;
  const after = commit !== finding.head && gitlib.isAncestor(ctx.repo.top, finding.head, commit);
  const changed = after && gitlib.git(ctx.repo.top, ['diff', '--quiet', finding.head, commit]).code !== 0;
  if (!changed) return `${id}: commit ${name} is not a fix: it must come after ${finding.head.slice(0, 7)} (the HEAD when ${id} was added) and change code.`;
  return null;
}

function duplicateFault(ctx, finding, c) {
  const id = finding.id;
  const target = fold(ctx).find((item) => item.id === c.duplicateOf);
  if (c.duplicateOf === id || !target) return `${id}: ${c.duplicateOf || 'FD-nnn'} is not another finding of this feature.`;
  if (finding.severity === 'minor') return null;
  const shared = refsOf(finding).some((ref) => refsOf(target).includes(ref));
  const same = target.fingerprint === finding.fingerprint || (target.file === finding.file && shared);
  const alive = !target.end || target.end === 'fixed';
  const weight = (SEVERITIES.indexOf(target.severity) === -1 ? 9 : SEVERITIES.indexOf(target.severity)) <= SEVERITIES.indexOf(finding.severity);
  if (same && alive && weight) return null;
  return `${id}: a ${finding.severity} finding is a duplicate only of an open or fixed finding with the same file, a shared ID and the same or a higher severity. ${c.duplicateOf} is not. Else only the user closes it (--accepted <D-nnn>).`;
}

function closeFault(ctx, finding, c) {
  const id = finding.id;
  const heavy = finding.severity !== 'minor';
  if (!ENDS.includes(c.end)) return `${id}: end must be fixed, refuted, accepted, deferred or duplicate.`;
  if (finding.end && finding.end !== 'fixed') return `${id} is already closed (${finding.end}).`;
  if (c.end === 'refuted') {
    if (heavy && (finding.verdict !== 'refuted' || (finding.verdicts || []).some((item) => item !== 'refuted'))) {
      return `${id}: a ${finding.severity} finding is closed as rejected only after a verifier refuted it, or with --accepted <D-nnn>.`;
    }
    if (typeof c.reason !== 'string' || c.reason.trim() === '') return `${id}: give the reason of the rejection.`;
  }
  if ((c.end === 'accepted' || c.end === 'deferred') && !decisionAnswered(ctx, c.decision)) {
    return `${decisions.unanswered(ctx, c.decision)}.`;
  }
  if ((c.end === 'accepted' || c.end === 'deferred') && !namesFinding(ctx, c.decision, id)) {
    return `${c.decision}: its entry does not name ${id}. The user decides about each finding: write ${id} into the entry of that decision, then close again.`;
  }
  if (c.end === 'accepted' || c.end === 'deferred') return decisions.unrecorded(ctx, c.decision);
  if (c.end === 'duplicate') return duplicateFault(ctx, finding, c);
  if (c.end !== 'fixed') return null;
  const commitFault = fixCommitFault(ctx, finding, c.commit);
  if (commitFault) return commitFault;
  const hasTest = typeof c.test === 'string' && c.test.trim() !== '';
  const hasNoTest = typeof c.noTest === 'string' && c.noTest.trim() !== '';
  if (heavy && !hasTest && !hasNoTest) {
    return `${id}: name the test that proves the fix (--test), or give --no-test "<reason>" (it is listed under Weakened).`;
  }
  if (!STRICT_SOURCES.has(finding.source) && !(c.missedBy && c.cause)) {
    return `${id}: name the check that missed it: --missed-by <check> --cause <code>.`;
  }
  return null;
}

/** Close a finding. Throws ENOFINDING, or ECLOSE with the refusal text. */
function close(ctx, id, options) {
  const c = options || {};
  const finding = find(ctx, id);
  const fault = closeFault(ctx, finding, c);
  if (fault) throw fail('ECLOSE', fault);
  ctx.append('finding.closed', clean({
    id, end: c.end, commit: c.end === 'fixed' ? commitOf(ctx, c.commit) : undefined, test: c.test, noTest: cut(c.noTest, CUT.note), reason: cut(c.reason, CUT.note),
    decision: c.decision, duplicateOf: c.duplicateOf, missedBy: c.missedBy, cause: c.cause,
  }));
}

/** Record that one lens reported: appends review.reported. input: { lens, count, rejected, practices }. */
function report(ctx, input) {
  needFeature(ctx);
  const r = input || {};
  const now = currentRound(ctx);
  const practiceRows = (Array.isArray(r.practices) ? r.practices : []).map((row) => clean({
    id: row.id, status: row.status, file: row.file, line: row.line, reason: cut(row.reason, 120),
  }));
  ctx.append('review.reported', {
    round: now.round, scope: now.scope, milestone: now.milestone, lens: r.lens || 'all', count: r.count || 0, rejected: r.rejected || 0, practices: practiceRows,
  });
}

/** The newest row per practice: [{ id, status, file, line, reason }]. options: { scope, milestone }. */
function practices(ctx, options) {
  const o = options || {};
  const rows = new Map();
  for (const event of eventsOf(ctx, 'review.reported')) {
    const d = event.data;
    if (o.scope !== undefined && d.scope !== o.scope) continue;
    if (o.milestone !== undefined && !nearMilestone(d.milestone, o.milestone)) continue;
    for (const row of d.practices || []) {
      rows.set(row.id, { id: row.id, status: row.status, file: row.file || null, line: row.line === undefined ? null : row.line, reason: row.reason || null });
    }
  }
  return Array.from(rows.values());
}

function tally(findings) {
  const out = { blocker: 0, major: 0, minor: 0 };
  for (const finding of findings) if (out[finding.severity] !== undefined) out[finding.severity] += 1;
  return out;
}

function sameSeries(data, scope, milestone, fix) {
  if (data.scope !== scope) return false;
  if (scope === 'milestone') return nearMilestone(data.milestone, milestone);
  return scope !== 'fix' || data.fix === fix;
}

/**
 * The recorded runs of forge:reviewer behind the answers of one round: { runs, needed, missing }. started = its event review.started.
 * <remarks>Tiers M and L need one run that ended before the last answer file of the round was added. Depth deep is not refused: it is not proven that
 * the SubagentStop hook sees the agents of a workflow. The gate finish warns there.</remarks>
 */
function reviewerState(ctx, started) {
  const control = ctx.feature.control;
  const needed = Boolean(started) && control.tier !== 'S' && control.depth !== 'deep';
  if (!started) return { runs: 0, needed, missing: false };
  const answers = eventsOf(ctx, 'review.reported').filter((event) => event.seq > started.seq && event.data.round === started.data.round && event.data.lens !== 'ui');
  const last = answers.length > 0 ? answers[answers.length - 1].seq : 0;
  const runs = eventsOf(ctx, 'agent.stopped').filter((event) => event.seq > started.seq && isRole(event.data || {}, 'reviewer'));
  return { runs: runs.length, needed, missing: needed && !runs.some((event) => event.seq < last) };
}

/**
 * The state of the review loop and the stop rule: { round, max, open, fresh, lensesMissing, reviewer, evidence, decision, next }.
 * <remarks>Branch and fix scope (C14): a round with a new valid blocker or major is not READY below the round limit; the next round reviews its fixes.</remarks>
 */
function roundState(ctx, options) {
  needFeature(ctx);
  const o = options || {};
  const scope = o.scope || 'branch';
  const milestone = scope === 'milestone' ? o.milestone : null;
  const fix = scope === 'fix' ? openFix(ctx) : null;
  const control = ctx.feature.control;
  const series = eventsOf(ctx, 'review.started').filter((event) => sameSeries(event.data, scope, milestone, fix));
  const last = series[series.length - 1] || null;
  const round = last ? last.data.round : 0;
  const extended = last ? eventsOf(ctx, 'review.extended').filter((event) => event.seq > series[0].seq).length : 0;
  const max = maxRounds({ tier: control.tier, depth: control.depth, scope }) + extended;
  const newest = new Map();
  for (const event of last ? eventsOf(ctx, 'review.reported') : []) {
    if (event.seq > last.seq && event.data.round === round && event.data.scope === scope) newest.set(event.data.lens, event.data);
  }
  const reported = new Set(Array.from(newest.entries()).filter(([, d]) => !(d.rejected > 0)).map(([lens]) => lens));
  const lensesMissing = last ? (last.data.lenses || []).filter((lens) => !reported.has(lens)) : [];
  const lensesRejected = lensesMissing.filter((lens) => newest.has(lens));
  const inScope = list(ctx).filter((finding) => scope !== 'milestone' || (finding.scope === 'milestone' && nearMilestone(finding.milestone, milestone)));
  const openCount = tally(inScope.filter((finding) => finding.open));
  const fresh = tally(inScope.filter((finding) => finding.end !== 'duplicate' && finding.round === round && sameSeries(finding, scope, milestone, fix)));
  const evidence = store.evidenceState(ctx, scope === 'milestone' ? { milestone } : { final: true });
  const heavy = openCount.blocker + openCount.major;
  const verify = scope === 'milestone' ? `forgectl verify --milestone M${milestone}` : 'forgectl verify --final';
  const state = { round, max, open: openCount, fresh, lensesMissing, lensesRejected, reviewer: reviewerState(ctx, last), evidence, decision: 'CONTINUE', next: null, scope, milestone, fix };
  const before = eventsOf(ctx, 'review.checked')
    .filter((event) => event.data.round === round - 1 && sameSeries(event.data, scope, milestone, fix)).pop() || null;
  const valid = tally(inScope.filter((finding) => !['duplicate', 'refuted'].includes(finding.end) && finding.round === round && sameSeries(finding, scope, milestone, fix)));
  const newHeavy = scope === 'milestone' ? 0 : valid.blocker + valid.major;
  if (!last || lensesMissing.length > 0 || state.reviewer.missing) state.decision = 'NONE';
  else if (heavy === 0 && evidence === 'fresh' && newHeavy > 0 && round < max) state.next = `forgectl review-check pack --scope ${scope}`;
  else if (heavy === 0 && evidence === 'fresh') state.decision = 'READY';
  else if (heavy === 0 && (evidence === 'none' || evidence === 'stale')) state.next = verify;
  else if (round >= max) state.decision = 'ASK';
  else if (round >= 2 && before && heavy >= before.data.open.blocker + before.data.open.major) state.decision = 'ASK';
  return state;
}

/** Append review.checked for a computed round state: { seq }. */
function recordRound(ctx, state) {
  needFeature(ctx);
  const ok = state.decision === 'READY';
  return ctx.append('review.checked', {
    round: state.round, scope: state.scope, milestone: state.milestone, decision: state.decision, status: ok ? 'pass' : 'open', ok,
    fresh: state.fresh, open: state.open, tree: ctx.live.tree(),
  });
}

/** Grant one more round with an answered decision of the user: appends review.extended. Throws EDECISION. */
function extend(ctx, decision) {
  needFeature(ctx);
  if (!decisionAnswered(ctx, decision)) throw fail('EDECISION', `${decisions.unanswered(ctx, decision)}.`);
  if (eventsOf(ctx, 'review.extended').some((event) => event.data.decision === decision)) {
    throw fail('EDECISION', `${decision} already granted one more round. Each extra round needs a new answer of the user (a new D-nnn).`);
  }
  const open = decisions.unrecorded(ctx, decision);
  if (open) throw fail('EDECISION', open);
  ctx.append('review.extended', { decision });
}

module.exports = {
  validate, validatePractices, add, match, verdict, close, list, open, practices, roundState, fingerprint, maxRounds, testSeen, withoutArgs,
  report, recordRound, extend, decisionAnswered, practiceIds, deps,
  SEVERITIES, SOURCES, VERDICTS, ENDS,
};
