'use strict';
const fs = require('node:fs');
const path = require('node:path');
const store = require('./store');

const STATES = { 'not-done': 'NOT DONE', ready: 'READY', done: 'DONE' };
const AFTER_PLAN = new Set(['build', 'finish', 'done']);
const TEXT_CHARS = 160;

function fail(code, message) {
  return Object.assign(new Error(message), { code });
}

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(name.replace(/^\.\//, ''))) return null;
    throw err;
  }
}

function pick(modules, name) {
  return modules && Object.prototype.hasOwnProperty.call(modules, name) ? modules[name] : guarded('./' + name);
}

function cut(text, max) {
  const one = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 3) + '...' : one;
}

function approvedHashes(control) {
  const out = {};
  for (const gate of Object.values((control && control.gates) || {})) {
    if (gate && gate.approved) Object.assign(out, gate.approved.hashes || {});
  }
  return out;
}

function tryFact(read) {
  try {
    return read();
  } catch (err) {
    return undefined;
  }
}

function designText(ctx) {
  try {
    return fs.readFileSync(path.join(ctx.feature.docsAbs, 'design.md'), 'utf8');
  } catch (err) {
    return null;
  }
}

/**
 * Facts of the feature that the done list asks for (the conditions of rules/done.json). A fact that is not known is left out: the item then stays in the list.
 * @remarks `sensitive` and `has-matrix` come from area 09b (rules.doneFacts), the start-up and stack facts from the launcher of area 09a, `has-alert-signal` from the signal table of design.md.
 */
function facts(ctx, modules) {
  const control = ctx.feature.control;
  const top = ctx.repo.top;
  const kind = (control.extra || {}).productKind;
  const out = {
    'has-ui': control.ui === true,
    'existing-repo': control.repoType === 'existing',
    'has-launcher': fs.existsSync(path.join(top, 'dev')) || fs.existsSync(path.join(top, 'dev.cmd')),
    service: kind !== 'cli' && kind !== 'library',
  };
  const rules = pick(modules, 'rules');
  if (rules && typeof rules.doneFacts === 'function') Object.assign(out, tryFact(() => rules.doneFacts(ctx)));
  const launcher = pick(modules, 'launcher');
  const base = control.base && control.base.sha;
  if (base && launcher && typeof launcher.changedFiles === 'function' && typeof launcher.groupsOf === 'function') {
    const groups = tryFact(() => launcher.changedFiles(top, base).flatMap((rel) => launcher.groupsOf(rel)));
    if (groups) {
      out['stack-changed'] = groups.includes('stack');
      out['startup-changed'] = groups.includes('stack') || groups.includes('launcher');
    }
  }
  const signals = pick(modules, 'signals');
  const design = designText(ctx);
  if (design !== null && signals && typeof signals.designSignals === 'function') {
    const table = tryFact(() => signals.designSignals(ctx, design));
    if (table) out['has-alert-signal'] = (table.alerts || []).length > 0 || (table.rows || []).some((row) => Boolean(row.alert));
  }
  for (const key of Object.keys(out)) if (typeof out[key] !== 'boolean') delete out[key];
  return out;
}

/**
 * The options of donelist.itemsFor and donelist.proofDetail for a gate: options(ctx, gate, { stage, modules }).
 * gate: 'finish' or 'm<N>'. `gates` holds every gate before finish; `approvedGates` the ones that are approved now.
 */
function options(ctx, gate, given) {
  const opts = given || {};
  const control = ctx.feature.control;
  const rows = ctx.state().gates.filter((row) => row.gate !== 'finish');
  const catalogue = guarded('./catalogue');
  const stage = Number.isInteger(opts.stage) ? opts.stage : catalogue ? catalogue.pluginStage(ctx.pluginRoot) : 0;
  const out = {
    tier: control.tier, depth: control.depth, facts: facts(ctx, opts.modules), gate, tree: ctx.live.tree(), approvedHashes: approvedHashes(control),
    gates: rows.map((row) => row.gate), approvedGates: rows.filter((row) => row.own === 'approved').map((row) => row.gate),
  };
  if (stage > 0) out.stage = stage;
  const canary = pick(opts.modules, 'canary');
  if (canary && typeof canary.protectedHash === 'function') {
    try {
      out.protectedHash = canary.protectedHash(ctx);
    } catch (err) {
      out.protectedHash = null;
    }
  }
  return out;
}

