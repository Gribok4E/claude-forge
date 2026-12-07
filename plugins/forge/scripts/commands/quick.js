'use strict';
const quick = require('../lib/quick');

const USAGE = 'forgectl quick start | forgectl quick check';
const NO_QUICK = 'quick: no quick change on this branch. The user types: /forge:quick <text>';
const MAX_RED = 3;
const WAY_OUT = 'This is not a quick change. Stop and tell the user. The user types: /forge:start <idea> on a new branch.';

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function featureText(err) {
  return `quick: ${err.message}. A quick change is not allowed here. The user types: /forge:change <text>, or switches to another branch.`;
}

/** Map an error of lib/quick to a refusal with an exit code. Unknown errors pass. */
function refusalOf(err) {
  if (err.code === 'EFEATURE') return refusal(1, featureText(err));
  if (err.code === 'EEXISTS') return refusal(1, `quick: ${err.message}. Use another branch.`);
  if (err.code === 'ENOCOMMIT') return refusal(1, 'quick: the repository has no commit. Make the first commit, then start again.');
  if (err.code === 'EBASE') return refusal(1, `quick: ${err.message}. The history was rewritten. Run: forgectl quick start`);
  if (err.code === 'EPROTECTED') return refusal(1, `quick: ${err.message}. A commit there is refused. Switch to a branch first: git switch -c quick/<slug>`);
  if (err.code === 'EDETACHED') return refusal(3, 'quick: this checkout has no branch (detached HEAD). Switch to a branch first.');
  if (err.code === 'EREPO') return refusal(3, 'forgectl: not inside a git repository');
  if (err.code === 'ENOQUICK') return refusal(3, NO_QUICK);
  return err;
}

function takeIdea(ctx) {
  try {
    const draft = require('../lib/drafts').take(ctx.personal, ctx.sessionId, 'quick');
    return draft ? draft.text : '';
  } catch (err) {
    return '';
  }
}

function limitText() {
  return `${quick.LIMIT.files} files, ${quick.LIMIT.lines} changed lines`;
}

function start(ctx, argv) {
  if (argv.length > 0) throw refusal(2, 'forgectl quick: usage: ' + USAGE);
  const result = quick.start(ctx, { idea: takeIdea(ctx) });
  const base = result.base.slice(0, 7);
  if (result.opened === 'same') ctx.out.line(`quick: ${result.feature} is open (round ${result.round}), start commit ${base}. Go on with it.`);
  else ctx.out.line(`quick: ${result.feature} started (round ${result.round}), start commit ${base}. Limits: ${limitText()}.`);
  if (result.dirty.length > 0) {
    ctx.out.line(`not counted: ${result.dirty.length} files were changed before the start. Do not touch them in this change.`);
  }
  ctx.out.line('No manifest, migration or contract file. Write the failing test first. Then run: forgectl quick check');
  return 0;
}

function sizeText(size) {
  return `${size.files} files, ${size.lines} changed lines (limit ${limitText()})`;
}

function check(ctx, argv) {
  if (argv.length > 0) throw refusal(2, 'forgectl quick: usage: ' + USAGE);
  const result = quick.check(ctx);
  const size = result.size;
  if (!result.sizeOk) {
    ctx.out.line(`quick: STOP - ${result.reasons.join('; ')}.`);
    ctx.out.line(WAY_OUT);
    return 1;
  }
  if (!result.diff.ok) {
    const red = result.diff.red;
    ctx.out.line(`quick: RED - the diff check found ${red.length === 1 ? '1 problem' : red.length + ' problems'}: ${red.slice(0, MAX_RED).join('; ')}${red.length > MAX_RED ? ` (+${red.length - MAX_RED} more)` : ''}.`);
    ctx.out.line('Fix it, then run the check again: forgectl quick check');
    return 1;
  }
  ctx.out.line(`quick: ok - ${sizeText(size)}.`);
  if (!result.diff.ran) ctx.out.line(`Not checked: the diff check did not run${result.diff.error ? ` (${result.diff.error})` : ''}.`);
  if (size.skipped > 0) ctx.out.line(`not counted: ${size.skipped} files that were changed before the start.`);
  if (size.files === 0) ctx.out.line('Nothing is changed yet.');
  else if (size.uncommitted > 0) ctx.out.line(`${size.uncommitted} files are not committed. Commit, then run the check again.`);
  else ctx.out.line(`All is committed. Review range: ${size.base.slice(0, 12)}..HEAD`);
  return 0;
}

module.exports = {
  name: 'quick',
  summary: 'Open a quick change (no documents, no gate) or check its size limits',
  usage: USAGE,
  needs: { feature: false, alive: 'always' },
  run(ctx, argv) {
    try {
      if (argv[0] === 'start') return start(ctx, argv.slice(1));
      if (argv[0] === 'check') return check(ctx, argv.slice(1));
    } catch (err) {
      throw refusalOf(err);
    }
    throw refusal(2, 'forgectl quick: usage: ' + USAGE);
  },
};
