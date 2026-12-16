'use strict';
const fs = require('node:fs');
const path = require('node:path');
const approved = require('./approved');
const docdelta = require('./docdelta');
const jsonfile = require('./jsonfile');
const live = require('./live');
const plandoc = require('./plandoc');
const specdoc = require('./specdoc');
const state = require('./state');

const VERSION = 1;
const ID_FORM = /^D-\d{3}$/;
const REVERTABLE = ['spec.md', 'design.md', 'plan.md'];
const COVERED = /^(AC|AB|S|FL)-/;
const NEW_WORK = /^(AC|AB|S|FL|T)-/;
const MAX_TEXT = 1000;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function needFeature(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo || !ctx.feature.docsAbs) throw fail('ENOFEATURE', 'no forge feature on this branch');
  return ctx.feature;
}

function readOrNull(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    return null;
  }
}

function uniq(list) {
  return [...new Set(list)];
}

// #region Record

/** Path of change.json of the feature. */
function file(ctx) {
  return path.join(needFeature(ctx).dir, 'change.json');
}

/** The stored change record (open or closed), or null when there is none or the file is broken. */
function current(ctx) {
  if (!ctx || !ctx.feature) return null;
  try {
    const record = jsonfile.readJson(file(ctx));
    return record && typeof record === 'object' && !Array.isArray(record) ? record : null;
  } catch (err) {
    if (err.code === 'EDAMAGED') return null;
    throw err;
  }
}

/** True while a change is open. */
function isOpen(ctx) {
  const record = current(ctx);
  return Boolean(record) && record.state === 'open';
}

function save(ctx, record) {
  jsonfile.writeJsonAtomic(file(ctx), record);
  return record;
}

// #endregion

// #region Gates and documents

/** Names of every gate of the feature that the user approved, document gates first. */
function approvedGates(ctx) {
  const control = needFeature(ctx).control;
  const all = control.gates || {};
  const docs = state.gatesFor(control).filter((name) => all[name] && all[name].approved);
  const rest = Object.keys(all).filter((name) => all[name] && all[name].approved && !docs.includes(name));
  return docs.concat(rest.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })));
}

function docGates(ctx) {
  const control = ctx.feature.control;
  return state.gatesFor(control).filter((name) => control.gates[name] && control.gates[name].approved);
}

function splitKey(key) {
  const at = String(key).lastIndexOf('#');
  return at === -1 ? { rel: String(key), part: null } : { rel: String(key).slice(0, at), part: String(key).slice(at + 1) };
}

function shortName(ctx, rel) {
  const docs = ctx.feature.docsRel + '/';
  return rel.startsWith(docs) ? rel.slice(docs.length) : rel;
}

/** The live hash of every document key of the approved document gates: { key: hash | null }. */
function docHashes(ctx) {
  const control = needFeature(ctx).control;
  const out = {};
  for (const gate of docGates(ctx)) {
    for (const key of Object.keys(control.gates[gate].approved.hashes || {})) out[key] = live.hashKey(ctx.repo.top, key);
  }
  return out;
}

/** The documents that differ from their approved text: [{ gate, key, rel, part }]. */
function changedDocs(ctx) {
  const control = needFeature(ctx).control;
  const out = [];
  for (const gate of docGates(ctx)) {
    const hashes = control.gates[gate].approved.hashes || {};
    for (const key of Object.keys(hashes)) {
      if (live.hashKey(ctx.repo.top, key) !== hashes[key]) out.push(Object.assign({ gate, key }, splitKey(key)));
    }
  }
  return out;
}

/** Own state of the approved document gates against the files now: [{ gate, own }]. */
function gateStates(ctx) {
  const control = needFeature(ctx).control;
  return docGates(ctx).map((gate) => {
    const now = {};
    for (const key of Object.keys(control.gates[gate].approved.hashes || {})) now[key] = live.hashKey(ctx.repo.top, key);
    return { gate, own: state.ownOf(control, gate, now) };
  });
}

// #endregion

// #region Impact

