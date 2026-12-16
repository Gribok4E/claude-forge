'use strict';
const fs = require('node:fs');
const path = require('node:path');
const live = require('../lib/live');
const state = require('../lib/state');
const decisions = require('../lib/decisions');
const gates = require('../commands/propose').lib;

const ALL_GATES = 'spec, ui-kit, ui-flows, design, plan, m<N>, finish, product, adopt';
const EXAMPLE = '/forge:approve <gate> <id>';
const REGISTRY_DAMAGED = 'the forge registry of this repository is damaged. Nothing changed. Claude runs: forgectl doctor --repair';
const AMBIGUOUS = 'more than one forge feature fits this branch. Nothing changed. Run /forge:doctor.';
const damaged = (feature) => `the forge record of feature ${feature} is damaged. Nothing changed. Claude runs: forgectl propose adopt ${feature}, then you type /forge:approve adopt.`;
const MAX_DOC_LINES = 5;
const MAX_DECISION_LINES = 8;
const ID_WORD = /^[0-9a-f]{6}$/i;
const DECISION_WORD = /^D-\d{3}$/i;

function refusal(code, text, gate) {
  return { ok: false, code, text, gate: gate || undefined };
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function usage(list) {
  return `usage: /forge:approve <gate> <id>, or /forge:approve <D-nnn> <id> for a decision. Gates: ${list || 'none'}`;
}

function precheck(args) {
  if (args.length === 0) return refusal('T00', usage(ALL_GATES));
  if (args.length > 2 || (args.length === 2 && !ID_WORD.test(String(args[1])))) return refusal('T10', `takes only names and IDs. Example: ${EXAMPLE}`);
  return gates.parseGate(args[0]) || DECISION_WORD.test(String(args[0])) ? null : refusal('T00', usage(ALL_GATES));
}

function loaders(ctx, info) {
  return {
    gate: info && typeof info.load === 'function' ? info.load : (kind) => gates.loadGate(ctx.pluginRoot, kind),
    lib: info && typeof info.loadLib === 'function' ? info.loadLib : (name) => gates.optionalLib(ctx, name),
  };
}

function changedKey(top, recorded, current) {
  return Object.keys(recorded || {}).find((key) => (current ? current[key] : live.hashKey(top, key)) !== recorded[key]);
}

/** Minute of an ISO time or a Date, cut and not rounded, as verify.md prints it. */
function stamp(when) {
  const iso = when instanceof Date ? when.toISOString() : String(when);
  return iso.slice(0, 16).replace('T', ' ') + ' UTC';
}

/** Time of the approval event in the ledger, so the typed line and verify.md show the same minute. */
function eventTime(ctx, seq) {
  try {
    const event = require('../lib/store').lastEvent(ctx, 'gate.approved', (item) => item.seq === seq);
    return event && typeof event.t === 'string' && event.t !== '' ? event.t : ctx.now();
  } catch (err) {
    return ctx.now();
  }
}

function docLines(hashes) {
  const keys = Object.keys(hashes || {});
  const rows = keys.slice(0, MAX_DOC_LINES).map((key) => `${gates.pathOfKey(key)}  ${gates.short(hashes[key])}`);
  if (keys.length > MAX_DOC_LINES) rows.push(`and ${keys.length - MAX_DOC_LINES} more documents`);
  return rows;
}

function lockedLine(ctx) {
  const control = ctx.feature.control;
  if (control.state === 'done') return 'The feature is done. Next: forgectl next';
  const hashes = live.hashesFor(ctx.repo.top, control);
  const open = state.gatesFor(control).filter((name) => state.ownOf(control, name, hashes[name]) !== 'approved');
  return (open.length > 0 ? `Still locked: ${open.join(', ')}.` : 'Code is open.') + ' Next: forgectl next';
}

function hasFiles(dir) {
  try {
    return fs.readdirSync(dir).length > 0;
  } catch (err) {
    return false;
  }
}

function saveApproved(ctx, gateName, hashes) {
  const from = gates.presentedDir(ctx, gateName);
  const to = gates.approvedDir(ctx, gateName);
  if (!hasFiles(from)) return gates.copyInto(ctx.repo.top, Object.keys(hashes).map(gates.pathOfKey), to);
  fs.rmSync(to, { recursive: true, force: true, maxRetries: 3 });
  fs.mkdirSync(path.dirname(to), { recursive: true, mode: 0o700 });
  return fs.cpSync(from, to, { recursive: true });
}

function after(notes, what, fn) {
  try {
    return fn();
  } catch (err) {
    notes.push(`check: ${what} failed (${oneLine(err.message)}). The approval is saved.`);
    return undefined;
  }
}

async function canApprove(mod, ctx) {
  if (typeof mod.canApprove !== 'function') return { ok: true };
  const result = (await mod.canApprove(ctx)) || {};
  return { ok: Boolean(result.ok), reason: oneLine(result.reason || 'the gate cannot be approved now.'), extras: result.extras };
}

function evidenceRefusal(ctx, gate) {
  if (gate.kind !== 'milestone' && gate.kind !== 'finish') return null;
  const store = require('../lib/store');
  const final = gate.kind === 'finish';
  if (store.evidenceState(ctx, final ? { final: true } : { milestone: gate.n }) === 'fresh') return null;
  return `no green verify record for the current code. Claude runs: forgectl verify --${final ? 'final' : 'milestone'}`;
}

function withExtras(data, extras) {
  if (extras === null || typeof extras !== 'object' || Array.isArray(extras)) return data;
  data.extras = extras;
  if (data.gate === 'spec' && typeof extras.ui === 'boolean') data.ui = extras.ui;
  if (data.gate === 'plan' && Number.isInteger(extras.milestones)) data.milestones = extras.milestones;
  if (Array.isArray(extras.weakenedKeys)) data.weakenedKeys = extras.weakenedKeys;
  return data;
}

/**
 * Add the weakened keys that the proposal showed to the user (gate.proposed.weakenedKeys) to the approval.
 * <remarks>The ledger is not protected: only keys that are still open now (propose.openWeakened) count. A key written by hand is dropped.</remarks>
 */
function withShownWeakened(ctx, data, shown) {
  const open = new Set(gates.openWeakened(ctx).map((item) => item.key));
  const list = shown && shown.data && Array.isArray(shown.data.weakenedKeys) ? shown.data.weakenedKeys.filter((key) => typeof key === 'string' && open.has(key)) : [];
  if (list.length === 0) return data;
  data.weakenedKeys = [...new Set((Array.isArray(data.weakenedKeys) ? data.weakenedKeys : []).concat(list))];
  return data;
}

/** The earlier gate approved after the proposal (seq) was made, or null. Such a proposal was checked against old text. */
function approvedAfter(ctx, gate, seq) {
  const control = ctx.feature.control;
  const docGates = state.gatesFor(control);
  const names = docGates.slice(0, docGates.includes(gate.name) ? docGates.indexOf(gate.name) : docGates.length);
  const last = gate.kind === 'milestone' ? gate.n - 1 : gate.kind === 'finish' && Number.isInteger(control.milestones) ? control.milestones : 0;
  for (let k = 1; k <= last; k += 1) names.push('m' + k);
  return names.find((name) => {
    const approved = control.gates[name] && control.gates[name].approved;
    return Boolean(approved) && Number.isInteger(approved.seq) && Number.isInteger(seq) && approved.seq > seq;
  }) || null;
}

function stateRefusal(ctx, gate) {
  const record = ctx.feature.control.gates[gate.name] || { approved: null, proposed: null };
  const current = ctx.live.hashes()[gate.name] || {};
  const isDoc = state.gatesFor(ctx.feature.control).includes(gate.name);
  const already = isDoc ? state.ownOf(ctx.feature.control, gate.name, current) === 'approved' : Boolean(record.approved) && !record.proposed;
  if (already) return refusal('T09', `gate ${gate.name} is already approved for this text.`, gate.name);
  if (!record.proposed) return refusal('T03', `nothing was proposed for gate ${gate.name}. Claude runs: forgectl propose ${gate.name}`, gate.name);
  let changed = changedKey(ctx.repo.top, record.proposed.hashes, current);
  changed = changed === undefined ? null : gates.pathOfKey(changed);
  if (changed === null && !isDoc && record.proposed.tree && record.proposed.tree !== ctx.live.tree()) changed = 'the code';
  if (changed !== null) {
    return refusal('T04', `${changed} changed after it was shown to you. Nothing was approved. Claude runs: forgectl propose ${gate.name} again.`, gate.name);
  }
  const before = gates.earlier(ctx, gate);
  if (before && before.why === 'stale') {
    return refusal('T05', `${before.file} changed after you approved gate ${before.gate}. Approve ${before.gate} again first: forgectl propose ${before.gate}`, gate.name);
  }
  if (before) return refusal('T06', `gate ${before.gate} is not approved yet.`, gate.name);
  const again = approvedAfter(ctx, gate, record.proposed.seq);
  if (again) {
    return refusal('T04', `gate ${again} was approved again after this proposal was shown to you. Nothing was approved. Claude runs: forgectl propose ${gate.name} again.`, gate.name);
  }
  return null;
}

/**
 * The documents of the gate as they are now: { hashes } or { refusal }.
 * <remarks>The proposal in the ledger is not protected. The approval takes the document list from the gate module, never from the ledger, and needs the typed id to fit it.</remarks>
 */
function liveDocs(mod, ctx, gate, proposed, id) {
  const again = `Nothing was approved. Claude runs: forgectl propose ${gate.name} again.`;
  let docs;
  try {
    docs = gates.documentsOf(mod, ctx);
  } catch (err) {
    return { refusal: refusal('T07', `the documents of gate ${gate.name} could not be read (${oneLine(err.message)}). ${again}`, gate.name) };
  }
  const { hashes, missing } = gates.hashDocs(ctx.repo.top, docs);
  if (missing.length > 0) return { refusal: refusal('T04', `${missing[0]} is missing. ${again}`, gate.name) };
  const shown = (proposed && proposed.hashes) || {};
  const keys = Object.keys(hashes);
  if (keys.length !== Object.keys(shown).length || keys.some((key) => shown[key] !== hashes[key])) {
    return { refusal: refusal('T04', `the proposal of gate ${gate.name} does not list its documents as they are now. ${again}`, gate.name) };
  }
  const current = gates.proposalId(hashes, []);
  if (id === null) {
    return { refusal: refusal('T17', `the id of the proposal is missing. Nothing was approved. ${proposalText(ctx.feature.control, gate)} Type alone on one line: /forge:approve ${gate.name} ${current}`, gate.name) };
  }
  if (current !== id) {
    return { refusal: refusal('T04', `proposal ${id} is not the latest proposal of gate ${gate.name}: the documents changed after it was shown to you. ${again}`, gate.name) };
  }
  return { hashes };
}

/** Names of the lints of the gate module, as propose runs them; null when the module fails. */
function lintNames(mod, ctx) {
  try {
    const list = typeof mod.lints === 'function' ? mod.lints(ctx) : [];
    return (Array.isArray(list) ? list : []).filter((lint) => lint && typeof lint.run === 'function').map((lint) => String(lint.name || 'lint'));
  } catch (err) {
    return null;
  }
}

/** Which proposal the missing id belongs to: the user may have read only an older one. */
function proposalText(control, gate) {
  const count = control.gates[gate.name] ? control.gates[gate.name].proposals : 0;
  if (!Number.isInteger(count) || count < 2) return 'Read the proposal first.';
  return `This is proposal ${count}. It replaced proposal ${count - 1}: read it first.`;
}

/** Why nothing can be approved on this branch now, or null. name: the gate or the decision that the user typed. */
function recordRefusal(ctx, name) {
  const branch = ctx.branch || '(detached)';
  if (ctx.lookup && ctx.lookup.error) return refusal('T14', REGISTRY_DAMAGED, name);
  if (ctx.lookup && ctx.lookup.ambiguous) return refusal('T14', AMBIGUOUS, name);
  if (!ctx.feature) {
    return refusal('T02', `no forge feature on this branch (${branch}). Start one with /forge:start, or adopt with /forge:approve adopt.`, name);
  }
  const control = ctx.feature.control;
  if (control.damaged) return refusal('T14', damaged(ctx.feature.name), name);
  if (typeof control.v === 'number' && control.v > 1) return refusal('T14', 'the forge record of this branch was written by a newer forge. Nothing changed. Update the plugin.', name);
  if (control.state === 'paused') return refusal('T08', 'the feature is paused. Type /forge:start to resume, then approve.', name);
  return null;
}

function featureRefusal(ctx, gate) {
  const first = recordRefusal(ctx, gate.name);
  if (first) return first;
  const control = ctx.feature.control;
  if (gates.membership(control, gate) !== null) return refusal('T00', usage(gates.gatesOf(control).join(', ')), gate.name);
  return stateRefusal(ctx, gate);
}

async function approveGate(ctx, gate, info, id) {
  const first = featureRefusal(ctx, gate);
  if (first) return first;
  const load = loaders(ctx, info);
  const mod = load.gate(gate.kind);
  if (!mod) return refusal('T16', `the gate module "${gate.kind}" is missing in this plugin version. Nothing changed.`, gate.name);
  ctx.gate = { name: gate.name, kind: gate.kind, n: gate.n, args: [] };
  ctx.gateArgs = [];
  const noEvidence = evidenceRefusal(ctx, gate);
  if (noEvidence) return refusal('T07', noEvidence, gate.name);
  const can = await canApprove(mod, ctx);
  if (!can.ok) return refusal('T07', can.reason, gate.name);

  const store = require('../lib/store');
  const proposed = ctx.feature.control.gates[gate.name].proposed;
  const now = liveDocs(mod, ctx, gate, proposed, id);
  if (now.refusal) return now.refusal;
  const shown = store.lastEvent(ctx, 'gate.proposed', (event) => event.data && event.data.gate === gate.name);
  const data = withShownWeakened(ctx, withExtras({
    gate: gate.name,
    hashes: now.hashes,
    tree: proposed.tree || null,
    lintSet: lintNames(mod, ctx),
    prompt: (info.ticket && info.ticket.prompt_id) || null,
  }, can.extras), shown);
  const added = require('../lib/changeimpact').addedByHand(ctx, gate.name);
  if (added !== null) data.uncovered = added;
  const featureName = ctx.feature.name;
  const result = store.append(ctx, 'gate.approved', data);

  const notes = [];
  after(notes, 'the copy of the approved text', () => saveApproved(ctx, gate.name, data.hashes));
  after(notes, 'the removal of the presented copy', () => fs.rmSync(gates.presentedDir(ctx, gate.name), { recursive: true, force: true, maxRetries: 3 }));
  const approvedAt = eventTime(ctx, result.seq);
  const lines = docLines(data.hashes).concat(`Approved by a typed command at ${stamp(approvedAt)}. forge ${ctx.version}.`, lockedLine(ctx));
  const verifymd = load.lib('verifymd');
  if (verifymd && typeof verifymd.write === 'function') after(notes, 'the update of verify.md', () => verifymd.write(ctx));
  if (typeof mod.onApproved === 'function') {
    const approval = Object.assign({ seq: result.seq, feature: featureName, session: ctx.sessionId, t: approvedAt instanceof Date ? approvedAt.toISOString() : approvedAt }, data);
    try {
      await mod.onApproved(ctx, approval);
    } catch (err) {
      notes.push(`check: the step after the approval failed (${oneLine(err.message)}). The approval is saved.`);
    }
  }
  return { ok: true, head: `${gate.name}  feature ${featureName}`, lines: lines.concat(notes) };
}

function listFiles(dir, prefix, out) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    return out;
  }
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : prefix + '/' + entry.name;
    if (entry.isDirectory()) listFiles(path.join(dir, entry.name), rel, out);
    else if (entry.isFile() && rel !== gates.MANIFEST) out.push(rel);
  }
  return out;
}

