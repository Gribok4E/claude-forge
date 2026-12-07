'use strict';
const lib = require('../lib/entrylib');

/** The reason why /forge:change cannot run here: { reason, hint } or null. Writes nothing. */
function refusal(ctx, argv, input) {
  return lib.refusalOf(ctx, 'change', lib.textOf(input), ['broken', 'feature', 'active', 'text', 'guide:change']);
}

/** Entry of /forge:change: saves the typed change for `forgectl change open` and names the guide. */
function run(ctx, argv, input) {
  const text = lib.textOf(input);
  const no = refusal(ctx, argv, input);
  if (no) return lib.stopWith(ctx, no);
  lib.saveDraft(ctx, 'change', text, input && input.session);
  ctx.out.line(lib.featureLine(ctx));
  ctx.out.lines(lib.textLines(text));
  ctx.out.line('First step: run `forgectl guide change`. The text is saved: `forgectl change open` reads it.');
  return 0;
}

module.exports = { name: 'change', run, refusal };