function ruleFilter(part) {
  const m = /^rules:(.*)$/.exec(part || '');
  if (!m) return null;
  const ids = m[1].split(',').map((item) => item.trim()).filter(Boolean);
  return (id) => ids.some((rule) => id === rule || id.startsWith(rule + '.'));
}

function deltaOf(ctx, doc) {
  const before = approved.text(ctx, doc.gate, doc.rel);
  const now = readOrNull(path.join(ctx.repo.top, ...doc.rel.split('/')));
  if (before === null || now === null) return null;
  if (doc.part !== 'contract') {
    const d = docdelta.delta(before, now);
    const keep = ruleFilter(doc.part);
    if (keep) for (const key of ['added', 'changed', 'removed']) d[key] = d[key].filter(keep);
    return { delta: d, cards: [], sourceOnly: sourceOnly(before, now, d.changed) };
  }
  const cards = docdelta.delta(plandoc.split(before).tasks, plandoc.split(now).tasks);
  const d = docdelta.delta(plandoc.split(before).contract, plandoc.split(now).contract);
  const same = sameCoverage(ctx, before, now);
  d.editorial.push(...d.changed.filter(same));
  d.changed = d.changed.filter((id) => !same(id));
  return { delta: d, cards: uniq(cards.changed.concat(cards.added, cards.removed)) };
}

/** True for a coverage ID whose milestone and level are the same in both plans: a split or reworded row does not change the ID. */
function sameCoverage(ctx, before, now) {
  const tier = ctx.feature.control.tier === 'S' ? 'S' : 'M';
  const old = plandoc.coverage(before, [], { tier, known: [] }).map;
  const fresh = plandoc.coverage(now, [], { tier, known: [] }).map;
  return (id) => Boolean(old[id] && fresh[id]) && old[id].milestone === fresh[id].milestone && old[id].level === fresh[id].level;
}

function cardDelta(ctx) {
  const rel = ctx.feature.docsRel + '/plan.md';
  const before = approved.text(ctx, 'plan', rel);
  const now = readOrNull(path.join(ctx.repo.top, ...rel.split('/')));
  if (before === null || now === null) return [];
  const d = docdelta.delta(plandoc.split(before).tasks, plandoc.split(now).tasks);
  return uniq(d.changed.concat(d.added, d.removed));
}

/** The changed R- blocks whose only changed lines are "source:" lines: such a change does not reach the criteria of the R-. */
function sourceOnly(before, now, changed) {
  const strip = (text) => (text || '').split(/\r?\n/).filter((line) => !/^\s*source:/i.test(line)).join('\n');
  const old = docdelta.blocks(before).text;
  const fresh = docdelta.blocks(now).text;
  return changed.filter((id) => /^R-\d{3}$/.test(id) && strip(old.get(id)) === strip(fresh.get(id)));
}

function hitter(ids, quiet) {
  const set = new Set(ids);
  const still = new Set(quiet || []);
  const rules = new Set(ids.map((id) => /^(BR-\d{3})\.\d+$/.exec(id)).filter(Boolean).map((m) => m[1]));
  return (id) => {
    if (set.has(id) || rules.has(id)) return true;
    const ac = /^AC-(\d{3})\./.exec(id);
    return Boolean(ac) && set.has('R-' + ac[1]) && !still.has('R-' + ac[1]);
  };
}

function planText(ctx) {
  const name = ctx.feature.control.tier === 'S' ? 'spec.md' : 'plan.md';
  return readOrNull(path.join(ctx.feature.docsAbs, name)) || '';
}

function milestoneNumber(id) {
  const m = /^M(\d{1,2})$/.exec(String(id || ''));
  return m ? Number(m[1]) : null;
}

function taskRows(ctx, text, hit, anyId) {
  const control = ctx.feature.control;
  const small = control.tier === 'S';
  const out = [];
  for (const task of plandoc.parseTasks(text)) {
    const refs = task.covers.concat(task.design, task.rules);
    if (!(small ? anyId : refs.some(hit))) continue;
    const known = control.tasks[task.id];
    out.push({ id: task.id, state: known ? known.state : 'open', stale: Boolean(control.evidence.task[task.id]), milestone: task.milestone || null });
  }
  return out;
}

