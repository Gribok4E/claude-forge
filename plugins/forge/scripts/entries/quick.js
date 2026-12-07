'use strict';
const lib = require('../lib/entrylib');

const LIMITS = 'Quick change. No documents, no gate. Limits: 5 files, 150 changed lines.';
const DONE_HINT = 'The feature is finished. The user switches to another branch for a quick change.';

function isOpenQuick(ctx) {
  return Boolean(ctx.feature) && ctx.feature.control.kind === 'quick' && ctx.feature.control.state !== 'done';
}

function blocks(ctx) {
  return Boolean(ctx.feature) && ctx.feature.control.kind !== 'quick';
}

/** The reason why /forge:quick cannot run here: { reason, hint } or null. Writes nothing. */
function refusal(ctx, argv, input) {
  const text = lib.textOf(input);
  const broken = lib.refusalOf(ctx, 'quick', text, ['broken']);
  if (broken) return broken;
  if (blocks(ctx)) {
    return lib.refuse(`this branch has the feature ${ctx.feature.name}. A quick change is not allowed here`,
      ctx.feature.control.state === 'done' ? DONE_HINT : 'The user types: /forge:change <text>, or switches to another branch.');
  }
  return lib.refusalOf(ctx, 'quick', text, (isOpenQuick(ctx) ? [] : ['text']).concat(['machine', 'guide:quick']));
}

/** Entry of /forge:quick: refused on a branch with a feature, also a finished one; else saves the text and names the guide. */
function run(ctx, argv, input) {
  const text = lib.textOf(input);
  const no = refusal(ctx, argv, input);
  if (no) return lib.stopWith(ctx, no);
  lib.saveDraft(ctx, 'quick', text, input && input.session);
  ctx.out.line(LIMITS);
  if (isOpenQuick(ctx)) ctx.out.line(`A quick change is open on this branch: ${ctx.feature.name}.`);
  ctx.out.lines(lib.textLines(text));
  ctx.out.line('First step: run `forgectl guide quick`');
  return 0;
}

module.exports = { name: 'quick', run, refusal, LIMITS };