function covers(key, rel) {
  const base = gates.pathOfKey(key);
  return base.endsWith('/') ? rel.startsWith(base) : rel === base;
}

function saveAdopted(ctx, presented) {
  const files = listFiles(presented, '', []);
  const control = ctx.feature.control;
  const taken = [];
  for (const name of Object.keys(control.gates)) {
    const approved = control.gates[name].approved;
    if (!approved) continue;
    taken.push(name);
    const to = gates.approvedDir(ctx, name);
    fs.rmSync(to, { recursive: true, force: true, maxRetries: 3 });
    for (const rel of files.filter((file) => Object.keys(approved.hashes || {}).some((key) => covers(key, file)))) {
      const target = path.join(to, ...rel.split('/'));
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      fs.copyFileSync(path.join(presented, ...rel.split('/')), target);
    }
  }
  return taken;
}

function removeIfEmpty(dir) {
  try {
    fs.rmdirSync(dir);
  } catch (err) {
    return;
  }
}

async function approveAdopt(ctx, info, id) {
  const none = refusal('T03', 'nothing was proposed for gate adopt. Claude runs: forgectl propose adopt', 'adopt');
  if (!ctx.repo) return none;
  const found = gates.adoptProposals(ctx)[0];
  if (!found) return none;
  const changed = changedKey(ctx.repo.top, found.manifest.hashes, null);
  if (changed !== undefined) {
    return refusal('T04', `${gates.pathOfKey(changed)} changed after it was shown to you. Nothing was approved. Claude runs: forgectl propose adopt again.`, 'adopt');
  }
  const load = loaders(ctx, info);
  const mod = load.gate('adopt');
  if (!mod || typeof mod.onApproved !== 'function') {
    return refusal('T16', 'the gate module "adopt" is missing in this plugin version. Nothing changed.', 'adopt');
  }
  const args = Array.isArray(found.manifest.args) ? found.manifest.args.map(String) : [];
  if (id !== null && gates.proposalId(found.manifest.hashes, args) !== id) {
    return refusal('T04', `proposal ${id} is not the latest proposal of gate adopt. Nothing was approved. Claude runs: forgectl propose adopt again.`, 'adopt');
  }
  ctx.gate = { name: 'adopt', kind: 'adopt', n: null, args, feature: found.feature };
  ctx.gateArgs = args;
  const can = await canApprove(mod, ctx);
  if (!can.ok) return refusal('T07', can.reason, 'adopt');
  const approval = {
    gate: 'adopt', feature: found.feature, hashes: found.manifest.hashes, extras: can.extras || null,
    prompt: (info.ticket && info.ticket.prompt_id) || null, session: ctx.sessionId, t: ctx.now().toISOString(),
  };
  try {
    await mod.onApproved(ctx, approval);
  } catch (err) {
    if (!err || typeof err.code !== 'string') throw err;
    return refusal('T14', `adopt failed: ${oneLine(err.message)}. Run /forge:doctor.`, 'adopt');
  }
  ctx.reload();
  if (!ctx.feature) return refusal('T14', 'adopt made no record for this branch. Run /forge:doctor.', 'adopt');

  const notes = [];
  const taken = after(notes, 'the copy of the approved text', () => saveAdopted(ctx, found.dir)) || [];
  after(notes, 'the removal of the presented copy', () => {
    fs.rmSync(found.dir, { recursive: true, force: true, maxRetries: 3 });
    removeIfEmpty(path.dirname(found.dir));
    removeIfEmpty(path.dirname(path.dirname(found.dir)));
  });
  const verifymd = load.lib('verifymd');
  if (verifymd && typeof verifymd.write === 'function') after(notes, 'the update of verify.md', () => verifymd.write(ctx));
  const lines = [
    `Approvals taken over: ${taken.length > 0 ? taken.join(', ') : 'none'}`,
    `Approved by a typed command at ${stamp(approval.t)}. forge ${ctx.version}.`,
    lockedLine(ctx),
  ];
  return { ok: true, head: `adopt  feature ${ctx.feature.name}`, lines: lines.concat(notes) };
}

