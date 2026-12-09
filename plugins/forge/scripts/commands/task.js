'use strict';
const taskloop = require('../lib/taskloop');

const USAGE = 'forgectl task start <T> | red <T> [--unchanged <IDs> --decision D-nnn] | green <T> | hold <M> --from <dir> [--unchanged <IDs> --decision D-nnn] | reopen-test <file> --reason "<text, 10+ characters>" [--decision D-nnn] | retry <T> --decision D-nnn';
const TASK = /^T-\d{3}$/;
const MILESTONE = /^[Mm]\d{1,2}$/;
const DECISION = /^D-\d{3}$/;
const REFUSAL_CODES = new Set(['EREFUSED', 'ENOTASK', 'ENOPLAN']);
const FLAGS = { red: ['unchanged', 'decision'], hold: ['from', 'unchanged', 'decision'], 'reopen-test': ['reason', 'decision'], retry: ['decision'] };

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage(text) {
  return refusal(2, `forgectl task: ${text}. usage: ${USAGE}`);
}

/** Parse the arguments: { sub, target, from, reason, decision, unchanged }. Throws a refusal with exit 2. */
function parseArgs(argv) {
  const list = Array.isArray(argv) ? argv : [];
  const sub = list[0];
  if (!['start', 'red', 'green', 'hold', 'reopen-test', 'retry'].includes(sub)) throw usage(sub ? `unknown sub-command "${sub}"` : 'a sub-command is needed');
  const args = { sub, target: null, from: null, reason: null, decision: null, unchanged: null };
  const allowed = FLAGS[sub] || [];
  for (let i = 1; i < list.length; i += 1) {
    const word = String(list[i]);
    const name = word.startsWith('--') ? word.slice(2) : null;
    if (name === null) {
      if (args.target !== null) throw usage(`"${word}" is one argument too many`);
      args.target = word;
    } else if (allowed.includes(name)) {
      const value = list[i + 1];
      if (value === undefined || String(value).startsWith('--')) throw usage(`--${name} needs a value`);
      args[name] = String(value);
      i += 1;
    } else {
      throw usage(`unknown option "${word}"`);
    }
  }
  if (args.target === null) throw usage(sub === 'hold' ? 'a milestone is needed' : sub === 'reopen-test' ? 'a file is needed' : 'a task id is needed');
  if (['start', 'red', 'green', 'retry'].includes(sub) && !TASK.test(args.target)) throw usage(`"${args.target}" is not a task id (T-nnn)`);
  if (sub === 'hold' && !MILESTONE.test(args.target)) throw usage(`"${args.target}" is not a milestone (M<n>)`);
  if (sub === 'hold' && args.from === null) throw usage('--from <dir> is needed');
  if (args.decision !== null && !DECISION.test(args.decision)) throw usage(`"${args.decision}" is not a decision id (D-nnn)`);
  if (sub === 'retry' && args.decision === null) throw usage('--decision D-nnn is needed');
  if (['red', 'hold'].includes(sub) && (args.unchanged === null) !== (args.decision === null)) throw usage('--unchanged and --decision D-nnn go together');
  if (args.unchanged !== null) args.unchanged = args.unchanged.split(/[,\s]+/).filter(Boolean);
  return args;
}

/**
 * The change that hit a red task after its red run, while no frozen test of the task was reopened since: { change, files } or null.
 * @remarks Such a red run proves the old text of the changed IDs, so task green must not count it.
 */
function changedSinceRed(ctx, id) {
  const store = require('../lib/store');
  let hit = null;
  for (const event of store.events(ctx, { type: ['change.assessed', 'test.reopened'] })) {
    const d = event.data || {};
    if (event.type === 'change.assessed' && Array.isArray(d.redTasks) && d.redTasks.includes(id)) hit = d.id || '(no id)';
    else if (event.type === 'test.reopened' && d.task === id) hit = null;
  }
  if (hit === null) return null;
  const task = ctx.feature && ctx.feature.control.tasks ? ctx.feature.control.tasks[id] : null;
  return { change: hit, files: Object.keys((task && task.tests) || {}).sort() };
}

/** The refusal text for a task whose red run is older than a change of its IDs. */
function changedText(id, found) {
  const file = found.files[0] || '<file>';
  return `forgectl task green ${id}: change ${found.change} changed the IDs of ${id} after its red run. The old red test is no proof. `
    + `Rewrite the test: forgectl task reopen-test ${file} --reason "change ${found.change}: <why>", then forgectl task red ${id} again.`;
}

function call(ctx, args) {
  if (args.sub === 'green' && ctx.feature) {
    const found = changedSinceRed(ctx, args.target);
    if (found) throw refusal(1, changedText(args.target, found));
  }
  if (args.sub === 'start') return taskloop.start(ctx, args.target);
  if (args.sub === 'red') return taskloop.red(ctx, args.target, args.unchanged ? { unchanged: args.unchanged, decision: args.decision } : undefined);
  if (args.sub === 'green') return taskloop.green(ctx, args.target);
  if (args.sub === 'hold') return taskloop.hold(ctx, args.target, args.from, args.unchanged ? { unchanged: args.unchanged, decision: args.decision } : undefined);
  if (args.sub === 'retry') return taskloop.retry(ctx, args.target, args.decision);
  return taskloop.reopenTest(ctx, args.target, { reason: args.reason, decision: args.decision });
}

async function run(ctx, argv) {
  const args = parseArgs(argv);
  let result;
  try {
    result = await call(ctx, args);
  } catch (err) {
    if (err && REFUSAL_CODES.has(err.code)) throw refusal(1, err.message);
    throw err;
  }
  ctx.out.lines(result.lines);
  return 0;
}

module.exports = {
  name: 'task',
  summary: 'The task loop: start a task, record the red run, record the green run, store held tests',
  usage: USAGE,
  run,
  parseArgs,
  changedSinceRed,
  changedText,
};
