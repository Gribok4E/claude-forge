'use strict';
const fs = require('node:fs');
const path = require('node:path');
const approved = require('../lib/approved');
const baseline = require('../lib/baseline');
const docdelta = require('../lib/docdelta');
const parts = require('../lib/gateparts');
const plandoc = require('../lib/plandoc');
const tiercheck = require('../lib/tiercheck');

const NEEDS_DESIGN = 'Gate plan needs the approved gate design first.';
const NEEDS_BASELINE = 'needs a baseline for this verify block. Run forgectl baseline run.';
const MAX_NAMES = 3;
const MAX_REASONS = 5;

function relOf(ctx) {
  return ctx.feature.docsRel + '/plan.md';
}

/** plan.md, and ui/product.json when the feature has one: the product paths of the UI are approved with the plan. */
function docRels(ctx) {
  const product = ctx.feature.docsRel + '/ui/product.json';
  return fs.existsSync(path.join(ctx.feature.docsAbs, 'ui', 'product.json')) ? [relOf(ctx), product] : [relOf(ctx)];
}

function textOf(ctx) {
  try {
    return fs.readFileSync(path.join(ctx.feature.docsAbs, 'plan.md'), 'utf8');
  } catch (err) {
    return null;
  }
}

function names(list) {
  const shown = list.slice(0, MAX_NAMES).join(', ');
  return list.length > MAX_NAMES ? `${shown} (+${list.length - MAX_NAMES} more)` : shown;
}

/** The text that holds the verify block: spec.md for tier S (its plan part), else plan.md. */
function verifyText(ctx) {
  if (ctx.feature.control.tier !== 'S') return textOf(ctx);
  try {
    return fs.readFileSync(path.join(ctx.feature.docsAbs, 'spec.md'), 'utf8');
  } catch (err) {
    return null;
  }
}

/**
 * The baseline against the verify block of the working plan: { ok, reason }.
 * @remarks Tier S has no gate plan: the gate spec runs this check on the plan part of spec.md.
 */
function baselineState(ctx) {
  const gate = ctx.feature.control.tier === 'S' ? 'spec' : 'plan';
  const fresh = baseline.isFresh(ctx, plandoc.verifyBlock(verifyText(ctx) || ''));
  if (!fresh.ok) return { ok: false, reason: `Gate ${gate} ${NEEDS_BASELINE} (${fresh.reason})` };
  const record = baseline.read(ctx);
  if (record.status !== 'ok') return { ok: false, reason: `The baseline is red: ${record.reason || 'no reason recorded'}. Fix the verify block and run it again.` };
  return { ok: true, reason: '' };
}

function planLint(ctx) {
  return {
    name: 'plan',
    run() {
      try {
        return parts.fromProblems('plan lint', plandoc.lintPlan(ctx, { tier: 'M' }));
      } catch (err) {
        if (err.code === 'EPLAN_NOFILE') return { ok: false, lines: ['plan lint P1: ' + err.message] };
        throw err;
      }
    },
  };
}

function tierLint(ctx) {
  return {
    name: 'tier',
    run() {
      const result = tiercheck.recheck(ctx);
      return { ok: result.ok, lines: result.ok ? [] : [result.message] };
    },
  };
}

function baselineLint(ctx) {
  return {
    name: 'baseline',
    run() {
      const result = baselineState(ctx);
      return { ok: result.ok, lines: result.ok ? [] : [result.reason] };
    },
  };
}

/**
 * When the stored baseline ran, as a label: '' for a run after the last plan approval, else "at first plan approval" or "at an earlier plan approval".
 * <remarks>The baseline is not run again on a new proposal: its counts can be older than the tests of the repo.</remarks>
 */
function baselineWhen(ctx, record) {
  const at = Date.parse(record && record.at);
  if (!Number.isFinite(at)) return '';
  let times = [];
  try {
    times = require('../lib/store').events(ctx, { type: 'gate.approved' })
      .filter((event) => event.data && event.data.gate === 'plan').map((event) => Date.parse(event.t)).filter(Number.isFinite);
  } catch (err) {
    return '';
  }
  if (times.length === 0 || at > Math.max(...times)) return '';
  return at <= times[0] ? ' at first plan approval' : ' at an earlier plan approval';
}

function baselineLine(record, when) {
  if (!record) return 'baseline: none';
  const label = when ? `baseline${when} (not run again)` : 'baseline';
  if (record.kind === 'empty') return `${label}: empty (new product, nothing to run yet)`;
  const failed = record.failed || [];
  const tail = failed.length > 0 ? `${failed.length} failed at baseline (${names(failed)})` : '0 failed';
  return `${label}: ${record.total} tests, ${tail}, level ${record.level}`;
}

