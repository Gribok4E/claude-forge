'use strict';
const fs = require('node:fs');
const path = require('node:path');
const approved = require('./approved');
const hash = require('./hash');
const jsonfile = require('./jsonfile');
const live = require('./live');
const specdoc = require('./specdoc');

const SOURCE = /^(domain|code|ticket|pages?|external:[a-z0-9-]{2,30})$/;
const UNAVAILABLE = ['no-tool', 'no-key', 'no-access', 'attachment', 'outside-repo'];
const WINDOW = 20;
const MIN_VISIBLE = 3;
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function sourceId(name) {
  return name === 'page' ? 'pages' : name;
}

function parseEntry(text) {
  let m;
  if ((m = /^code (.+):(\d+) (agrees|conflicts)$/.exec(text))) {
    return { source: 'code', ref: `${m[1].trim().replace(/\\/g, '/')}:${Number(m[2])}`, says: m[3], detail: null };
  }
  if ((m = /^domain (BR-\d{3}) (agrees|conflicts)$/.exec(text))) return { source: 'domain', ref: m[1], says: m[2], detail: null };
  if ((m = /^ticket (\S+) (.+) (\d{4}-\d{2}-\d{2}) (agrees|conflicts)$/.exec(text))) {
    return { source: 'ticket', ref: `${m[1]} ${m[2].trim()} ${m[3]}`, says: m[4], detail: null };
  }
  if ((m = /^page (\S+) (v\d+) (agrees|conflicts)$/.exec(text))) return { source: 'pages', ref: `${m[1]} ${m[2]}`, says: m[3], detail: null };
  if ((m = /^(\S+) none \((.+)\)$/.exec(text)) && SOURCE.test(m[1])) return { source: sourceId(m[1]), ref: null, says: 'none', detail: m[2] };
  if ((m = /^(\S+) unavailable \((.+)\)$/.exec(text)) && SOURCE.test(m[1]) && UNAVAILABLE.includes(m[2])) {
    return { source: sourceId(m[1]), ref: null, says: 'unavailable', detail: m[2] };
  }
  return null;
}

/** Parse the text of a "checked:" line: { entries: [{ source, ref, says, detail }], bad: [text] }. */
function parseChecked(line) {
  const out = { entries: [], bad: [] };
  const text = String(line || '').trim().replace(/^checked:\s*/, '');
  for (const part of text.split(';').map((item) => item.trim()).filter(Boolean)) {
    const entry = parseEntry(part);
    if (entry) out.entries.push(entry);
    else out.bad.push(part);
  }
  return out;
}

const FORMS = {
  code: 'code <path>:<line> agrees (or conflicts)',
  domain: 'domain BR-nnn agrees (or conflicts)',
  ticket: 'ticket <key> <part> <YYYY-MM-DD> agrees (or conflicts)',
  page: 'page <id> v<n> agrees (or conflicts)',
};

/** The forms that parseChecked accepts for the source of an entry that cannot be read. */
function allowedForms(text) {
  const word = text.split(/\s/)[0];
  if (!SOURCE.test(word)) return 'Start with the source: domain, code, ticket, page or external:<name>';
  const form = FORMS[word === 'pages' ? 'page' : word];
  return 'Allowed: ' + [form, `${word} none (<words searched>)`, `${word} unavailable (${/unavailable/.test(text) ? UNAVAILABLE.join('|') : 'no-access'})`].filter(Boolean).join('; ');
}

function keyOf(source, ref) {
  return `${source}|${ref}`;
}

function result(state, reason, notChecked) {
  return { state, reason, notChecked: notChecked || [] };
}

