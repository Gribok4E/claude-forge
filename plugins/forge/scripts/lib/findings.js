'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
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

/** Test seam: a module set here is used in place of scripts/lib/<name>.js (quality, evidence, specdoc, verdict). */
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
  for (const event of eventsOf(ctx, ['finding.added', 'finding.judged', 'finding.closed'])) {
    const d = event.data;
    if (event.type === 'finding.added') {
      byId.set(d.id, Object.assign({}, d, { seq: event.seq, verdict: null, judged: null, end: null, closed: null }));
      continue;
    }
    const finding = byId.get(d.id);
    if (!finding) continue;
    if (event.type === 'finding.judged') Object.assign(finding, { verdict: d.verdict, judged: d });
    else Object.assign(finding, { end: d.end, closed: d });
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

function namesOf(test) {
  const name = String(test.name || '');
  const className = test.className ? String(test.className) : '';
  return className ? [name, `${className} :: ${name}`, `${className}.${name}`] : [name];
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

/** Record one finding: { id, duplicateOf }. options: { source, round, scope, milestone, fix, n, loose }. Throws EINVALID with .messages for a bad finding. */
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
    const same = all.filter((item) => item.fingerprint === print && item.end !== 'duplicate').pop() || null;
    if (same && !same.end) return { id: same.id, duplicateOf: same.id, known: true };
    const id = nextId(all);
    ctx.append('finding.added', {
      id,
      round: opts.round !== undefined ? opts.round : now.round,
      scope: opts.scope || now.scope,
      milestone: opts.milestone !== undefined ? opts.milestone : now.milestone,
      fix: opts.fix !== undefined ? opts.fix : now.fix,
      source,
      lens: finding.lens || null,
      severity: finding.severity,
      title: cut(finding.title, CUT.title),
      file: typeof finding.file === 'string' && finding.file !== '' ? finding.file.replace(/\\/g, '/') : null,
      line: Number.isInteger(finding.line) ? finding.line : null,
      refs: refsOf(finding),
      evidence: cut(finding.evidence, CUT.evidence),
      failing: cut(finding.failing, CUT.failing),
      fingerprint: print,
      tree: ctx.live.tree(),
    });
    if (!same) return { id, duplicateOf: null };
    ctx.append('finding.closed', { id, end: 'duplicate', duplicateOf: same.id });
    return { id, duplicateOf: same.id, end: same.end };
  }, { timeoutMs: 5000, staleMs: 30000 });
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
  find(ctx, v.id);
  if (!VERDICTS.includes(v.verdict)) throw fail('EBADVERDICT', `${v.id}: verdict must be confirmed, refuted or unclear.`);
  const note = typeof v.note === 'string' ? v.note : '';
  if (v.verdict === 'confirmed') {
    const byTest = v.proof === 'test' && typeof v.test === 'string' && v.test.trim() !== '';
    const byTrace = v.proof === 'trace' && PLACE.test(note);
    if (!byTest && !byTrace) {
      throw fail('EBADVERDICT', `${v.id}: confirmed needs "proof": "test" with "test", or "trace" with a second file:line in "note".`);
    }
  }
  if (v.verdict === 'refuted' && !PLACE.test(note)) throw fail('EBADVERDICT', `${v.id}: refuted needs a file:line in "note".`);
  ctx.append('finding.judged', clean({ id: v.id, verdict: v.verdict, proof: v.proof, test: v.test, note: cut(note, CUT.note), by: v.by || 'verifier' }));
}

/** True when D-nnn is a decision the user answered. Uses specdoc.decisions of area 03; without it, the id must stand in decisions.md. */
function decisionAnswered(ctx, id) {
  if (typeof id !== 'string' || !/^D-\d+$/.test(id) || !ctx.feature) return false;
  const specdoc = optional('specdoc');
  if (specdoc && typeof specdoc.decisions === 'function') {
    const found = (specdoc.decisions(ctx) || []).find((item) => item.id === id);
    return Boolean(found) && found.state === 'decided' && found.picked !== 'default';
  }
  if (!ctx.feature.docsAbs) return false;
  try {
    const text = fs.readFileSync(path.join(ctx.feature.docsAbs, 'decisions.md'), 'utf8');
    return new RegExp('\\b' + id + '\\b').test(text);
  } catch (err) {
    return false;
  }
}