function planCheckLine(ctx) {
  let note = null;
  try {
    note = require('../lib/store').lastEvent(ctx, 'note.added', (event) => /^plan-check:/i.test(String((event.data || {}).text || '')));
  } catch (err) {
    note = null;
  }
  const text = note ? String(note.data.text).replace(/^plan-check:\s*/i, '').replace(/\s+/g, ' ').trim().slice(0, 120) : 'no note recorded';
  return `plan check: ${text}`;
}

function cardsLine(ctx, text) {
  const before = approved.text(ctx, 'plan', relOf(ctx));
  if (before === null) return null;
  const d = docdelta.delta(plandoc.split(before).tasks, plandoc.split(text).tasks);
  const ids = [...new Set(d.changed.concat(d.added, d.removed))];
  return `cards changed: ${ids.length > 0 ? names(ids) : 'none'}`;
}

/**
 * Card edits below the marker since the plan approval that weaken the plan: lines for "Weakened" of later gates.
 * @remarks A removed or withdrawn card, a card with no files line any more, and a card with new files globs count. A new card does not.
 */
function cardWeakened(ctx, text) {
  const before = approved.text(ctx, 'plan', relOf(ctx));
  if (before === null) return [];
  const used = text === undefined ? textOf(ctx) || '' : text;
  const now = new Map(plandoc.parseTasks(used).map((task) => [task.id, task]));
  const merged = new Map(plandoc.withdrawnTasks(used).map((item) => [item.id, item.mergedInto]));
  const out = [];
  for (const old of plandoc.parseTasks(before)) {
    const card = now.get(old.id);
    if (!card && merged.has(old.id)) {
      out.push(`card ${old.id} was withdrawn after the plan approval: merged into ${merged.get(old.id).join(', ') || 'no task'}`);
    } else if (!card) {
      out.push(`card ${old.id} was removed after the plan approval`);
    } else if (card.files.length === 0 && old.files.length > 0) {
      out.push(`card ${old.id} lost its files line after the plan approval: no scope check for it`);
    } else {
      const added = card.files.filter((glob) => !old.files.includes(glob));
      if (added.length > 0) out.push(`card ${old.id} files widened after the plan approval: ${names(added)}`);
    }
  }
  return out;
}

/** Why an approved card that is no task any more is not settled, or null: it needs "merged-into" with live tasks that cover every ID of it. */
function unsettled(old, withdrawn, tasks) {
  if (!withdrawn) return `${old.id} was deleted`;
  if (withdrawn.mergedInto.length === 0) return `${old.id} is withdrawn with no line "- merged-into: T-nnn"`;
  const homes = withdrawn.mergedInto.map((id) => tasks.find((task) => task.id === id));
  const gone = withdrawn.mergedInto.filter((id, index) => !homes[index]);
  if (gone.length > 0) return `${old.id} is merged into ${names(gone)}, which is not a task of the plan`;
  const lost = old.covers.filter((id) => !homes.some((task) => task.covers.includes(id)));
  return lost.length > 0 ? `${old.id} is merged into ${names(withdrawn.mergedInto)}, but the covers there do not name ${names(lost)}` : null;
}

/**
 * The cards of the approved plan that plan.md lost: [{ id, why }]. upTo: a milestone number, only cards up to it count.
 * @remarks A card with the title "(withdrawn)" whose work has a home in other tasks is no lost card.
 */
function removedCards(ctx, upTo) {
  const before = approved.text(ctx, 'plan', relOf(ctx));
  if (before === null) return [];
  const text = textOf(ctx) || '';
  const tasks = plandoc.parseTasks(text);
  const withdrawn = plandoc.withdrawnTasks(text);
  return plandoc.parseTasks(before)
    .filter((old) => upTo === undefined || Number((/^M(\d+)$/.exec(old.milestone || '') || [])[1]) <= upTo)
    .filter((old) => !tasks.some((task) => task.id === old.id))
    .map((old) => ({ id: old.id, why: unsettled(old, withdrawn.find((item) => item.id === old.id), tasks) }))
    .filter((item) => item.why !== null);
}

/** One line for lost cards: what is wrong and the two ways to settle it. */
function removedText(list) {
  const id = list[0].id;
  return `cards of the approved plan have no home: ${list.slice(0, MAX_NAMES).map((item) => item.why).join('; ')}${list.length > MAX_NAMES ? ` (+${list.length - MAX_NAMES} more)` : ''}. `
    + `Write the card back in plan.md, or withdraw it there: "### ${id} (withdrawn)" and below it "- merged-into: T-nnn" (the task whose covers name every ID of ${id}). This needs no /forge:change. Commit plan.md.`;
}