/**
 * The state of every done-list item of a gate: items(ctx, gate, { stage, modules }) -> [{ id, key, title, mode, state, reason }].
 * state: 'proven', 'open', 'stale' or 'not-verified'. Throws EDONELIST when the list is not installed or broken.
 */
function items(ctx, gate, given) {
  const donelist = pick(given && given.modules, 'donelist');
  if (!donelist) throw fail('EDONELIST', 'the definition-of-done list is not installed');
  const opts = options(ctx, gate, given);
  const events = store.events(ctx, {});
  return donelist.itemsFor(donelist.load(ctx.pluginRoot), opts).map((row) => {
    const detail = donelist.proofDetail(row.item, events, opts);
    const part = detail.parts.find((item) => item.state === detail.state) || {};
    return { id: row.item.id, key: row.item.key, title: row.item.title, mode: row.mode, state: detail.state, reason: part.reason || null };
  });
}

function openFixNumber(ctx) {
  const list = store.events(ctx, { type: ['fix.opened', 'fix.closed'] });
  const last = list[list.length - 1];
  return last && last.type === 'fix.opened' ? last.data.n : null;
}

function addOpen(open, rows, key, id, text) {
  if (open.some((row) => row.key === key)) return;
  const row = rows.find((item) => item.key === key);
  open.push({ id: row ? row.id : id, key, text: cut(text, TEXT_CHARS) });
}

/** The open items the done list cannot see: findings of the open fix, leftovers of forge now, and the next step for an unapproved weakened item. */
function extraOpen(ctx, rows, open, given) {
  const weak = open.find((row) => row.key === 'nothing-weakened' && /^weakened without an approval/.test(row.text));
  if (weak) weak.text = cut(`${weak.text}. Give a reason: forgectl diffcheck reason <key> "<why>"; the next approval (m<N> or finish) covers it`, TEXT_CHARS);
  const fix = tryFact(() => openFixNumber(ctx));
  const findings = fix === null || fix === undefined ? null : pick(given.modules, 'findings');
  if (findings && typeof findings.list === 'function') {
    const found = tryFact(() => findings.list(ctx, { open: true, fix })) || [];
    if (found.length > 0) addOpen(open, rows, 'review', 20, `${found.length} open finding(s) of fix ${fix}: ${found.map((item) => item.id).join(', ')}. Fix them, then forgectl review-check round`);
  }
  const cleaner = given.clean === false ? null : pick(given.modules, 'cleaner');
  if (cleaner && typeof cleaner.check === 'function') {
    const found = tryFact(() => cleaner.check(ctx));
    const left = found && Array.isArray(found.leftovers) ? found.leftovers : [];
    if (found && found.ok === false && left.length > 0) {
      addOpen(open, rows, 'workspace-clean', 30, `${left.length} leftover(s) of forge (${left[0].kind} ${left[0].ref}). Run: ${left.some((item) => item.blocked) ? '' : 'forgectl clean, then '}forgectl clean --check`);
    }
  }
  open.sort((a, b) => a.id - b.id);
}

const FINAL_WHY = { none: 'reset by a rework or a change', 'other-contract': 'for another approved plan or baseline' };

/**
 * The state of the final evidence as the gate finish reads it: tree, approved contract and baseline ('none', 'red', 'stale', 'other-contract', 'fresh').
 * @remarks After the finish approval only the tree is compared: the gate checked the contract, and the run files are gone then.
 */
function finalEvidence(ctx, modules, approved) {
  const report = approved ? null : pick(modules, 'finalreport');
  if (report && typeof report.finalEvidence === 'function') {
    const found = tryFact(() => report.finalEvidence(ctx));
    if (typeof found === 'string') return found;
  }
  return store.evidenceState(ctx, { final: true });
}

/** True when the code tree differs from the tree of the finish approval. */
function finishMoved(ctx) {
  const finish = ctx.feature.control.gates.finish;
  const tree = finish && finish.approved ? finish.approved.tree : null;
  if (!tree) return false;
  const now = tryFact(() => ctx.live.tree());
  return typeof now === 'string' && now !== tree;
}

function notVerifiedCount(ctx, modules) {
  const notverified = pick(modules, 'notverified');
  if (!notverified) return 0;
  try {
    return notverified.list(ctx).length;
  } catch (err) {
    return 0;
  }
}

