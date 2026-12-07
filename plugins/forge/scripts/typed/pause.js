'use strict';

function refusal(code, text) {
  return { ok: false, code, text };
}

function precheck(args) {
  return args.length > 0 ? refusal('T10', 'takes only names and IDs. Example: /forge:pause') : null;
}

/** /forge:pause: switch the gate off for the feature of this branch. */
function run(ctx) {
  const branch = ctx.branch || '(detached)';
  if (ctx.lookup && (ctx.lookup.error || ctx.lookup.ambiguous)) {
    return refusal('T14', 'the forge record of this branch is damaged or not clear. Nothing changed. Run /forge:doctor.');
  }
  if (!ctx.feature) {
    return refusal('T02', `no forge feature on this branch (${branch}). Start one with /forge:start, or adopt with /forge:approve adopt.`);
  }
  const control = ctx.feature.control;
  if (control.damaged) return refusal('T14', 'the forge record of this branch is damaged or not clear. Nothing changed. Run /forge:doctor.');
  if (control.state === 'paused') return refusal('T11', 'already paused.');
  if (control.state !== 'armed') return refusal('T14', `the feature is "${control.state}". Only an active feature can be paused.`);
  require('../lib/store').setState(ctx, 'paused');
  return { ok: true, head: ` feature ${ctx.feature.name}. The gate is off on branch ${branch}. /forge:start resumes it.`, lines: [] };
}

module.exports = { name: 'pause', usage: 'usage: /forge:pause', example: '/forge:pause', precheck, run };
