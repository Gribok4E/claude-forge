'use strict';
const evidence = require('../lib/evidence');
const taskloop = require('../lib/taskloop');

const USAGE = 'forgectl rework [<M>|finish] --reason "<the feedback of the user in one line>"';
const TARGET = /^([Mm]\d{1,2}|finish)$/;
const MAX_REWORKS = 3;
const REASON_CHARS = 300;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage(text) {
  return refusal(2, `forgectl rework: ${text}. usage: ${USAGE}`);
}

/** Parse the arguments: { target, reason }. Throws a refusal with exit 2; a missing reason is exit 1. */
function parseArgs(argv) {
  const list = (Array.isArray(argv) ? argv : []).map(String);
  const args = { target: null, reason: null };
  for (let i = 0; i < list.length; i += 1) {
    const word = list[i];
    if (word === '--reason') {
      if (list[i + 1] === undefined) throw usage('--reason needs a value');
      args.reason = list[i + 1];
      i += 1;
    } else if (word.startsWith('--')) {
      throw usage(`unknown option "${word.slice(0, 40)}"`);
    } else if (args.target !== null) {
      throw usage(`"${word.slice(0, 40)}" is one argument too many`);
    } else if (!TARGET.test(word)) {
      throw usage(`"${word.slice(0, 40)}" is not a milestone (M<n> or finish)`);
    } else {
      args.target = word;
    }
  }
  return args;
}

function targetOf(ctx, given) {
  if (given !== null) return evidence.milestoneNumber(given);
  const state = ctx.state();
  if (typeof state.milestone === 'number') return state.milestone;
  return state.phase === 'finish' || ctx.feature.control.tier === 'S' ? 'finish' : null;
}

function nextLines(m, label, control) {
  if (m === 'finish') {
    const last = Number(control.milestones) || 0;
    const where = control.tier === 'S' || last === 0 ? 'in the part "Plan" of spec.md' : `below the marker in plan.md: milestone M${last}, the last milestone`;
    return [
      'next:',
      ` 1 add a task card for the case of the user (${where})`,
      ' 2 forgectl task start <T>   write a test that fails for the case of the user   forgectl task red <T>',
      ' 3 fix, forgectl task green <T>, commit',
      ' 4 forgectl verify --final, then forgectl propose finish',
    ];
  }
  return [
    'next:',
    ` 1 add a task card below the marker in plan.md: milestone ${label}, covers the AC of the case of the user`,
    ' 2 forgectl task start <T>   write a test that fails for the case of the user   forgectl task red <T>',
    ' 3 fix, forgectl task green <T>, commit',
    ' 4 forgectl guide milestone   (review of the fix, verify, guide update, propose again)',
  ];
}

/** forgectl rework: record the feedback of the user on a proposed milestone. The evidence of the milestone becomes stale and the proposal is withdrawn. */
function run(ctx, argv) {
  const args = parseArgs(argv);
  const reason = String(args.reason || '').replace(/\s+/g, ' ').trim();
  if (reason === '') throw refusal(1, '--reason is required');
  const control = ctx.feature.control;
  const m = targetOf(ctx, args.target);
  if (m === null) throw refusal(1, 'nothing to rework: every milestone is approved. Use /forge:fix or /forge:change.');
  const label = m === 'finish' ? 'finish' : `M${m}`;
  const gate = m === 'finish' ? 'finish' : 'm' + m;
  if (m !== 'finish' && (control.tier === 'S' || m > (Number(control.milestones) || 0))) throw refusal(1, `the plan has no milestone ${label}`);
  if (control.gates[gate] && control.gates[gate].approved) throw refusal(1, `nothing to rework: ${label} is approved. Use /forge:fix or /forge:change.`);
  const tasks = Object.values(taskloop.state(ctx).tasks);
  const finished = tasks.some((task) => (m === 'finish' || evidence.milestoneNumber(task.milestone) === m) && ['done', 'green'].includes(task.state));
  if (!finished) throw refusal(1, `${label} has no finished task`);
  const count = (Number(control.rework && control.rework[String(m)]) || 0) + 1;
  ctx.append('rework.started', { milestone: m, reason: reason.slice(0, REASON_CHARS), count });
  const lines = [`${label} rework ${count} recorded. Evidence of ${label} is stale. The proposal of gate ${gate} is withdrawn.`];
  if (count >= MAX_REWORKS) lines.push(`STOP: three rejections of ${label}. Do not patch again. Ask the user what is wrong at the root.`);
  else lines.push(...nextLines(m, label, control));
  try {
    require('../lib/verifymd').write(ctx);
  } catch (err) {
    lines.push(`verify.md was not updated: ${String(err.message).slice(0, 120)}`);
  }
  ctx.out.lines(lines);
  return 0;
}

module.exports = {
  name: 'rework',
  summary: 'Record the feedback of the user on a proposed milestone: stale evidence, withdrawn proposal',
  usage: USAGE,
  run,
  parseArgs,
  MAX_REWORKS,
};
