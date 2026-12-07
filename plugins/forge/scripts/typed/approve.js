'use strict';
const fs = require('node:fs');
const path = require('node:path');
const live = require('../lib/live');
const state = require('../lib/state');
const gates = require('../commands/propose').lib;

const ALL_GATES = 'spec, ui-kit, ui-flows, design, plan, m<N>, finish, product, adopt';
const EXAMPLE = '/forge:approve design';
const REGISTRY_DAMAGED = 'the forge registry of this repository is damaged. Nothing changed. Claude runs: forgectl doctor --repair';
const AMBIGUOUS = 'more than one forge feature fits this branch. Nothing changed. Run /forge:doctor.';
const damaged = (feature) => `the forge record of feature ${feature} is damaged. Nothing changed. Claude runs: forgectl propose adopt ${feature}, then you type /forge:approve adopt.`;
const MAX_DOC_LINES = 5;

function refusal(code, text, gate) {
  return { ok: false, code, text, gate: gate || undefined };
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function usage(list) {
  return `usage: /forge:approve <gate>. Gates: ${list || 'none'}`;
}

function precheck(args) {
  if (args.length === 0) return refusal('T00', usage(ALL_GATES));
  if (args.length > 1) return refusal('T10', `takes only names and IDs. Example: ${EXAMPLE}`);
  return gates.parseGate(args[0]) ? null : refusal('T00', usage(ALL_GATES));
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
  const open = state.gatesFor(control).filter((name) => state.own(control.gates[name], hashes[name]) !== 'approved');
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

/** Add the weakened keys that the proposal showed to the user (gate.proposed.weakenedKeys) to the approval. */
function withShownWeakened(data, shown) {
  const list = shown && shown.data && Array.isArray(shown.data.weakenedKeys) ? shown.data.weakenedKeys.filter((key) => typeof key === 'string') : [];
  if (list.length === 0) return data;
  data.weakenedKeys = [...new Set((Array.isArray(data.weakenedKeys) ? data.weakenedKeys : []).concat(list))];
  return data;
}

function stateRefusal(ctx, gate) {
  const record = ctx.feature.control.gates[gate.name] || { approved: null, proposed: null };
  const current = ctx.live.hashes()[gate.name] || {};
  const isDoc = state.gatesFor(ctx.feature.control).includes(gate.name);
  const already = isDoc ? state.own(record, current) === 'approved' : Boolean(record.approved) && !record.proposed;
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
  return null;
}

function featureRefusal(ctx, gate) {
  const branch = ctx.branch || '(detached)';
  if (ctx.lookup && ctx.lookup.error) return refusal('T14', REGISTRY_DAMAGED, gate.name);
  if (ctx.lookup && ctx.lookup.ambiguous) return refusal('T14', AMBIGUOUS, gate.name);
  if (!ctx.feature) {
    return refusal('T02', `no forge feature on this branch (${branch}). Start one with /forge:start, or adopt with /forge:approve adopt.`, gate.name);
  }
  const control = ctx.feature.control;
  if (control.damaged) return refusal('T14', damaged(ctx.feature.name), gate.name);
  if (typeof control.v === 'number' && control.v > 1) return refusal('T14', 'the forge record of this branch was written by a newer forge. Nothing changed. Update the plugin.', gate.name);
  if (control.state === 'paused') return refusal('T08', 'the feature is paused. Type /forge:start to resume, then approve.', gate.name);
  if (gates.membership(control, gate) !== null) return refusal('T00', usage(gates.gatesOf(control).join(', ')), gate.name);
  return stateRefusal(ctx, gate);
}

async function approveGate(ctx, gate, info) {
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
  const shown = store.lastEvent(ctx, 'gate.proposed', (event) => event.data && event.data.gate === gate.name);
  const data = withShownWeakened(withExtras({
    gate: gate.name,
    hashes: proposed.hashes,
    tree: proposed.tree || null,
    lintSet: shown && shown.data.lintSet !== undefined ? shown.data.lintSet : null,
    prompt: (info.ticket && info.ticket.prompt_id) || null,
  }, can.extras), shown);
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

async function approveAdopt(ctx, info) {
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

/** /forge:approve <gate>: checks what was presented, then appends the approval and saves the approved text. */
async function run(ctx, args, info) {
  const gate = gates.parseGate(args[0]);
  if (!gate) return refusal('T00', usage(ALL_GATES));
  return gate.kind === 'adopt' ? approveAdopt(ctx, info || {}) : approveGate(ctx, gate, info || {});
}

module.exports = { name: 'approve', usage: usage(ALL_GATES), example: EXAMPLE, precheck, run };
