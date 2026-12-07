'use strict';
const lib = require('../lib/entrylib');

/** The reason why /forge:review cannot run here: { reason, hint } or null. Writes nothing. */
function refusal(ctx, argv, input) {
  return lib.refusalOf(ctx, 'review', lib.textOf(input), ['broken', 'guide:review']);
}

/** Entry of /forge:review: the state line, the typed range or paths, and the guide. Works with and without a feature. */
function run(ctx, argv, input) {
  const text = lib.textOf(input);
  const no = refusal(ctx, argv, input);
  if (no) return lib.stopWith(ctx, no);
  lib.saveDraft(ctx, 'review', text, input && input.session);
  ctx.out.line(ctx.feature ? lib.featureLine(ctx) : 'No feature. Standalone review. Nothing is recorded.');
  ctx.out.lines(lib.textLines(text));
  ctx.out.line('First step: run `forgectl guide review`');
  return 0;
}

module.exports = { name: 'review', run, refusal };