/** The check state of one decision: { state: 'verified'|'conflict'|'unverified'|'n/a', reason, notChecked }. First matching rule wins. */
function computeCheck(item, requiredSources, snapshots) {
  if (!item || item.kind !== 'rule') return result('n/a', 'not a rule decision');
  const snaps = new Map((snapshots || []).map((snap) => [keyOf(snap.source, snap.ref), snap]));
  const stateOf = (entry) => (snaps.get(keyOf(entry.source, entry.ref)) || {}).state;
  const entries = parseChecked(item.checked || '').entries.filter((entry) => stateOf(entry) !== 'bad');
  const resolved = item.resolved || '';
  const open = entries.find((entry) => entry.says === 'conflicts' && !resolved.includes(`${entry.source} ${entry.ref}`));
  if (open) return result('conflict', `${open.source} ${open.ref} says something else`);
  const stale = entries.find((entry) => stateOf(entry) === 'stale');
  if (stale) return result('unverified', `stale cite ${stale.ref}`);
  const required = Array.isArray(requiredSources) ? requiredSources : ['domain'];
  const missing = required.filter((source) => !entries.some((entry) => entry.source === source));
  const unavailable = entries.filter((entry) => entry.says === 'unavailable');
  const notChecked = [...new Set(missing.concat(unavailable.map((entry) => entry.source)))];
  if (unavailable.length > 0 && missing.length === 0) return result('unverified', `${unavailable[0].source} unavailable (${unavailable[0].detail})`, notChecked);
  if (notChecked.length > 0) return result('unverified', `no checked entry for ${missing.join(', ')}`, notChecked);
  if (!entries.some((entry) => entry.says === 'agrees') && !required.some((source) => source !== 'domain')) {
    return result('unverified', 'user is the only source');
  }
  return result('verified', 'every source was read');
}

/**
 * What to do before the text "check:" is changed, or null when the computed state is final.
 * <remarks>A missing, unreadable or stale entry makes the state "unverified" only until the entry is repaired. The state after the repair is named when every answer of the source but a conflict gives the same one.</remarks>
 */
function repairHint(item, required, snaps, check) {
  if (check.state !== 'unverified') return null;
  if (check.reason.startsWith('stale cite')) return `Repair the ${check.reason} first, then run forgectl cite again: the state changes.`;
  const entries = parseChecked(item.checked || '').entries;
  const missing = required.filter((source) => !entries.some((entry) => entry.source === source));
  if (missing.length === 0) return null;
  const after = computeCheck(Object.assign({}, item, { checked: [item.checked || ''].concat(missing.map((source) => `${source} none (x)`)).join('; ') }), required, snaps);
  if (after.state !== 'verified' && after.reason !== 'user is the only source') return null;
  const when = after.state === 'verified' ? '' : ' when a source agrees';
  return `Add a readable "checked:" entry for ${missing.join(', ')}, then write "check: verified"${when}. Else write "check: unverified".`;
}

function citesFile(ctx) {
  return path.join(ctx.feature.dir, 'cites.jsonl');
}

/** The stored quote snapshots, newest per decision, source and reference: [{ d, source, ref, says, text?, state, ... }]. */
function readSnapshots(ctx) {
  let text;
  try {
    text = fs.readFileSync(citesFile(ctx), 'utf8');
  } catch (err) {
    return [];
  }
  const newest = new Map();
  for (const line of hash.normalize(text).split('\n')) {
    if (line.trim() === '') continue;
    try {
      const snap = JSON.parse(line);
      if (snap && typeof snap.d === 'string') newest.set(`${snap.d}|${keyOf(snap.source, snap.ref)}`, snap);
    } catch (err) {
      continue;
    }
  }
  return [...newest.values()];
}

function fault(code, id, msg) {
  return { code, id, msg, level: 'error' };
}

function readCodeLine(top, ref) {
  const at = ref.lastIndexOf(':');
  const rel = ref.slice(0, at);
  const lineNo = Number(ref.slice(at + 1));
  const file = path.resolve(top, ...rel.split('/'));
  const back = path.relative(path.resolve(top), file);
  if (back === '' || back.startsWith('..') || path.isAbsolute(back)) return { error: 'C02', why: 'the path is outside the repository' };
  let content;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { error: 'C02', why: 'the path is not a file' };
    if (stat.size > MAX_FILE_BYTES) return { error: 'C02', why: 'the file is too large to quote' };
    content = fs.readFileSync(file);
  } catch (err) {
    return { error: 'C02', why: 'the file does not exist' };
  }
  if (content.includes(0)) return { error: 'C02', why: 'the file is not a text file' };
  const lines = hash.normalize(content).split('\n').map((line) => line.trim());
  return { lines, lineNo, text: lines[lineNo - 1] === undefined ? '' : lines[lineNo - 1] };
}

function visible(text) {
  return text.replace(/\s/g, '').length;
}