function milestonesHit(text, hit, tasks) {
  const out = [];
  for (const item of plandoc.parseMilestones(text)) {
    const ids = item.rows.flatMap((row) => row.ids);
    if (hit(item.id) || ids.some(hit) || tasks.some((task) => task.milestone === item.id)) out.push(item.id);
  }
  return out;
}

/**
 * Test files to rewrite: the tests of every affected task and of a task.red record that names a changed AC.
 * @remarks Read from the ledger, because a green task holds no frozen test any more. A file reopened after its record is left out.
 */
function frozenTests(ctx, tasks, hit) {
  const control = ctx.feature.control;
  const affected = new Set(tasks.map((task) => task.id));
  const found = new Set(tasks.flatMap((task) => Object.keys((control.tasks[task.id] && control.tasks[task.id].tests) || {})));
  let events = [];
  try {
    events = require('./store').events(ctx, { type: ['task.started', 'task.red', 'test.reopened'] });
  } catch (err) {
    events = [];
  }
  for (const event of events) {
    const d = event.data || {};
    if (event.type === 'test.reopened') {
      found.delete(d.file);
      continue;
    }
    const named = event.type === 'task.red' && Array.isArray(d.acs) && d.acs.some(hit);
    if (!named && !affected.has(d.task)) continue;
    for (const name of Object.keys(d.tests || {})) found.add(name);
  }
  return [...found].sort();
}

function rebuildList(tasks, milestones) {
  if (tasks.length === 0 && milestones.length === 0) return [];
  const out = ['verify.md'];
  for (const id of milestones) out.push(`test-guide.md#${id}`, `http/${id.toLowerCase()}.http`);
  return out;
}

/** The coverage rows of the approved plan.md: { id: row }, or null before the first plan approval. */
function plannedRows(ctx) {
  if (!docGates(ctx).includes('plan')) return null;
  return plandoc.coverage(approved.text(ctx, 'plan', ctx.feature.docsRel + '/plan.md') || '', [], { tier: 'M', known: [] }).map;
}

/** The flows without a row in the approved plan.md. The gate ui-flows hashes the whole ui folder, so there is no text to compare. */
function newFlows(ctx) {
  const rows = plannedRows(ctx);
  return rows === null ? [] : plandoc.provenIds(ctx).filter((id) => id.startsWith('FL-') && !rows[id]);
}

/**
 * The new IDs of the change that need a coverage row: { uncovered, unplanned }.
 * @remarks `uncovered`: no row in the plan text now. `unplanned`: no row in the approved plan.md, so gate plan must be approved again.
 * The IDs of earlier impact runs count too: after the spec approval they are no longer "added". Before the first plan approval nothing is unplanned.
 */
function newIds(ctx, added, covered) {
  const control = ctx.feature.control;
  const record = current(ctx);
  const earlier = record && record.state === 'open' && record.impact && Array.isArray(record.impact.uncovered) ? record.impact.uncovered : [];
  const named = uniq(added.concat(state.uncoveredIds(control, 'plan'), earlier)).filter((id) => COVERED.test(id));
  if (named.length === 0) return { uncovered: [], unplanned: [] };
  const alive = new Set(plandoc.provenIds(ctx));
  const ids = named.filter((id) => alive.has(id));
  const rows = plannedRows(ctx);
  return { uncovered: ids.filter((id) => !covered[id]), unplanned: rows === null ? [] : ids.filter((id) => !rows[id]) };
}

/**
 * The impact of the edits made after the approvals (it writes nothing):
 * { docs, gates, changed, added, removed, editorial, cards, tasks: [{ id, state, stale }], uncovered, unplanned, contract, frozenTests, milestones, rebuild }.
 * @remarks `contract` is true when the contract part of plan.md changed. An added ID without a coverage row in the approved plan.md puts gate plan in `gates`: see newIds.
 */
