'use strict';
const lib = require('../lib/entrylib');

/** The reason why /forge:attack cannot run here: { reason, hint } or null. Writes nothing. */
function refusal(ctx, argv, input) {
  return lib.refusalOf(ctx, 'attack', lib.textOf(input), ['broken', 'guide:attack']);
}

/** Entry of /forge:attack: the state line, the typed focus, then the data targets and the guide. */
function run(ctx, argv, input) {
  const text = lib.textOf(input);
  const no = refusal(ctx, argv, input);
  if (no) return lib.stopWith(ctx, no);
  lib.saveDraft(ctx, 'attack', text, input && input.session);
  ctx.out.line(ctx.feature ? lib.featureLine(ctx) : 'No feature. Paper attack (attacker mode paper): read only, no file is written.');
  ctx.out.lines(lib.textLines(text));
  ctx.out.line('First step: run `forgectl targets`, then `forgectl guide attack`');
  return 0;
}

module.exports = { name: 'attack', run, refusal };