function findNear(lines, lineNo, text) {
  for (let step = 1; step <= WINDOW; step += 1) {
    for (const at of [lineNo - step, lineNo + step]) if (at >= 1 && lines[at - 1] === text) return at;
  }
  return null;
}

function approvedItems(ctx, docs) {
  if (!docs.rel) return new Map();
  const rel = docs.decisionsIn === 'spec' ? docs.rel.spec : docs.rel.decisions;
  let text;
  try {
    text = approved.text(ctx, 'spec', rel);
  } catch (err) {
    return new Map();
  }
  if (typeof text !== 'string') return new Map();
  const part = docs.decisionsIn === 'spec' ? specdoc.parseSpec(text).decisionsText : text;
  if (typeof part !== 'string') return new Map();
  return new Map(specdoc.parseDecisions(part).items.filter((one) => one.id).map((one) => [one.id, one]));
}

/**
 * True when the spec gate approved this decision with the same text.
 * @remarks The build may change a cited line on purpose. Such a cite is not stale: the decision was checked and approved before the change.
 */
function approvedAsIs(job, item) {
  if (job.approved === null) job.approved = approvedItems(job.ctx, job.docs);
  const old = job.approved.get(item.id);
  return Boolean(old) && old.state === item.state && old.checked === item.checked && old.q === item.q && JSON.stringify(old.f) === JSON.stringify(item.f);
}

function checkCode(job, item, entry, stored) {
  const read = readCodeLine(job.top, entry.ref);
  const rel = entry.ref.slice(0, entry.ref.lastIndexOf(':'));
  if (read.error) {
    job.problems.push(fault('C02', item.id, `${item.id}: code cite ${entry.ref}: ${read.why}`));
    return { state: 'bad' };
  }
  const base = { d: item.id, source: 'code', ref: entry.ref, says: entry.says };
  if (!stored || job.renew.has(item.id)) {
    if (visible(read.text) < MIN_VISIBLE) {
      job.problems.push(fault('C01', item.id, `${item.id}: code cite ${entry.ref} points at an empty line or a line with fewer than ${MIN_VISIBLE} visible characters`));
      return { state: 'bad' };
    }
    return Object.assign(base, { text: read.text, textHash: hash.docHash(read.text), commit: job.commit, at: job.at, state: 'ok', fresh: true });
  }
  if (read.text === stored.text) return Object.assign({}, stored, { says: entry.says, state: 'ok', fresh: stored.state !== 'ok' || stored.says !== entry.says, at: job.at });
  const newLine = findNear(read.lines, read.lineNo, stored.text);
  if (newLine !== null) {
    job.notes.push(`${item.id} moved: update ${job.place} to ${rel}:${newLine}`);
    return Object.assign({}, stored, { says: entry.says, state: 'moved', newLine, at: job.at, fresh: stored.state !== 'moved' || stored.newLine !== newLine });
  }
  if (approvedAsIs(job, item)) {
    job.notes.push(`${item.id}: code cite ${entry.ref} changed after the spec approval; the approved check stays`);
    return Object.assign({}, stored, { says: entry.says, state: 'ok', afterApproval: true, at: job.at, fresh: stored.state !== 'ok' || stored.says !== entry.says });
  }
  job.problems.push(fault('L26', item.id, `${item.id}: code cite ${entry.ref} is stale (the quoted line is gone). Read the code again, then cite the new line or run forgectl cite --renew ${item.id}.`));
  return Object.assign({}, stored, { says: entry.says, state: 'stale', at: job.at, fresh: stored.state !== 'stale' });
}

function checkEntry(job, item, entry, stored) {
  if (entry.says === 'none' || entry.says === 'unavailable') return null;
  if (entry.source === 'code') return checkCode(job, item, entry, stored);
  const base = { d: item.id, source: entry.source, ref: entry.ref, says: entry.says, at: job.at, state: 'ok' };
  if (entry.source === 'domain') {
    if (!job.ruleIds.has(entry.ref)) {
      job.problems.push(fault('C04', item.id, `${item.id}: domain cite ${entry.ref} does not exist in the domain file`));
      return { state: 'bad' };
    }
    return Object.assign(base, { fresh: !stored || stored.says !== entry.says });
  }
  job.modelRead.add(entry.ref);
  return Object.assign(base, { checkable: false, fresh: !stored || stored.says !== entry.says });
}