function compute(ctx) {
  const control = needFeature(ctx).control;
  const docs = changedDocs(ctx);
  const ids = { changed: [], added: [], removed: [] };
  let editorial = 0;
  let cards = [];
  let quiet = [];
  for (const doc of docs) {
    const found = deltaOf(ctx, doc);
    if (!found) continue;
    for (const key of Object.keys(ids)) ids[key].push(...found.delta[key]);
    editorial += found.delta.editorial.length + found.delta.blocks.length;
    cards = cards.concat(found.cards);
    quiet = quiet.concat(found.sourceOnly || []);
  }
  if (control.tier !== 'S' && !docs.some((doc) => doc.part === 'contract')) cards = cardDelta(ctx);
  if (docs.some((doc) => doc.gate === 'ui-flows')) ids.added.push(...newFlows(ctx));
  const affected = uniq(ids.changed.concat(ids.removed));
  const hit = hitter(affected, quiet);
  const text = planText(ctx);
  const tasks = taskRows(ctx, text, hit, affected.length > 0);
  const covered = plandoc.coverage(text, [], { tier: control.tier === 'S' ? 'S' : 'M', known: [] }).map;
  const milestones = control.tier === 'S' ? [] : milestonesHit(text, hit, tasks);
  const { uncovered, unplanned } = newIds(ctx, uniq(ids.added), covered);
  const needsPlan = (gate) => gate === 'plan' && unplanned.length > 0;
  return {
    docs: uniq(docs.map((doc) => shortName(ctx, doc.rel))),
    gates: state.gatesFor(control).filter((gate) => docs.some((doc) => doc.gate === gate) || needsPlan(gate)),
    changed: uniq(ids.changed),
    added: uniq(ids.added),
    removed: uniq(ids.removed),
    editorial,
    cards: uniq(cards),
    tasks: tasks.map((task) => ({ id: task.id, state: task.state, stale: task.stale })),
    uncovered,
    unplanned,
    contract: docs.some((doc) => doc.part === 'contract'),
    frozenTests: frozenTests(ctx, tasks, hit),
    milestones,
    rebuild: rebuildList(tasks, milestones),
  };
}

/**
 * The new IDs of a document edited with no /forge:change that have no coverage row in the approved plan.md, for the approval of its gate.
 * @remarks null when the question does not apply: an open change answers it with its impact run, and before the first plan approval the plan lint does.
 */
function addedByHand(ctx, gate) {
  const control = needFeature(ctx).control;
  if (control.change || gate === 'plan' || !docGates(ctx).includes(gate) || !docGates(ctx).includes('plan')) return null;
  return compute(ctx).unplanned;
}

/**
 * The evidence that the impact makes out of date: { tasks, milestones, final }.
 * @remarks The final evidence is also out of date when the change adds a proven ID or a task, or edits the contract part of plan.md:
 * the final run did not test them.
 */
function staleScope(ctx, impact) {
  const evidence = ctx.feature.control.evidence;
  const tasks = impact.tasks.filter((task) => evidence.task[task.id]).map((task) => task.id);
  const milestones = impact.milestones.map(milestoneNumber).filter((n) => n !== null && evidence.milestone[String(n)]);
  const grows = impact.added.some((id) => NEW_WORK.test(id)) || Boolean(impact.contract);
  const final = Boolean(evidence.final) && (impact.tasks.length > 0 || impact.milestones.length > 0 || grows);
  return { tasks, milestones, final };
}

/** The affected tasks that are red with a frozen test: their red run is older than the change, so the test must be reopened. */
function redScope(ctx, impact) {
  const tasks = ctx.feature.control.tasks || {};
  return impact.tasks.filter((task) => tasks[task.id] && tasks[task.id].state === 'red' && Object.keys(tasks[task.id].tests || {}).length > 0).map((task) => task.id);
}

function close(ctx, record, reason) {
  ctx.append('change.closed', { id: record.id, reason });
  return save(ctx, Object.assign({}, record, { state: 'closed', closedAt: ctx.now().toISOString(), reason }));
}

/**
 * Run the impact analysis of the open change and store it: { change, impact, empty, staled: { tasks, milestones, final } }.
 * Evidence of an affected task or milestone is marked stale once. An empty change is closed. Throws ECHANGE_NONE.
 */
