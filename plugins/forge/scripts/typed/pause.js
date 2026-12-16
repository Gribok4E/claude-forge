'use strict';

function refusal(code, text) {
  return { ok: false, code, text };
}

function precheck(args) {
  return args.length > 0 ? refusal('T10', 'pause takes no argument. Type: /forge:pause') : null;
}

/** /forge:pause: switch the gate off for the feature of this branch. */
function run(ctx) {
  const branch = ctx.branch || '(detached)';
  if (ctx.lookup && ctx.lookup.error) return refusal('T14', 'the forge registry of this repository is damaged. Nothing changed. Claude runs: forgectl doctor --repair');
  if (ctx.lookup && ctx.lookup.ambiguous) return refusal('T14', 'more than one forge feature fits this branch. Nothing changed. Run /forge:doctor.');
  if (!ctx.feature) {
    return refusal('T02', `no forge feature on this branch (${branch}). Start one with /forge:start, or adopt with /forge:approve adopt.`);
  }
  const control = ctx.feature.control;
  const moved = ctx.lookup && ctx.lookup.moved;
  if (moved && moved.empty) {
    require('../lib/pins').release(ctx.personal, ctx.repo);
    return { ok: true, head: ` this folder. It no longer belongs to the feature ${ctx.feature.name}, whose own git folder stays gated. The gate is off here.`, lines: [] };
  }
  if (control.damaged) {
    const name = ctx.feature.name;
    return refusal('T14', `the forge record of feature ${name} is damaged. Nothing changed. Claude runs: forgectl propose adopt ${name}, then you type /forge:approve adopt.`);
  }
  if (control.state === 'paused') return refusal('T11', 'already paused.');
  if (control.state !== 'armed') return refusal('T14', `the feature is "${control.state}". Only an active feature can be paused.`);
  require('../lib/store').setState(ctx, 'paused');
  return { ok: true, head: ` feature ${ctx.feature.name}. The gate is off on branch ${branch}. /forge:start resumes it.`, lines: [] };
}

module.exports = { name: 'pause', usage: 'usage: /forge:pause', example: '/forge:pause', precheck, run };
