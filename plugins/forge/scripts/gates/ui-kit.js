'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const gateparts = require('../lib/gateparts');
const packet = require('../lib/ui-packet');
const feedback = require('../lib/ui-feedback');
const handoff = require('../lib/ui-handoff');

const MAX_SUMMARY = 34;
const MAX_PROBLEMS = 6;
const SHOWN_WHAT = 3;
const NO_LOOK_MODES = new Set(['M-existing', 'flows-only', 'S', 'S-text']);
const CRAFT = { offScale: 0, typeSteps: 6, radiusValues: 3 };
const SET_OF = { 'ui-kit': 'kit', 'ui-flows': 'flows' };

function list(value) {
  return Array.isArray(value) ? value : [];
}

function count(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function cut(text, max) {
  const line = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
  return line.length > max ? line.slice(0, max - 3) + '...' : line;
}

function notBuilt(name, what) {
  return { ok: false, lines: [`${name}: not run (${what} is not in this plugin copy). A check that did not run is not a pass.`] };
}

// #region Hash and documents

function uiRel(ctx) {
  return ctx.feature.docsRel.replace(/\/+$/, '') + '/ui/';
}

function keyOf(ctx, gate) {
  return `${uiRel(ctx)}#ui:${SET_OF[gate]}`;
}

/** The set of a UI gate now: { hash, manifest: [{ path, hash }] }, or null without the hash module or the folder. */
function setOf(ctx, gate) {
  const uiHash = packet.dep(ctx, 'ui-hash');
  if (!uiHash || typeof uiHash.gateHash !== 'function') return null;
  try {
    const found = uiHash.gateHash(packet.dirs(ctx).ui, gate);
    return found && typeof found.hash === 'string' ? { hash: found.hash, manifest: list(found.manifest || found.files) } : null;
  } catch (err) {
    return null;
  }
}

function documentsOf(ctx, gate) {
  const set = setOf(ctx, gate);
  const rel = uiRel(ctx);
  const entry = { path: rel, part: gate, key: keyOf(ctx, gate) };
  if (set) {
    entry.hash = set.hash;
    entry.files = set.manifest.map((file) => rel + (typeof file === 'string' ? file : file.path));
  }
  return [entry];
}

// #endregion

// #region Shared lints

function problemLines(name, result) {
  const problems = list(result && result.problems);
  const lines = problems.slice(0, MAX_PROBLEMS).map((item) => cut(`${item.rule || name} ${item.file || item.cell || ''}${item.line ? ':' + item.line : ''} ${item.msg || ''}`, 200));
  if (problems.length > MAX_PROBLEMS) lines.push(`... and ${problems.length - MAX_PROBLEMS} more: forgectl ui check --${name}`);
  return lines;
}

function lastCheck(ctx, scope) {
  try {
    return require('../lib/store').lastEvent(ctx, 'ui.checked', (event) => event.data && event.data.scope === scope);
  } catch (err) {
    return null;
  }
}

/** The lint of `forgectl ui check --<scope>`: the source rules now, and a green recorded run on the files as they are now. */
function checkLint(ctx, gate, scope, fn) {
  return {
    name: scope,
    run() {
      const uiLint = packet.dep(ctx, 'ui-lint');
      if (!uiLint || typeof uiLint[fn] !== 'function') return notBuilt(scope, 'the UI lint module');
      const source = uiLint[fn](ctx);
      if (!source || source.ok !== true) return { ok: false, lines: problemLines(scope, source) };
      const set = setOf(ctx, gate);
      const event = lastCheck(ctx, scope);
      const run = `Run: forgectl ui check --${scope}`;
      if (!set) return notBuilt(scope, 'the UI hash module');
      if (!event) return { ok: false, lines: [`${scope}: no recorded run of the checks. ${run}`] };
      if (event.data.hash !== set.hash) return { ok: false, lines: [`${scope}: the files changed after the last check. ${run}`] };
      if (event.data.ok !== true) return { ok: false, lines: [`${scope}: the last check was red (${event.data.problems || 0} problems). Fix them. ${run}`] };
      return { ok: true, lines: [] };
    },
  };
}

function freshLint(ctx) {
  return {
    name: 'fresh',
    run() {
      try {
        const stale = handoff.generate(ctx, { check: true }).stale;
        if (stale.length === 0) return { ok: true, lines: [] };
        return { ok: false, lines: [`stale or hand-edited: ${stale[0]}${stale.length > 1 ? ` (+${stale.length - 1} more)` : ''}. Run: forgectl ui gen`] };
      } catch (err) {
        return { ok: false, lines: [cut(err.message, 200)] };
      }
    },
  };
}

function mapLint(ctx) {
  return {
    name: 'map',
    run() {
      const uiLint = packet.dep(ctx, 'ui-lint');
      if (!uiLint || typeof uiLint.lintMap !== 'function') return notBuilt('map', 'the UI lint module');
      const result = uiLint.lintMap(ctx);
      const lines = result && result.ok === true ? [] : problemLines('map', result);
      const map = packet.readJson(path.join(packet.dirs(ctx).ui, 'map.json')) || {};
      const open = list(map.calls).filter((call) => call && (call.answer === null || call.answer === undefined || call.answer === ''));
      if (open.length > 0) lines.push(`${count(open.length, 'judgement call')} of the map ${open.length === 1 ? 'has' : 'have'} no answer (first: "${cut(open[0].q, 80)}"). Ask the user on the map card.`);
      return { ok: lines.length === 0, lines };
    },
  };
}

/** True when an event ui.findings-checked stands for a reviewer answer. An event of an older forge has no "reviewed": then the files on disk decide. */
function isReview(ctx, data) {
  if (Number.isInteger(data.reviewed)) return data.reviewed > 0;
  const state = packet.reviewStatus(ctx, Number(data.round) || 1);
  return state.packets.length > 0 && state.noFile.length < state.packets.length;
}

/**
 * Red when no reviewer answer was recorded for this gate.
 * <remarks>One review for each gate is enough: a later round of small user wishes does not need a new one, the summary names such a round under
 * "Not verified". A review from before the first approval of ui-kit does not count for ui-flows.</remarks>
 */
function reviewLint(ctx, gate) {
  return {
    name: 'review',
    run() {
      const store = require('../lib/store');
      const kit = gate === 'ui-flows' ? store.events(ctx, { type: 'gate.approved' }).find((event) => event.data && event.data.gate === 'ui-kit') : null;
      const from = kit ? kit.seq : 0;
      if (store.events(ctx, { type: 'ui.findings-checked' }).some((event) => event.seq > from && isReview(ctx, event.data || {}))) return { ok: true, lines: [] };
      const first = gate === 'ui-flows' ? 'forgectl ui gen --handoff, ' : '';
      return { ok: false, lines: [`review: no UI review is recorded for the gate ${gate}. Run: ${first}forgectl ui shots, start the forge:ui-reviewer agents, then forgectl ui check --findings ${packet.uiState(ctx).round || 1}`] };
    },
  };
}

function findingsLint(ctx) {
  return {
    name: 'findings',
    run() {
      const open = packet.findings(ctx).filter((item) => item.open && item.severity === 'blocker');
      return { ok: open.length === 0, lines: open.slice(0, MAX_PROBLEMS).map((item) => cut(`open blocker: ${item.cell}${item.anchor ? '#' + item.anchor : ''} ${item.problem}`, 200)) };
    },
  };
}

function mustLint(ctx) {
  return {
    name: 'must',
    run() {
      const open = feedback.list(ctx).filter((item) => item.weight === 'must');
      return { ok: open.length === 0, lines: open.slice(0, MAX_PROBLEMS).map((item) => cut(`open must comment ${item.fd}: ${item.cell || 'page'} "${item.text}". Fix it, then: forgectl ui feedback verify`, 200)) };
    },
  };
}

// #endregion

// #region Lints of ui-kit

function pilotLint(ctx) {
  return {
    name: 'pilot',
    run() {
      const uiLint = packet.dep(ctx, 'ui-lint');
      if (!uiLint || typeof uiLint.lintFiles !== 'function') return notBuilt('pilot', 'the UI lint module');
      const cells = packet.cellsOf(ctx).filter((cell) => cell.top === true && cell.file);
      const files = [...new Set(cells.map((cell) => cell.file))];
      if (files.length === 0) return { ok: false, lines: ['pilot: the map has no top flow with a designed screen. Mark the top flows on the map card, design the pilot, run: forgectl ui gen'] };
      const first = cells[0].flows && cells[0].flows[0];
      const own = [...new Set(cells.filter((cell) => !first || list(cell.flows).includes(first)).map((cell) => cell.file))];
      const result = uiLint.lintFiles(ctx, own);
      return result && result.ok === true ? { ok: true, lines: [] } : { ok: false, lines: problemLines('files', result) };
    },
  };
}

function lookLint(ctx) {
  return {
    name: 'look',
    run() {
      const ui = packet.uiState(ctx);
      if (NO_LOOK_MODES.has(ui.mode)) return { ok: true, lines: [] };
      const store = require('../lib/store');
      const pick = store.lastEvent(ctx, 'ui.look-picked');
      if (!pick || !ui.look) return { ok: false, lines: ['look: no look is picked. The user picks one on the review page: forgectl ui page'] };
      const changed = Object.keys(pick.data.mix || {}).length > 0 || Number(pick.data.tweaks) > 0;
      if (!changed) return { ok: true, lines: [] };
      const review = store.lastEvent(ctx, 'ui.findings-checked');
      if (review && review.seq > pick.seq) return { ok: true, lines: [] };
      return { ok: false, lines: ['look: the user mixed or tweaked the look and no review ran on the new files. Run: forgectl ui gen, forgectl ui check --kit, forgectl ui shots, the reviewers, forgectl ui check --findings <round>'] };
    },
  };
}

function limitsOf(ctx) {
  const text = packet.readText(path.join(packet.dirs(ctx).ui, 'brief.md')) || '';
  const read = (pattern, fallback) => {
    const m = pattern.exec(text);
    return m ? Number(m[1]) : fallback;
  };
  return {
    offScale: read(/off the token scale:\s*(\d+)/i, CRAFT.offScale),
    typeSteps: read(/type steps in use:\s*(?:at most\s*)?(\d+)/i, CRAFT.typeSteps),
    radiusValues: read(/radius values:\s*(?:at most\s*)?(\d+)/i, CRAFT.radiusValues),
  };
}

function size(value) {
  return Array.isArray(value) ? value.length : Number(value) || 0;
}

function craftLint(ctx) {
  return {
    name: 'craft',
    run() {
      const uiTokens = packet.dep(ctx, 'ui-tokens');
      if (!uiTokens || typeof uiTokens.craft !== 'function') return notBuilt('craft', 'the token module');
      let found;
      try {
        found = uiTokens.craft(packet.dirs(ctx).ui) || {};
      } catch (err) {
        return { ok: false, lines: ['craft: ' + cut(err.message, 160)] };
      }
      const limits = limitsOf(ctx);
      const lines = [];
      const off = list(found.offScale);
      if (off.length > limits.offScale) lines.push(`craft: ${count(off.length, 'spacing value')} off the token scale (limit ${limits.offScale}); first: ${off[0].file}:${off[0].line} ${off[0].value}`);
      if (size(found.typeSteps) > limits.typeSteps) lines.push(`craft: ${size(found.typeSteps)} type steps in use (limit ${limits.typeSteps})`);
      if (size(found.radiusValues) > limits.radiusValues) lines.push(`craft: ${size(found.radiusValues)} radius values (limit ${limits.radiusValues})`);
      return { ok: lines.length === 0, lines };
    },
  };
}

// #endregion

// #region Summary parts

function browserLine(ctx, scope) {
  const event = lastCheck(ctx, scope);
  const data = event ? event.data : null;
  const notRun = data ? list(data.notRun) : [];
  if (data && data.browser && notRun.length === 0) return `Browser checks: run on ${data.browser}`;
  const reason = !data ? 'no check was recorded' : notRun.length > 0 ? cut(notRun[0], 100) : 'no browser';
  return `Browser checks: NOT RUN (${reason}). Only source rules passed.`;
}

function notRunOf(ctx, scope) {
  const event = lastCheck(ctx, scope);
  return event ? list(event.data.notRun).map((item) => cut(item, 160)) : ['no check was recorded'];
}

function seenOf(ctx) {
  const seen = packet.readJson(path.join(packet.dirs(ctx).control, 'seen.json')) || {};
  const total = packet.cellsOf(ctx).length;
  const opened = Math.min(list(seen.opened).length, total);
  return { opened, total };
}

function seenLine(ctx) {
  const seen = seenOf(ctx);
  return `You opened ${seen.opened} of ${seen.total} cells; ${seen.total - seen.opened} accepted on script evidence (page record, not proof).`;
}

function inventoryOf(ctx) {
  const d = packet.dirs(ctx);
  const map = packet.readJson(path.join(d.ui, 'map.json')) || {};
  const uiMap = packet.dep(ctx, 'ui-map');
  let inventory = null;
  let mapHash = null;
  try {
    if (uiMap && typeof uiMap.inventory === 'function') inventory = uiMap.inventory(map);
    if (uiMap && typeof uiMap.inventoryHash === 'function') mapHash = uiMap.inventoryHash(map);
  } catch (err) {
    inventory = null;
  }
  if (!inventory) {
    inventory = {
      roles: list(map.roles).map((role) => role.id), entries: list(map.entries),
      screens: list(map.screens).map((screen) => ({ id: screen.id, kind: screen.kind, traits: screen.traits, states: screen.states, roles: screen.roles })),
      flows: list(map.flows).map((flow) => ({ id: flow.id, top: flow.top === true, role: flow.role, steps: list(flow.steps).map((step) => step.cell) })),
    };
  }
  if (!mapHash) mapHash = 'sha256:' + crypto.createHash('sha256').update(JSON.stringify(inventory)).digest('hex');
  const flows = list(map.flows);
  return { inventory, mapHash, counts: { screens: list(map.screens).length, flows: flows.length, top: flows.filter((flow) => flow.top === true).length, cells: packet.cellsOf(ctx).length } };
}

function weakenedCommon(ctx) {
  const lines = [];
  for (const item of packet.findings(ctx)) {
    const where = `${item.cell}${item.anchor ? '#' + item.anchor : ''}`;
    if (item.open && item.severity === 'major') lines.push(cut(`open major finding: ${where} ${item.problem}`, 180));
    if (item.refuted && item.severity === 'blocker') lines.push(cut(`blocker refuted by a reviewer: ${where} ${item.problem}`, 180));
  }
  for (const item of feedback.withdrawn(ctx)) {
    if (item.weight === 'must') lines.push(cut(`must comment ${item.fd} withdrawn (via ${item.via}): "${item.text}"${item.reason ? ' - ' + item.reason : ''}`, 180));
  }
  let flagged = 0;
  try {
    flagged = require('../lib/store').events(ctx, { type: 'ui.prompt-flagged' }).length;
  } catch (err) {
    flagged = 0;
  }
  if (flagged > 0) lines.push(`${count(flagged, 'UI review')} started with more than the brief line (the reviewer was not independent)`);
  return lines.concat(gateparts.acceptedTargets(ctx));
}

function reviewRound(ctx, gate) {
  try {
    const opened = require('../lib/store').events(ctx, { type: 'ui.round-opened' }).filter((event) => event.data && event.data.gate === gate);
    if (opened.length > 0) return Number(opened[opened.length - 1].data.round) || 1;
  } catch (err) {
    return packet.uiState(ctx).round || 1;
  }
  return packet.uiState(ctx).round || 1;
}

/** Lines about the UI review of the round of this gate: { lines, reviewed }. reviewed is true when a reviewer finding was recorded. */
function reviewLines(ctx, scope) {
  const gate = scope === 'flows' ? 'ui-flows' : 'ui-kit';
  const round = reviewRound(ctx, gate);
  const state = packet.reviewStatus(ctx, round);
  if (!state.built || state.packets.length === 0) return { lines: [`UI review: not run. No reviewer packet for round ${round}. Run: forgectl ui shots, the reviewers, forgectl ui check --findings ${round}`], reviewed: false };
  if (state.noFile.length === state.packets.length) return { lines: [`UI review: not reviewed. Round ${round} has no findings file for ${state.noFile.join(', ')}, so no reviewer finding was recorded.`], reviewed: false };
  const lines = [];
  if (state.noFile.length > 0) lines.push(`UI review: round ${round} not reviewed for ${state.noFile.join(', ')} (no findings file)`);
  if (!state.checked) lines.push(`UI review: round ${round} was not checked. Run: forgectl ui check --findings ${round}`);
  else if (state.missed.length > 0) lines.push(`UI review: round ${round} seeded defects found: ${state.missed.map((name) => `${name} ${state.canary[name]}`).join(', ')}`);
  return { lines, reviewed: state.checked };
}

function notVerifiedCommon(ctx, scope) {
  const d = packet.dirs(ctx);
  const map = packet.readJson(path.join(d.ui, 'map.json')) || {};
  const kit = packet.readJson(path.join(d.ui, 'kit', 'kit.json')) || {};
  const brief = packet.readText(path.join(d.ui, 'brief.md')) || '';
  const review = reviewLines(ctx, scope);
  const lines = review.lines.concat(notRunOf(ctx, scope).map((item) => 'not run: ' + item));
  const others = list(map.locales).slice(1).filter((locale) => locale !== 'pseudo');
  if (others.length > 0) lines.push(`languages checked by script only, not read by you: ${others.join(', ')}`);
  for (const widget of list(map.widgets).filter((item) => item && item.proven !== true)) lines.push(cut(`widget ${widget.id}: behaviour not proven (${widget.notes || 'static states only'})`, 160));
  if (list(map.screens).some((screen) => screen.kind === 'email')) lines.push('emails: real mail clients were not tested');
  if (/logo:\s*.*placeholder/i.test(brief)) lines.push('the logo is a placeholder');
  if (kit.kitMode === 'library') lines.push('library kit: the real look of the library is signed at the gate m1 on /_kit, not here');
  if (review.reviewed) lines.push('the reviewer finds only some defects: the seeded defects give a floor, not a proof');
  return lines;
}

/**
 * Cut the parts of a summary so that all lines together stay at the limit. `what` is kept whole.
 * @remarks `propose` prints the first 3 lines of `what` and then `extra`. `extra` repeats the later `what` lines, so the look and the "You opened" line reach the user.
 */
function fit(summary) {
  const out = { what: summary.what.slice(0, 10), sourcesNotChecked: summary.sourcesNotChecked.slice(0, 2), weakened: summary.weakened.slice(), notVerified: summary.notVerified.slice(), veto: [] };
  const left = () => MAX_SUMMARY - out.what.length - out.sourcesNotChecked.length;
  const trim = (items, max) => (items.length <= max ? items : items.slice(0, Math.max(0, max - 1)).concat([`... and ${items.length - Math.max(0, max - 1)} more`]));
  const half = Math.floor(left() / 2);
  out.weakened = trim(out.weakened, Math.max(half, left() - out.notVerified.length));
  out.notVerified = trim(out.notVerified, left() - out.weakened.length);
  out.extra = out.what.slice(SHOWN_WHAT);
  return out;
}

function runLints(lints) {
  const red = [];
  for (const lint of lints) {
    let result;
    try {
      result = lint.run();
    } catch (err) {
      result = { ok: false, lines: [err.message] };
    }
    if (!result || result.ok !== true) red.push(lint.name);
  }
  return red;
}

// #endregion

const shared = {
  uiRel, keyOf, setOf, documentsOf, checkLint, freshLint, mapLint, reviewLint, findingsLint, mustLint, browserLine, notRunOf, seenOf, seenLine, inventoryOf,
  weakenedCommon, notVerifiedCommon, reviewLines, fit, runLints, lastCheck, list, count, cut, notBuilt, MAX_SUMMARY,
};

/** Gate "ui-kit": brief, formats and the kit. Its approval also pins the map (screens, flows, cells). */
module.exports = {
  shared,

  documents(ctx) {
    return documentsOf(ctx, 'ui-kit');
  },

  lints(ctx) {
    return [
      gateparts.changeLint(ctx),
      gateparts.committedLint(ctx, [uiRel(ctx).replace(/\/$/, '')]),
      checkLint(ctx, 'ui-kit', 'kit', 'lintKit'),
      freshLint(ctx),
      mapLint(ctx),
      pilotLint(ctx),
      lookLint(ctx),
      reviewLint(ctx, 'ui-kit'),
      findingsLint(ctx),
      mustLint(ctx),
      craftLint(ctx),
    ];
  },

  summary(ctx) {
    const ui = packet.uiState(ctx);
    const d = packet.dirs(ctx);
    const kit = packet.readJson(path.join(d.ui, 'kit', 'kit.json')) || {};
    const inv = inventoryOf(ctx);
    const set = setOf(ctx, 'ui-kit');
    const pick = (() => {
      try {
        return require('../lib/store').lastEvent(ctx, 'ui.look-picked');
      } catch (err) {
        return null;
      }
    })();
    const what = [browserLine(ctx, 'kit')];
    what.push(`Kit: ${count(Object.keys(kit.components || {}).length, 'component')}, ${count(set ? set.manifest.length : 0, 'source file')}, origin ${kit.origin || ui.kitOrigin || 'unknown'}.`);
    if (ui.extends || kit.extends) what.push(`Kit reused from ${ui.extends || kit.extends}. Only the files of this feature are new.`);
    what.push(`Map: ${count(inv.counts.screens, 'screen')}, ${count(inv.counts.flows, 'flow')} (${inv.counts.top} top), ${count(inv.counts.cells, 'cell')}. Your approval also confirms this list.`);
    if (!NO_LOOK_MODES.has(ui.mode)) {
      const mix = pick ? Object.keys(pick.data.mix || {}).map((axis) => `${axis} from ${pick.data.mix[axis]}`) : [];
      const tweaks = pick && Number(pick.data.tweaks) > 0 ? `, ${count(Number(pick.data.tweaks), 'tweak')}` : '';
      what.push(`Look: ${ui.look || 'none picked'}${mix.length > 0 ? ` (mix: ${mix.join(', ')}${tweaks})` : tweaks ? ` (${tweaks.slice(2)})` : ''}.`);
    }
    what.push(seenLine(ctx));
    return fit({ what, sourcesNotChecked: gateparts.sourcesNotChecked(ctx), weakened: weakenedCommon(ctx), notVerified: notVerifiedCommon(ctx, 'kit'), veto: [] });
  },

  canApprove(ctx) {
    if (gateparts.ownState(ctx, 'spec') !== 'approved') return { ok: false, reason: 'Gate ui-kit needs the approved gate spec first.' };
    const red = runLints(module.exports.lints(ctx));
    const inv = inventoryOf(ctx);
    const extras = { look: packet.uiState(ctx).look || null, mapHash: inv.mapHash, inventory: inv.counts, seen: seenOf(ctx), notRun: notRunOf(ctx, 'kit') };
    return red.length === 0 ? { ok: true, reason: '', extras } : { ok: false, reason: `red checks: ${red.join(', ')}. Run: forgectl propose ui-kit`, extras };
  },

  /** Pin the map inventory and move the track to the gate ui-flows. */
  onApproved(ctx) {
    const inv = inventoryOf(ctx);
    packet.writeJson(path.join(ctx.feature.dir, 'approved', 'ui-kit', 'map-inventory.json'), { mapHash: inv.mapHash, inventory: inv.inventory, counts: inv.counts });
    ctx.append('ui.map-pinned', Object.assign({ mapHash: inv.mapHash }, inv.counts));
    packet.setUi(ctx, { mapHash: inv.mapHash, gate: 'ui-flows', step: 'U6', kitApproved: true });
    if (!fs.existsSync(path.join(packet.dirs(ctx).ui, 'kit', 'additions'))) fs.mkdirSync(path.join(packet.dirs(ctx).ui, 'kit', 'additions'), { recursive: true });
  },
};