function assess(ctx) {
  const record = current(ctx);
  if (!record || record.state !== 'open') throw fail('ECHANGE_NONE', 'No change is open. The user starts one with /forge:change <text>.');
  const impact = compute(ctx);
  const staled = staleScope(ctx, impact);
  const red = redScope(ctx, impact);
  if (impact.docs.length === 0 && impact.unplanned.length === 0) {
    return { change: close(ctx, Object.assign({}, record, { impact, docHashes: docHashes(ctx), computedAt: ctx.now().toISOString() }), 'empty'), impact, empty: true, staled };
  }
  if (staled.tasks.length > 0 || staled.milestones.length > 0 || staled.final) {
    const data = { tasks: staled.tasks, milestones: staled.milestones, reason: 'change ' + record.id };
    if (staled.final) data.final = true;
    ctx.append('evidence.staled', data);
  }
  ctx.append('change.assessed', Object.assign({
    id: record.id, gates: impact.gates, changed: impact.changed, added: impact.added, removed: impact.removed,
    staleTasks: staled.tasks, staleMilestones: staled.milestones.map((n) => 'M' + n), redTasks: red,
  }, impact.unplanned.length > 0 ? { uncovered: impact.unplanned } : {}));
  if (typeof ctx.reload === 'function') ctx.reload();
  const next = Object.assign({}, record, { impact, docHashes: docHashes(ctx), computedAt: ctx.now().toISOString() });
  return { change: save(ctx, next), impact, empty: false, staled };
}

/**
 * Is the impact analysis of the open change up to date: { ok, msg }.
 * @remarks Every gate module calls it first in its lints, so a stale mark cannot be skipped.
 */
function isFresh(ctx) {
  const record = current(ctx);
  if (!record || record.state !== 'open') return { ok: true, msg: null };
  if (!record.computedAt || !record.docHashes) return { ok: false, msg: `Change ${record.id} is open and has no impact run. Run forgectl change impact.` };
  const now = docHashes(ctx);
  const keys = uniq(Object.keys(now).concat(Object.keys(record.docHashes)));
  if (keys.every((key) => now[key] === record.docHashes[key])) return { ok: true, msg: null };
  return { ok: false, msg: `Change ${record.id} is open and documents changed after the last impact run. Run forgectl change impact.` };
}

// #endregion

// #region Open, status, revert

function decisionRow(ctx, id) {
  return specdoc.loadDocs(ctx).decisions.items.find((item) => item.id === id) || null;
}

function typedText(ctx, row) {
  let draft = null;
  try {
    draft = require('./drafts').take(ctx.personal, ctx.sessionId, 'change');
  } catch (err) {
    draft = null;
  }
  const text = draft && draft.text ? draft.text : (row.q || '');
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
}

/**
 * Open a change for a decision row that the user asked for: the stored record.
 * Throws ECHANGE_ID, ECHANGE_NOTHING, ECHANGE_OPEN, ECHANGE_ROW.
 * @remarks A done feature is reopened first (feature.reopened): code locks again and the change ends with a new /forge:approve finish.
 */
function open(ctx, id) {
  needFeature(ctx);
  if (!ID_FORM.test(String(id || ''))) throw fail('ECHANGE_ID', 'The change needs the ID of its decision row: forgectl change open D-nnn.');
  if (docGates(ctx).length === 0) throw fail('ECHANGE_NOTHING', 'Nothing is approved yet. Edit the document and propose it. No change record is needed.');
  const old = current(ctx);
  if (old && old.state === 'open') throw fail('ECHANGE_OPEN', `Change ${old.id} is still open. Finish it first: forgectl change status.`);
  const row = decisionRow(ctx, id);
  if (!row || row.origin !== 'change' || row.state === 'withdrawn') {
    throw fail('ECHANGE_ROW', `${id} is not a row of the decisions log with the origin "change". Add the row with the user's words first.`);
  }
  const gates = approvedGates(ctx);
  const text = typedText(ctx, row);
  if (needFeature(ctx).control.state === 'done') require('./store').setState(ctx, 'reopened', { reason: 'change ' + id });
  ctx.append('change.requested', { text, id, approved: gates });
  if (typeof ctx.reload === 'function') ctx.reload();
  return save(ctx, { v: VERSION, id, state: 'open', text, openedAt: ctx.now().toISOString(), approvedAtOpen: gates, docHashes: null, computedAt: null, impact: null });
}