function onBranch(ctx, sha) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{4,40}$/i.test(sha)) return false;
  try {
    return gitlib.isAncestor(ctx.repo.top, sha, 'HEAD');
  } catch (err) {
    return false;
  }
}

function closeFault(ctx, finding, c) {
  const id = finding.id;
  const heavy = finding.severity !== 'minor';
  if (!ENDS.includes(c.end)) return `${id}: end must be fixed, refuted, accepted, deferred or duplicate.`;
  if (finding.end && finding.end !== 'fixed') return `${id} is already closed (${finding.end}).`;
  if (c.end === 'refuted') {
    if (heavy && finding.verdict !== 'refuted') {
      return `${id}: a ${finding.severity} finding is closed as rejected only after a verifier refuted it, or with --accepted <D-nnn>.`;
    }
    if (typeof c.reason !== 'string' || c.reason.trim() === '') return `${id}: give the reason of the rejection.`;
  }
  if ((c.end === 'accepted' || c.end === 'deferred') && !decisionAnswered(ctx, c.decision)) {
    return `${c.decision || 'D-nnn'} is not an answered decision in decisions.md.`;
  }
  if (c.end === 'duplicate' && (c.duplicateOf === id || !fold(ctx).some((item) => item.id === c.duplicateOf))) {
    return `${id}: ${c.duplicateOf || 'FD-nnn'} is not another finding of this feature.`;
  }
  if (c.end !== 'fixed') return null;
  if (!onBranch(ctx, c.commit)) return `${id}: commit ${c.commit || '(none)'} is not on this branch.`;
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
    id, end: c.end, commit: c.commit, test: c.test, noTest: cut(c.noTest, CUT.note), reason: cut(c.reason, CUT.note),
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
 * The state of the review loop and the stop rule: { round, max, open, fresh, lensesMissing, evidence, decision, next }.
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
  const reported = new Set(last ? eventsOf(ctx, 'review.reported')
    .filter((event) => event.seq > last.seq && event.data.round === round && event.data.scope === scope)
    .map((event) => event.data.lens) : []);
  const lensesMissing = last ? (last.data.lenses || []).filter((lens) => !reported.has(lens)) : [];
  const inScope = list(ctx).filter((finding) => scope !== 'milestone' || (finding.scope === 'milestone' && nearMilestone(finding.milestone, milestone)));
  const openCount = tally(inScope.filter((finding) => finding.open));
  const fresh = tally(inScope.filter((finding) => finding.end !== 'duplicate' && finding.round === round && sameSeries(finding, scope, milestone, fix)));
  const evidence = store.evidenceState(ctx, scope === 'milestone' ? { milestone } : { final: true });
  const heavy = openCount.blocker + openCount.major;
  const verify = scope === 'milestone' ? `forgectl verify --milestone M${milestone}` : 'forgectl verify --final';
  const state = { round, max, open: openCount, fresh, lensesMissing, evidence, decision: 'CONTINUE', next: null, scope, milestone, fix };
  const before = eventsOf(ctx, 'review.checked')
    .filter((event) => event.data.round === round - 1 && sameSeries(event.data, scope, milestone, fix)).pop() || null;
  const valid = tally(inScope.filter((finding) => !['duplicate', 'refuted'].includes(finding.end) && finding.round === round && sameSeries(finding, scope, milestone, fix)));
  const newHeavy = scope === 'milestone' ? 0 : valid.blocker + valid.major;
  if (!last || lensesMissing.length > 0) state.decision = 'NONE';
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
  if (!decisionAnswered(ctx, decision)) throw fail('EDECISION', `${decision || 'D-nnn'} is not an answered decision in decisions.md.`);
  ctx.append('review.extended', { decision });
}

module.exports = {
  validate, validatePractices, add, verdict, close, list, open, practices, roundState, fingerprint, maxRounds, testSeen,
  report, recordRound, extend, decisionAnswered, practiceIds, deps,
  SEVERITIES, SOURCES, VERDICTS, ENDS,
};
