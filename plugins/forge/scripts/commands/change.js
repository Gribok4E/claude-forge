'use strict';
const changeimpact = require('../lib/changeimpact');
const state = require('../lib/state');
const tiercheck = require('../lib/tiercheck');

const USAGE = 'forgectl change open <D-nnn> | impact | status | revert <spec.md|design.md|plan.md> | tier <M|L>';
const MAX_IDS = 8;
const REFUSED = new Set(['ECHANGE_NOTHING', 'ECHANGE_OPEN', 'ECHANGE_ROW', 'ECHANGE_NONE', 'ECHANGE_NOCOPY']);
const USAGE_CODES = new Set(['ECHANGE_ID', 'ECHANGE_FILE']);

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl change: usage: ' + USAGE);
}

function guarded(fn) {
  try {
    return fn();
  } catch (err) {
    if (REFUSED.has(err.code)) throw refusal(1, err.message);
    if (USAGE_CODES.has(err.code)) throw refusal(2, `${err.message} Usage: ${USAGE}`);
    throw err;
  }
}

function listText(items) {
  if (!items || items.length === 0) return 'none';
  const shown = items.slice(0, MAX_IDS).join(', ');
  return items.length > MAX_IDS ? `${shown} (+${items.length - MAX_IDS} more)` : shown;
}

function headLine(record) {
  return `change ${record.id}: "${record.text || ''}"`;
}

function proposeOrder(gates) {
  return gates.map((gate, i) => (i === 0 ? '' : 'then ') + 'forgectl propose ' + gate).join(', ');
}

function docsLine(ctx, gates) {
  const docs = ctx.feature.docsRel;
  const names = ctx.feature.control.tier === 'S' ? ['spec.md'] : ['spec.md', 'design.md', 'plan.md'].filter((name) => gates.includes(name.slice(0, -3)));
  return `you may edit now, from the top down: ${names.map((name) => `${docs}/${name}`).join(', ')}`;
}

// #region Lines

/** The printed lines of `change open`. */
function openLines(ctx, record) {
  return [
    headLine(record),
    `approved gates: ${listText(record.approvedAtOpen)}`,
    docsLine(ctx, record.approvedAtOpen),
    'Change only what the request needs. Edit the documents first: code locks as soon as an approved document differs from its approved text.',
    'next: forgectl change impact',
  ];
}

function taskText(task) {
  const state = task.state === 'green' ? 'done' : task.state;
  return `${task.id} (${state}${task.stale ? ', evidence now out of date' : ''})`;
}

function milestoneText(ctx, id) {
  const gate = ctx.feature.control.gates[id.toLowerCase()];
  return gate && gate.approved ? `${id} (approved: verify it again)` : `${id} (open)`;
}

/** True when the plan was never approved: its first approval checks the new rows. */
function rowLater(ctx, impact) {
  return ctx.feature.control.tier !== 'S' && impact.unplanned.length === 0;
}

function rowLine(ctx, impact) {
  const small = ctx.feature.control.tier === 'S';
  return `before forgectl propose ${small ? 'spec' : 'plan'}: write the coverage row and the task of ${listText(impact.uncovered)} in ${small ? 'spec.md' : 'plan.md, commit it'}, run forgectl change impact again`;
}

/** The printed lines of `change impact`. */
function impactLines(ctx, result) {
  const record = result.change;
  const impact = result.impact;
  if (result.empty) return [`Change ${record.id} is empty: all documents equal their approved text.`, 'Task cards below the marker of plan.md need no change and no new approval: edit them and commit.', 'change: closed', 'next: forgectl next'];
  const lines = [headLine(record)];
  const gateOf = (name) => {
    const doc = changeimpact.changedDocs(ctx).find((item) => item.rel.endsWith('/' + name) || item.rel === name);
    return doc ? `${name}${doc.part === 'contract' ? ' contract' : ''} (gate ${doc.gate})` : name;
  };
  lines.push(`documents changed: ${impact.docs.map(gateOf).join(', ') || 'none'}`);
  lines.push(`IDs changed: ${listText(impact.changed)}; added: ${listText(impact.added)}; removed: ${listText(impact.removed)}`);
  if (impact.editorial > 0) lines.push(`text without an ID changed: ${impact.editorial} ${impact.editorial === 1 ? 'part' : 'parts'}`);
  if (impact.cards.length > 0) lines.push(`cards changed (not under the hash): ${listText(impact.cards)}`);
  const needed = impact.uncovered.length > 0 ? `; new coverage row and task needed for ${listText(impact.uncovered)}` : '';
  lines.push(`tasks affected: ${listText(impact.tasks.map(taskText))}${needed}`);
  const frozenNow = Object.keys(state.frozen(ctx.feature.control));
  for (const file of impact.frozenTests.slice(0, 5)) {
    if (frozenNow.includes(file)) lines.push(`test to rewrite (frozen): ${file}  -> forgectl task reopen-test ${file} --reason "change ${record.id}"`);
    else lines.push(`test to rewrite: ${file}`);
  }
  if (impact.frozenTests.length > 5) lines.push(`... and ${impact.frozenTests.length - 5} more tests: forgectl change status`);
  lines.push(`milestones affected: ${listText(impact.milestones.map((id) => milestoneText(ctx, id)))}`);
  if (impact.rebuild.length > 0) lines.push(`rebuild after the approvals: ${impact.rebuild.join(', ')}`);
  lines.push(`approve again, in this order: ${proposeOrder(impact.gates)}`);
  if (impact.uncovered.length > 0 && !rowLater(ctx, impact)) lines.push(rowLine(ctx, impact));
  lines.push('Each proposal shows only the delta. Stop after each one: the user types the line that propose prints.');
  return lines;
}