/** The added IDs of the impact run that still have no coverage row in plan.md, when gate plan is approved. An impact run of forge 1.1.0 has no mark in the control record. */
function stillUncovered(ctx, record) {
  const list = (record.impact && Array.isArray(record.impact.uncovered)) ? record.impact.uncovered : [];
  if (list.length === 0 || !docGates(ctx).includes('plan')) return [];
  const covered = plandoc.coverage(planText(ctx), [], { tier: 'M', known: [] }).map;
  return list.filter((id) => !covered[id]);
}

/**
 * The state of the change: { change, open, waiting: [{ gate, own }], fresh, closedNow }.
 * @remarks An added ID without a coverage row in the approved plan.md keeps gate plan in `waiting` (own 'uncovered') and code locked.
 * An open change is closed here, once, when its impact run is fresh and every approved document gate holds its approved text again.
 */
function status(ctx) {
  const record = current(ctx);
  const waiting = ctx && ctx.feature ? gateStates(ctx).filter((item) => item.own !== 'approved') : [];
  if (!record || record.state !== 'open') return { change: record, open: false, waiting, fresh: { ok: true, msg: null }, closedNow: false };
  if (stillUncovered(ctx, record).length > 0 && !waiting.some((item) => item.gate === 'plan')) waiting.push({ gate: 'plan', own: 'uncovered' });
  const fresh = isFresh(ctx);
  if (!record.computedAt || !fresh.ok || waiting.length > 0) return { change: record, open: true, waiting, fresh, closedNow: false };
  return { change: close(ctx, record, 'approved'), open: false, waiting, fresh, closedNow: true };
}

function revertTarget(ctx, name) {
  const feature = needFeature(ctx);
  const base = String(name || '').replace(/\\/g, '/').split('/').pop();
  if (!REVERTABLE.includes(base)) throw fail('ECHANGE_FILE', 'Only spec.md, design.md and plan.md can be reverted.');
  return { base, rel: `${feature.docsRel}/${base}` };
}

/**
 * The line index of the tasks marker of a plan text, or -1.
 * @remarks A marker line with extra spaces counts too: revert writes the exact marker back and keeps the cards below it.
 */
function markerAt(text) {
  const lines = text.split(/\r?\n/);
  const exact = lines.indexOf(plandoc.MARKER);
  return exact !== -1 ? exact : lines.findIndex((line) => line.trim() === plandoc.MARKER);
}

/**
 * Write the approved text back to a document: { file, gate, part }. plan.md: only the contract part, the task cards stay.
 * Throws ECHANGE_FILE, ECHANGE_NOCOPY.
 */
function revert(ctx, name) {
  const { base, rel } = revertTarget(ctx, name);
  const found = approved.textOf(ctx, rel);
  if (!found) throw fail('ECHANGE_NOCOPY', `No approved copy of ${base}.`);
  const target = path.join(ctx.repo.top, ...rel.split('/'));
  let text = found.text;
  let part = 'whole';
  const now = readOrNull(target);
  const at = base === 'plan.md' && found.gate === 'plan' && now !== null ? markerAt(now) : -1;
  if (at !== -1) {
    const eol = /\r\n/.test(now) ? '\r\n' : '\n';
    const lines = now.split(/\r?\n/);
    const kept = plandoc.split(found.text).contract.replace(/\r?\n$/, '').split(/\r?\n/);
    text = kept.concat([plandoc.MARKER], lines.slice(at + 1)).join(eol);
    part = 'contract';
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, text);
  ctx.append('change.reverted', { file: base });
  if (typeof ctx.reload === 'function') ctx.reload();
  return { file: base, gate: found.gate, part };
}

// #endregion

module.exports = { VERSION, file, current, isOpen, isFresh, approvedGates, docHashes, changedDocs, gateStates, compute, addedByHand, assess, open, status, revert };