function defaultSources(control) {
  const out = ['domain'];
  if (control.repoType === 'existing') out.push('code');
  if (control.ticket) out.push('ticket');
  return out;
}

/** The sources every rule decision of the feature must be checked against. */
function requiredSources(ctx) {
  const control = ctx.feature.control;
  const stored = control.extra && Array.isArray(control.extra.sources) ? control.extra.sources.filter((item) => typeof item === 'string') : null;
  return stored && stored.length > 0 ? stored : defaultSources(control);
}

function runAll(ctx, docs, options) {
  if (!ctx || !ctx.feature || !ctx.repo) throw Object.assign(new Error('no forge feature on this branch'), { code: 'ENOFEATURE' });
  const required = requiredSources(ctx);
  const stored = new Map(readSnapshots(ctx).map((snap) => [`${snap.d}|${keyOf(snap.source, snap.ref)}`, snap]));
  const job = {
    top: ctx.repo.top, at: ctx.now().toISOString(), commit: live.head(ctx.repo), renew: new Set(options.renew || []),
    ruleIds: new Set(docs.domain.rules.map((rule) => rule.id)), problems: [],
    ctx, docs, approved: null,
    place: docs.decisionsIn === 'spec' ? 'the part "Decisions" of spec.md' : 'decisions.md', notes: [], modelRead: new Set(),
  };
  const out = { computed: {}, reasons: {}, hints: {}, problems: job.problems, notes: job.notes, notChecked: [], modelRead: [], counts: { rules: 0, verified: 0, unverified: 0, conflict: 0, stale: 0 } };
  const notChecked = new Map();
  const fresh = [];
  for (const item of docs.decisions.items) {
    if (!item.id || !/^D-/.test(item.id) || item.state === 'withdrawn') continue;
    const parsed = parseChecked(item.checked || '');
    for (const bad of parsed.bad) job.problems.push(fault('C05', item.id, `${item.id}: the checked entry "${bad.slice(0, 80)}" cannot be read. ${allowedForms(bad)}`));
    const snaps = [];
    for (const entry of parsed.entries) {
      const snap = checkEntry(job, item, entry, stored.get(`${item.id}|${keyOf(entry.source, entry.ref)}`));
      if (!snap) continue;
      snaps.push(Object.assign({ source: entry.source, ref: entry.ref }, snap));
      if (snap.fresh) fresh.push(snap);
      if (snap.state === 'stale') out.counts.stale += 1;
    }
    if (item.kind !== 'rule') continue;
    const check = computeCheck(item, required, snaps);
    out.computed[item.id] = check.state;
    out.reasons[item.id] = check.reason;
    out.hints[item.id] = repairHint(item, required, snaps, check);
    out.counts.rules += 1;
    out.counts[check.state] += 1;
    for (const source of check.notChecked) notChecked.set(source, (notChecked.get(source) || 0) + 1);
    if (item.state === 'decided' && item.f.check !== check.state) {
      job.problems.push(fault('C03', item.id, `${item.id}: ${job.place} says "check: ${item.f.check || ''}", ${out.hints[item.id] ? `not proven yet. ${out.hints[item.id]}` : `computed "${check.state}". Change the text.`}`));
    }
  }
  out.notChecked = [...notChecked].map(([source, count]) => ({ source, count }));
  out.modelRead = [...job.modelRead];
  if (options.write) {
    for (const snap of fresh) {
      const line = Object.assign({}, snap);
      delete line.fresh;
      jsonfile.appendLine(citesFile(ctx), JSON.stringify(line));
    }
  }
  return out;
}

/** Verify every "checked:" line, store new quote snapshots in cites.jsonl and compute the check states. options.renew: decision ids to quote again. */
function syncCites(ctx, docs, options) {
  return runAll(ctx, docs || specdoc.loadDocs(ctx), { write: true, renew: (options && options.renew) || [] });
}

/** As syncCites, but it writes nothing. */
function computeAll(ctx, docs) {
  return runAll(ctx, docs || specdoc.loadDocs(ctx), { write: false, renew: [] });
}

module.exports = { parseChecked, computeCheck, syncCites, computeAll, readSnapshots, requiredSources, UNAVAILABLE };