/**
 * /forge:approve D-nnn <id>: record that the user gave this answer. The id is the start of the hash of the row, so the record fits only this text.
 * <remarks>The record is a typed-only ledger event with a seal in the protected store. decisions.problem asks for it; a row in the document alone proves nothing.</remarks>
 */
function approveDecision(ctx, name, id) {
  const first = recordRefusal(ctx, name);
  if (first) return first;
  const place = decisions.placeOf(ctx);
  const row = decisions.find(ctx, name);
  if (!decisions.isAnswered(row)) return refusal('T18', `${name} is not an answered decision in ${place}. Nothing was recorded. Claude writes your answer there first.`, name);
  if (id === null) return refusal('T17', `the id of the decision is missing. Nothing was recorded. Read ${name} in ${place} first. Type alone on one line: ${decisions.typedLine(row)}`, name);
  if (id !== decisions.shortId(row)) {
    return refusal('T04', `the text of ${name} changed after it was shown to you. Nothing was recorded. Read it again in ${place}, then type alone on one line: ${decisions.typedLine(row)}`, name);
  }
  if (decisions.isRecorded(ctx, row)) return refusal('T09', `decision ${name} is already recorded for this text.`, name);
  require('../lib/store').append(ctx, decisions.EVENT, { id: name, hash: decisions.hashOf(row) });
  const shown = row.lines.slice(0, MAX_DECISION_LINES);
  if (row.lines.length > shown.length) shown.push(`and ${row.lines.length - shown.length} more lines`);
  return { ok: true, head: `${name}  feature ${ctx.feature.name}`, lines: shown.concat('Recorded as your answer. Claude now runs the command again that asked for it.') };
}

/** /forge:approve <gate> <id>: checks what was presented, then appends the approval and saves the approved text. The id is the one the proposal printed. Only adopt works without it. */
async function run(ctx, args, info) {
  const id = args.length > 1 && ID_WORD.test(String(args[1])) ? String(args[1]).toLowerCase() : null;
  if (DECISION_WORD.test(String(args[0]))) return approveDecision(ctx, String(args[0]).toUpperCase(), id);
  const gate = gates.parseGate(args[0]);
  if (!gate) return refusal('T00', usage(ALL_GATES));
  return gate.kind === 'adopt' ? approveAdopt(ctx, info || {}, id) : approveGate(ctx, gate, info || {}, id);
}

module.exports = { name: 'approve', usage: usage(ALL_GATES), example: EXAMPLE, precheck, run };
