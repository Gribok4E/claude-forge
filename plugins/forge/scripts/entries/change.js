'use strict';
const lib = require('../lib/entrylib');

/** The open change of the feature, or null. A change file that cannot be read counts as no change. */
function openChange(ctx) {
  try {
    const record = require('../lib/changeimpact').current(ctx);
    return record && record.state === 'open' ? record : null;
  } catch (err) {
    return null;
  }
}

/** The reason why /forge:change cannot run here: { reason, hint } or null. Writes nothing. */
function refusal(ctx, argv, input) {
  const no = lib.refusalOf(ctx, 'change', lib.textOf(input), ['broken', 'feature', 'active', 'text', 'guide:change']);
  if (no) return no;
  const open = openChange(ctx);
  if (open) return lib.refuse(`change ${open.id || '(no id)'} is still open, finish it first`, 'One change at a time. Claude runs: forgectl change status. The user types the new change again after it prints closed.');
  return null;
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
