'use strict';
const lib = require('../lib/entrylib');

const NEW_CHECKS = ['text', 'machine', 'guide:intake'];

function storeOf() {
  return require('../lib/store');
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function headOf(ctx) {
  try {
    return require('../lib/live').head(ctx.repo);
  } catch (err) {
    return null;
  }
}

function quickOf(ctx) {
  return ctx.feature && ctx.feature.control.kind === 'quick' ? ctx.feature : null;
}

function movedItems(ctx) {
  return (ctx.check || []).filter((item) => item && item.code === 'K07');
}

/** The feature that the protected store already holds on this branch while its ledger names another branch: the hook recorded a typed move. */
function protectedMove(ctx) {
  const found = ctx.lookup || {};
  if (!ctx.feature || found.via !== 'protected' || !found.forged || ctx.feature.control.branch === ctx.branch) return [];
  return [{ feature: ctx.feature.name, from: ctx.feature.control.branch }];
}

/** Case K07, or a move the hook recorded: the record of the feature belongs to another branch of this checkout. Moves it here. Returns false when the entry must stop. */
function moveHere(ctx, items) {
  if (items.length > 1) {
    lib.stop(ctx, 'more than one forge feature can belong to this branch', lib.DOCTOR);
    return false;
  }
  const from = items[0].from;
  try {
    storeOf().rebranch(ctx, ctx.branch);
    if (!ctx.feature) ctx.reload();
  } catch (err) {
    lib.stop(ctx, `the feature ${items[0].feature} could not be moved to this branch (${oneLine(err.message)})`, lib.DOCTOR);
    return false;
  }
  if (!ctx.feature) {
    lib.stop(ctx, `the feature ${items[0].feature} was not found after the move`, lib.DOCTOR);
    return false;
  }
  ctx.out.line(`Moved: the feature ${ctx.feature.name} now belongs to branch ${ctx.branch} (it was ${from}). The gate is on for this branch.`);
  try {
    storeOf().bindSession(ctx);
  } catch (err) {
    ctx.out.line(`check: this session could not be bound to the feature (${oneLine(err.message)})`);
  }
  return true;
}

function resume(ctx) {
  if (ctx.feature.control.state !== 'paused') return true;
  try {
    storeOf().setState(ctx, 'armed');
    ctx.reload();
  } catch (err) {
    lib.stop(ctx, `the pause could not be switched off (${oneLine(err.message)})`, lib.DOCTOR);
    return false;
  }
  ctx.out.line('Pause is off. The gate is on again.');
  return true;
}

function withFeature(ctx, text) {
  if (!resume(ctx)) return 0;
  ctx.out.line(lib.featureLine(ctx));
  ctx.out.line(lib.machine(ctx).line);
  ctx.out.lines(lib.textLines(text));
  if (text !== '') ctx.out.line('The user typed new text. If it changes a requirement, the user types /forge:change <text>.');
  ctx.out.line('First step: run `forgectl next`');
  return 0;
}

function withoutFeature(ctx, text, input, kept, quick) {
  const no = lib.refusalOf(ctx, 'start', text, NEW_CHECKS);
  if (no) return lib.stopWith(ctx, no);
  const saved = lib.saveDraft(ctx, 'start', text, input && input.session);
  const repoKind = headOf(ctx) ? 'existing' : 'new';
  ctx.out.line(`Feature: none on branch ${ctx.branch || '(detached HEAD)'}. Repo: ${repoKind}.`);
  if (quick) ctx.out.line(`Quick change ${quick.name} is on this branch. \`forgectl intake arm\` replaces its record.`);
  if (kept) ctx.out.line(`Not moved: the user typed an idea, so this is a new feature. To move ${kept.feature} here, the user types /forge:start with no text.`);
  ctx.out.line(lib.machine(ctx).line);
  ctx.out.lines(lib.textLines(text));
  ctx.out.line(saved
    ? 'First step: run `forgectl guide intake`. The idea is saved: `forgectl intake arm` reads it.'
    : 'First step: run `forgectl guide intake`. The idea is not saved: take it from the message of the user.');
  return 0;
}

/** The reason why /forge:start cannot run here: { reason, hint } or null. Writes nothing. A failed move or resume is found only by run. */
function refusal(ctx, argv, input) {
  const text = lib.textOf(input);
  const broken = lib.refusalOf(ctx, 'start', text, ['broken']);
  if (broken || (ctx.feature && !quickOf(ctx))) return broken;
  const moved = movedItems(ctx);
  if (text === '' && moved.length > 1) return lib.refuse('more than one forge feature can belong to this branch', lib.DOCTOR);
  if (text === '' && moved.length === 1) return null;
  return lib.refusalOf(ctx, 'start', text, NEW_CHECKS);
}

/**
 * Entry of /forge:start: resumes the feature of the branch, moves a feature after a branch rename, or begins the intake of a new idea.
 * <remarks>A record of kind quick is not a feature: the branch is handled as a branch with no feature.</remarks>
 */
function run(ctx, argv, input) {
  const text = lib.textOf(input);
  const broken = lib.refusalOf(ctx, 'start', text, ['broken']);
  if (broken) return lib.stopWith(ctx, broken);
  const quick = quickOf(ctx);
  if (quick) return withoutFeature(ctx, text, input, null, quick);
  const moved = ctx.feature ? protectedMove(ctx) : movedItems(ctx);
  if (moved.length > 0 && text === '' && !moveHere(ctx, moved)) return 0;
  if (ctx.feature) return withFeature(ctx, text);
  return withoutFeature(ctx, text, input, moved.length > 0 ? moved[0] : null, null);
}

module.exports = { name: 'start', run, refusal };