function baselineGaps(record) {
  if (!record || record.kind === 'empty') return [];
  const out = [];
  const cannot = record.cannotRun || [];
  if (record.level !== 'full') out.push(`baseline level ${record.level}${cannot.length > 0 ? `: cannot run ${names(cannot)}` : ''}`);
  const failed = record.failed || [];
  const flaky = record.flaky || [];
  if (failed.length === 1) out.push(`1 test failed at the baseline and stays excluded: ${failed[0]}`);
  if (failed.length > 1) out.push(`${failed.length} tests failed at the baseline and stay excluded: ${names(failed)}`);
  if (flaky.length > 0) out.push(`flaky at the baseline, ignored: ${names(flaky)}`);
  return out;
}

/** One line per rule that cards of more than one milestone name: its rows without a test wait for the last of them. */
function ruleSpanLines(ctx, text) {
  const spans = [...require('../lib/evidence').ruleMilestones(ctx, {}, plandoc.parseTasks(text)).entries()].filter(([, span]) => span.first !== span.last).sort();
  const lines = spans.slice(0, MAX_NAMES).map(([rule, span]) => `rule ${rule} is named by cards of ${span.first} to ${span.last}: at ${span.first} its rows without a test wait for ${span.last}. Name the row IDs in the tests of the milestone that proves them.`);
  if (spans.length > MAX_NAMES) lines.push(`... and ${spans.length - MAX_NAMES} more rules over more than one milestone`);
  return lines;
}

/** The lines of the red lints, at most MAX_REASONS. A lint that throws is red too. */
function redLines(lints) {
  const out = [];
  for (const lint of lints) {
    let result;
    try {
      result = lint.run() || {};
    } catch (err) {
      result = { ok: false, lines: [`${lint.name} lint: ${err && err.message ? err.message : err}`] };
    }
    if (result.ok || result.warn === true) continue;
    const lines = Array.isArray(result.lines) && result.lines.length > 0 ? result.lines : [`lint ${lint.name} is red`];
    out.push(...lines.map((line) => String(line).replace(/\s+/g, ' ').trim()));
  }
  return out.slice(0, MAX_REASONS);
}

function milestoneCount(text) {
  const numbers = plandoc.parseMilestones(text).map((item) => Number(/^M(\d+)$/.exec(item.id)[1]));
  return numbers.length > 0 ? Math.max(...numbers) : 0;
}

/** Gate "plan": the contract part of plan.md, above the marker line. Its approval unlocks code. */
module.exports = {
  documents(ctx) {
    return [{ path: relOf(ctx), part: 'contract' }].concat(docRels(ctx).slice(1).map((rel) => ({ path: rel })));
  },

  lints(ctx) {
    return [
      parts.changeLint(ctx),
      parts.committedLint(ctx, docRels(ctx)),
      planLint(ctx),
      tierLint(ctx),
      baselineLint(ctx),
      ...parts.optionalLints(ctx, [{ lib: 'signals', fn: 'lint', args: ['plan'] }]),
      ...parts.uiLints(ctx, 'planCheck'),
    ];
  },

  summary(ctx) {
    const text = textOf(ctx) || '';
    const lines = plandoc.summaryLines(text);
    const record = baseline.read(ctx);
    const tier = tiercheck.recheck(ctx);
    const cut = plandoc.split(text);
    const head = `plan.md contract part: marker at line ${cut.markerLine === null ? '?' : cut.markerLine}`;
    const extra = lines.slice(2).concat(baselineLine(record, baselineWhen(ctx, record)), `${planCheckLine(ctx)}.  tier check: ${tier.ok ? `${tier.tier} is right` : tier.message}`);
    const cards = cardsLine(ctx, text);
    extra.push(...ruleSpanLines(ctx, text));
    return {
      what: [head].concat(lines.slice(0, 2)),
      extra: cards ? extra.concat(cards) : extra,
      sourcesNotChecked: parts.sourcesNotChecked(ctx),
      weakened: plandoc.weakened(text).concat(parts.acceptedTargets(ctx)),
      notVerified: baselineGaps(record),
      veto: [],
    };
  },

  /**
   * May the user approve the gate now: { ok, reason, extras }.
   * @remarks Runs the lints of the gate again, as propose does: a document or a state that turned red after the proposal refuses.
   */
  canApprove(ctx) {
    if (parts.ownState(ctx, 'design') !== 'approved') return { ok: false, reason: NEEDS_DESIGN };
    const state = baselineState(ctx);
    if (!state.ok) return { ok: false, reason: state.reason };
    const red = redLines(module.exports.lints(ctx));
    if (red.length > 0) return { ok: false, reason: red.join('; ') };
    return { ok: true, reason: '', extras: { milestones: milestoneCount(textOf(ctx) || '') } };
  },

  baselineLint,
  baselineState,
  cardWeakened,
  removedCards,
  removedText,
};
