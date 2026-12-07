'use strict';
const path = require('node:path');

const USAGE = 'forgectl wt sync <sha> | forgectl wt check [--final] | forgectl wt add <item or slug>';
const STOP = ' Stop and report BLOCKED.';
const MAX_SHOWN = 8;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function short(sha) {
  return String(sha || '').slice(0, 7);
}

function shown(list) {
  const head = list.slice(0, MAX_SHOWN).join(', ');
  return list.length > MAX_SHOWN ? `${head}, ... ${list.length - MAX_SHOWN} more` : head;
}

function plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Run a library call; an error whose message is a refusal becomes exit 1. */
function refusing(fn) {
  try {
    return fn();
  } catch (err) {
    if (err && typeof err.message === 'string' && err.message.startsWith('refused: ')) throw refusal(1, err.message);
    throw err;
  }
}

// #region Entry checks

function blockOf(ctx, code) {
  return (Array.isArray(ctx.check) ? ctx.check : []).find((item) => item.code === code && item.level === 'block');
}

/** The checks the CLI skips for this command, because "wt sync" must also run when two features fit the checkout. */
function entryChecks(ctx, sub) {
  const lookup = ctx.lookup || {};
  if (lookup.armed && !(ctx.alive && ctx.alive.fresh)) throw refusal(3, 'forgectl: forge hooks are not running: run /forge:doctor');
  const block = blockOf(ctx, 'K01') || blockOf(ctx, 'K02');
  if (block) throw refusal(1, 'forgectl: ' + block.line);
  if (lookup.ambiguous && sub !== 'sync') {
    throw refusal(1, `forgectl: two features fit this checkout: ${(lookup.candidates || []).join(', ')}. Run /forge:doctor`);
  }
  if (ctx.feature && ctx.feature.control.state === 'paused') {
    throw refusal(3, `forgectl: feature "${ctx.feature.name}" is paused. The user resumes it with /forge:start`);
  }
}

function needFeature(ctx) {
  if (ctx.feature) return;
  throw refusal(3, `forgectl: no forge feature on branch "${ctx.branch || '(detached)'}". The user starts one with /forge:start <idea>`);
}

// #endregion

// #region Sync

/** The printed lines of a sync result. */
function syncLines(result) {
  const lines = [`wt sync: ok. This worktree is now on ${result.branch} at ${short(result.base)}`];
  if (result.agentBranch || result.agentHead) {
    lines.push(`was: ${result.agentBranch || '(detached)'} at ${short(result.agentHead) || '(unknown)'} (the base Claude Code chose)`);
  }
  if (result.copied.length > 0) lines.push('copied: ' + shown(result.copied));
  lines.push('next: read your brief');
  return lines;
}

function sync(ctx, argv) {
  if (argv.length !== 1 || argv[0].startsWith('-')) throw refusal(2, 'wt: usage: forgectl wt sync <sha>');
  const wtmark = require('../lib/wtmark');
  if (!wtmark.isAgentWorktree(ctx.repo)) {
    throw refusal(1, `refused: not an agent worktree: wt sync runs only inside <repo>/.claude/worktrees/*.${STOP}`);
  }
  const result = refusing(() => require('../lib/wtsync').sync(ctx, argv[0]));
  ctx.out.lines(syncLines(result));
  return 0;
}

// #endregion

// #region Check

function scopeText(result) {
  const extra = result.extra.length === 0 ? '0 extra' : `${result.extra.length} extra (${shown(result.extra)})`;
  return `${plural(result.files, 'file')} in scope, ${extra}`;
}

/** The printed lines of a check result. */
function checkLines(result) {
  if (result.ok) return [`wt check ${result.task}: ok${result.final ? ' (final)' : ''}. ${scopeText(result)}`];
  const lines = [`wt check ${result.task}: RED`];
  if (result.outOfScope.length > 0) {
    lines.push('  out of scope: ' + shown(result.outOfScope.map((item) => `${item.path} (${item.why})`)));
    lines.push('  Restore these files, or stop and report NEEDS_CONTEXT with the reason.');
  }
  if (!result.final) return lines;
  if (!result.clean) lines.push('  the tree is not clean: commit your work with explicit paths (git add <path> ...), or restore the rest.');
  if (result.commits === 0) lines.push('  no commit over the base: commit your work first.');
  if (result.green === false) lines.push(`  no green record of ${result.task} for this tree: run forgectl task green ${result.task}`);
  return lines;
}

function check(ctx, argv) {
  if (argv.some((arg) => arg !== '--final') || argv.length > 1) throw refusal(2, 'wt: usage: forgectl wt check [--final]');
  const wtmark = require('../lib/wtmark');
  if (!ctx.feature || !wtmark.readMark(ctx.repo)) throw refusal(1, 'refused: this worktree is not synced: run forgectl wt sync <sha> first');
  const result = refusing(() => require('../lib/wtsync').check(ctx, { final: argv.length === 1 }));
  ctx.out.lines(checkLines(result));
  return result.ok ? 0 : 1;
}

// #endregion

// #region Add

/** The printed lines of a new feature checkout. */
function addLines(result, repoName) {
  return [
    `checkout ready: ${result.path} (branch ${result.branch}, slot ${result.slot})`,
    `Open a new Claude Code session in that folder and type: /forge:start ${result.slug}`,
    `Stack of slot ${result.slot}: Compose project ${repoName}-s${result.slot}, ports +${100 * result.slot}.`,
  ];
}

function add(ctx, argv) {
  if (argv.length !== 1 || argv[0].startsWith('-')) throw refusal(2, 'wt: usage: forgectl wt add <item or slug>');
  needFeature(ctx);
  const wtmark = require('../lib/wtmark');
  if (ctx.repo.linked) throw refusal(1, 'refused: run this in the main checkout');
  const result = refusing(() => require('../lib/slots').addCheckout(ctx, argv[0]));
  ctx.out.lines(addLines(result, path.basename(wtmark.mainTop(ctx.repo))));
  return 0;
}

// #endregion

const SUBS = { sync, check, add };

module.exports = {
  name: 'wt',
  summary: 'Agent worktrees: sync to the base commit, check the scope of a task, add a feature checkout',
  usage: USAGE,
  needs: { feature: false, alive: 'never' },
  syncLines,
  checkLines,
  addLines,
  run(ctx, argv) {
    const sub = argv[0];
    if (typeof sub !== 'string' || !Object.prototype.hasOwnProperty.call(SUBS, sub)) throw refusal(2, 'wt: usage: ' + USAGE);
    entryChecks(ctx, sub);
    return SUBS[sub](ctx, argv.slice(1));
  },
};
