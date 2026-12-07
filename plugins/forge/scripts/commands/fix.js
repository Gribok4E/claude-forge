'use strict';
const store = require('../lib/store');

const USAGE = 'forgectl fix open <ci|comments|bug> [--ref <text>]';
const KINDS = ['ci', 'comments', 'bug'];
const REF_CHARS = 120;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

/** Parse "open <kind> [--ref <text>]": { kind, ref }. Throws a refusal with exit 2. */
function parseArgs(argv) {
  if (argv[0] !== 'open') throw refusal(2, 'forgectl fix: usage: ' + USAGE);
  const kind = argv[1];
  if (!KINDS.includes(kind)) throw refusal(2, 'fix: say what came back: ci, comments or bug.');
  const rest = argv.slice(2);
  if (rest.length === 0) return { kind, ref: null };
  if (rest[0] !== '--ref') throw refusal(2, `forgectl fix: unknown argument "${rest[0]}". usage: ${USAGE}`);
  const ref = rest.slice(1).join(' ').replace(/\s+/g, ' ').trim();
  if (ref === '') throw refusal(2, 'forgectl fix: --ref needs a text.');
  return { kind, ref: ref.slice(0, REF_CHARS) };
}

/** True when the user approved something that was built: a milestone, or the gate finish. */
function delivered(control) {
  const gates = control.gates || {};
  if (control.state === 'done') return true;
  if (gates.finish && gates.finish.approved) return true;
  if (control.tier === 'S') return false;
  return Object.keys(gates).some((name) => /^m\d+$/.test(name) && gates[name] && gates[name].approved);
}

/** The number of the open fix, or null. */
function openFix(ctx) {
  const events = store.events(ctx, { type: ['fix.opened', 'fix.closed'] });
  const last = events[events.length - 1];
  return last && last.type === 'fix.opened' ? last.data.n : null;
}

function finishedOn(ctx) {
  const event = store.lastEvent(ctx, 'gate.approved', (e) => e.data.gate === 'finish');
  return event && typeof event.t === 'string' ? event.t.slice(0, 10) : null;
}

function baseLine(ctx) {
  try {
    const state = require('../lib/gitrules').baseState(ctx);
    if (!state.known) return 'base: not known in this repository: run forgectl base';
    return `base: behind ${state.behind}` + (state.behind > 0 ? ' -> run forgectl base and ask the user about a sync' : '');
  } catch (err) {
    return 'base: not checked: run forgectl base';
  }
}

function run(ctx, argv) {
  const args = parseArgs(argv);
  if (!ctx.feature) {
    throw refusal(3, 'fix: no forge feature on this branch. Cloned repo or second machine: type /forge:approve adopt. Bug in merged code: type /forge:start <bug text>.');
  }
  const control = store.control(ctx);
  if (!delivered(control)) throw refusal(1, 'fix: nothing is delivered yet. Write the feedback in chat: forge treats it as rework.');
  const open = openFix(ctx);
  if (open !== null) throw refusal(1, `fix: F${open} is open. Finish it first (forgectl guide fix).`);
  const n = store.events(ctx, { type: 'fix.opened' }).length + 1;
  const wasDone = control.state === 'done';
  const finished = finishedOn(ctx);
  if (wasDone) store.setState(ctx, 'reopened', { reason: 'fix', n });
  ctx.append('fix.opened', { n, kind: args.kind, ref: args.ref, tree: ctx.live.tree() });
  ctx.out.line(`fix F${n} opened: ${args.kind}` + (args.ref ? ` (ref "${args.ref}")` : ''));
  ctx.out.line(wasDone
    ? `branch ${ctx.branch || '(detached)'}, finished${finished ? ' on ' + finished : ''}, reopened: the fix ends with a new /forge:approve finish`
    : `branch ${ctx.branch || '(detached)'}, not finished yet: the fix is recorded and the build goes on`);
  ctx.out.line(baseLine(ctx));
  if (control.tier === 'S') ctx.out.line(`tier S: the fix cards go into ${ctx.feature.docsRel}/fixes.md (milestone finish, covers: FD-nnn); spec.md stays as approved`);
  ctx.out.line('next: forgectl guide fix   (record each comment as a finding first)');
  return 0;
}

module.exports = {
  name: 'fix',
  summary: 'Open a fix round after the pull request: CI failed, people commented, or a bug came back',
  usage: USAGE,
  needs: { repo: true, feature: false, alive: 'armed' },
  run,
  parseArgs,
  delivered,
  openFix,
  KINDS,
};
