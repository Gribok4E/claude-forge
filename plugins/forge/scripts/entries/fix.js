'use strict';
const lib = require('../lib/entrylib');

const KINDS = ['ci', 'comments', 'bug'];

function kindOf(text) {
  const first = text.trim().split(/\s+/)[0].toLowerCase().replace(/[:,.;!]+$/, '');
  return KINDS.includes(first) ? first : null;
}

/** The reason why /forge:fix cannot run here: { reason, hint } or null. Writes nothing. */
function refusal(ctx, argv, input) {
  return lib.refusalOf(ctx, 'fix', lib.textOf(input), ['broken', 'text', 'machine', 'guide:fix']);
}

/** Entry of /forge:fix: the state line, the kind (first word: ci, comments or bug), the typed text and the guide. */
function run(ctx, argv, input) {
  const text = lib.textOf(input);
  const no = refusal(ctx, argv, input);
  if (no) return lib.stopWith(ctx, no);
  lib.saveDraft(ctx, 'fix', text, input && input.session);
  const kind = kindOf(text);
  ctx.out.line(ctx.feature ? lib.featureLine(ctx) : 'No feature. A fix outside a feature: nothing is recorded.');
  ctx.out.line(kind ? `Kind: ${kind}` : `Kind: not named. Ask the user which one: ${KINDS.join(', ')}.`);
  ctx.out.lines(lib.textLines(text));
  ctx.out.line('First step: run `forgectl guide fix`');
  return 0;
}

module.exports = { name: 'fix', run, refusal, KINDS };