/**
 * The verdict of the feature: verdict(ctx, { stage, modules, clean }) -> { state, open: [{ id, key, text }], notVerified, total, proven, reports: [{ id, key, text }], proposed, approveLine }.
 * state: 'not-done' (an item is open or stale), 'ready' (no item open for the current code, gate finish not approved), 'done' (gate finish approved for the current code tree and the final evidence is for it).
 * `total` counts the items of the list plus the open items it cannot see; `proven` counts the proven items of the list.
 * @remarks An item of mode "report" is never open. `clean: false` skips the live leftover check (it may call docker). The model cannot change the result: it is computed from the ledger and the code tree id.
 */
function verdict(ctx, given) {
  if (!ctx || !ctx.feature) throw fail('ENOFEATURE', 'no forge feature on this branch');
  const rows = items(ctx, 'finish', given);
  const text = (row) => cut(row.reason || row.state, TEXT_CHARS);
  const open = rows.filter((row) => row.mode !== 'report' && (row.state === 'open' || row.state === 'stale')).map((row) => ({ id: row.id, key: row.key, text: text(row) }));
  const reports = rows.filter((row) => row.mode === 'report' && row.state !== 'proven').map((row) => ({ id: row.id, key: row.key, text: text(row) }));
  const control = ctx.feature.control;
  const finish = control.gates.finish;
  const approved = control.state === 'done' || Boolean(finish && finish.approved);
  const finalRow = rows.find((row) => row.key === 'fresh-final-run' && row.mode !== 'report');
  const finalState = finalEvidence(ctx, given && given.modules, approved);
  if (finalRow && finalState !== 'fresh' && !open.some((row) => row.key === finalRow.key)) {
    open.push({ id: finalRow.id, key: finalRow.key, text: `the final evidence is ${FINAL_WHY[finalState] || finalState}. Run: forgectl verify --final` });
    open.sort((a, b) => a.id - b.id);
  }
  extraOpen(ctx, rows, open, given || {});
  const moved = approved && finishMoved(ctx);
  if (moved) open.push({ id: rows.length + 1, key: 'finish-approval', text: 'the code changed after the approval of finish. The user types /forge:fix; the fix ends with a new approval of finish' });
  let state = 'not-done';
  if (open.length === 0) state = approved && finalState === 'fresh' ? 'done' : 'ready';
  const finishRow = tryFact(() => ctx.state().gates.find((row) => row.gate === 'finish'));
  const proposed = Boolean(finishRow && finishRow.own === 'proposed');
  const keys = new Set(rows.map((row) => row.key));
  const total = rows.length + open.filter((row) => !keys.has(row.key)).length;
  const proven = rows.filter((row) => row.state === 'proven').length;
  return { state, open, notVerified: notVerifiedCount(ctx, given && given.modules), total, proven, reports, proposed, approveLine: proposed ? require('./state').approveLine(finish, 'finish') : null };
}

/** The first line of forgectl done. It never says "100%"; the count of "not verified" lines is always in it. */
function headLine(result) {
  const nv = `${result.notVerified} not verified`;
  if (result.state === 'not-done') return `NOT DONE: ${result.open.length} of ${result.total} items open, ${nv}`;
  const proven = Number.isInteger(result.proven) ? result.proven : result.total;
  if (result.state === 'ready') return `READY: ${proven} of ${result.total} items proven for the current code, ${nv}. ${result.proposed ? `The user decides: ${result.approveLine}` : 'Next: forgectl propose finish; then the user types the line that it prints'}`;
  return `DONE: the finish gate is approved and the evidence is for the current code, ${nv}`;
}

/**
 * One line for the Stop hook, or null before the plan approval and on any error: stopLine(ctx, { stage, modules }) -> string | null.
 * @remarks It never blocks and never throws.
 */
function stopLine(ctx, given) {
  try {
    if (!ctx || !ctx.feature || !AFTER_PLAN.has(ctx.state().phase)) return null;
    const result = verdict(ctx, Object.assign({}, given, { clean: false }));
    const name = STATES[result.state];
    if (result.open.length === 0) return `forge: ${name}: 0 open, ${result.notVerified} not verified. forgectl done`;
    const first = result.open[0];
    const more = result.open.length > 1 ? `; ${result.open.length - 1} more` : '';
    return `forge: ${name}: ${first.key}: ${cut(first.text, 90)}${more}. forgectl done`;
  } catch (err) {
    return null;
  }
}

module.exports = { verdict, stopLine, headLine, items, options, facts, STATES };