/** The new IDs that hold gate plan. The stored impact run names them for a change of forge 1.1.0. */
function openIds(ctx) {
  const marked = state.uncoveredIds(ctx.feature.control, 'plan');
  const record = changeimpact.current(ctx);
  return marked.length > 0 ? marked : (record && record.impact && record.impact.uncovered) || [];
}

function waitingText(ctx, item) {
  if (item.own === 'uncovered') return `${item.gate} (no coverage row for ${listText(openIds(ctx))})`;
  const words = { stale: 'changed after approval', redo: 'changed after it was presented', proposed: 'waiting for approval', none: 'not approved' };
  return `${item.gate} (${words[item.own] || item.own})`;
}

function nextOf(ctx, info) {
  if (!info.fresh.ok) return 'forgectl change impact';
  const first = info.waiting[0];
  if (!first) return 'forgectl change impact';
  if (first.own === 'uncovered') return state.rowText(openIds(ctx));
  return first.own === 'proposed' ? `the user types ${state.approveLine(ctx.feature.control.gates[first.gate], first.gate)}` : `forgectl propose ${first.gate}`;
}

/** The printed lines of `change status`. */
function statusLines(ctx, info) {
  const record = info.change;
  if (!record) return ['change: none', 'An approved document changes only with /forge:change <text>.'];
  if (info.closedNow) return [`change ${record.id}: closed (every gate holds its approved text again)`, 'next: forgectl next'];
  if (!info.open) return [`change ${record.id}: closed (${record.reason || 'approved'})`, 'next: forgectl next'];
  const lines = [headLine(record), `state: open since ${String(record.openedAt || '').slice(0, 10)}`];
  lines.push(`gates closed by a changed document: ${listText(info.waiting.map((item) => waitingText(ctx, item)))}`);
  if (!info.fresh.ok) lines.push(info.fresh.msg);
  const frozen = (record.impact && record.impact.frozenTests) || [];
  if (frozen.length > 0) lines.push(`tests to rewrite: ${listText(frozen)}`);
  lines.push(`next: ${nextOf(ctx, info)}`);
  return lines;
}

// #endregion

// #region Sub-commands

function open(ctx, args) {
  if (args.length !== 1) throw usage();
  const record = guarded(() => changeimpact.open(ctx, args[0]));
  ctx.out.lines(openLines(ctx, record));
  return 0;
}

function impact(ctx, args) {
  if (args.length !== 0) throw usage();
  const result = guarded(() => changeimpact.assess(ctx));
  ctx.out.lines(impactLines(ctx, result));
  return 0;
}

function status(ctx, args) {
  if (args.length !== 0) throw usage();
  ctx.out.lines(statusLines(ctx, changeimpact.status(ctx)));
  return 0;
}

function revert(ctx, args) {
  if (args.length !== 1) throw usage();
  const done = guarded(() => changeimpact.revert(ctx, args[0]));
  const what = done.part === 'contract' ? 'the contract part above the marker (the task cards stay)' : 'the whole file';
  ctx.out.lines([`reverted: ${ctx.feature.docsRel}/${done.file} holds the text approved at gate ${done.gate} again: ${what}`, 'next: forgectl status']);
  return 0;
}

function tier(ctx, args) {
  if (args.length !== 1) throw usage();
  const result = tiercheck.move(ctx, args[0]);
  if (!result.ok) throw refusal(1, result.msg);
  ctx.out.line(result.msg);
  return 0;
}

const SUBS = { open, impact, status, revert, tier };

// #endregion

module.exports = {
  name: 'change',
  summary: 'Open a change of approved documents, show its impact and state, undo an edit, raise the tier',
  usage: USAGE,
  needs: { repo: true, feature: true, alive: 'armed' },
  openLines,
  impactLines,
  statusLines,
  run(ctx, argv) {
    const args = Array.isArray(argv) ? argv : [];
    const sub = SUBS[args[0]];
    if (!sub) throw usage();
    return sub(ctx, args.slice(1));
  },
};
