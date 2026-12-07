'use strict';
const gitrules = require('../lib/gitrules');

const USAGE = 'forgectl base';
const MAX_NAMES = 5;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function count(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function ageText(iso, now) {
  if (iso === null) return 'never fetched: freshness unknown';
  const minutes = Math.max(0, Math.floor((now.getTime() - Date.parse(iso)) / 60000));
  if (minutes < 60) return `fetched ${minutes} min ago`;
  if (minutes < 48 * 60) return `fetched ${Math.floor(minutes / 60)} h ago`;
  return `fetched ${Math.floor(minutes / 1440)} days ago`;
}

function names(list) {
  const shown = list.slice(0, MAX_NAMES).map((name) => '  ' + name);
  return list.length > MAX_NAMES ? shown.concat(`  ... ${list.length - MAX_NAMES} more`) : shown;
}

function rehearsalLines(state) {
  if (state.behind === 0) return ['merge rehearsal: not needed (the branch is not behind)'];
  if (state.rehearsal === null) return ['merge rehearsal: skipped (git < 2.38)'];
  if (state.rehearsal.ok) return ['merge rehearsal: clean (the working tree was not touched)'];
  const files = state.rehearsal.conflicts;
  return [`merge rehearsal: CONFLICT in ${count(files.length, 'file')} (the working tree was not touched)`].concat(names(files));
}

function nextLine(state, sync) {
  if (state.behind === 0) return 'next: nothing to do: the branch holds the whole base';
  const how = sync === 'rebase' && !state.published ? 'rebase on' : 'merge';
  return `next: ask the user: ${how} ${state.ref} now, or later (the final report will say "behind ${state.behind}")`;
}

/** The printed lines of a base state. */
function render(state, facts) {
  const lines = [];
  if (state.remote === null) lines.push(`base: no remote. Compared with local ${state.base}.`);
  lines.push(`base: ${state.ref} @ ${state.sha}` + (state.remote === null ? '' : ` (${ageText(state.fetchedAt, facts.now)})`));
  lines.push(`branch: ${facts.branch || '(detached)'}  ahead ${state.ahead}, behind ${state.behind}`);
  lines.push(`changed on both sides: ${count(state.overlap.length, 'file')}`);
  lines.push(...names(state.overlap));
  lines.push(...rehearsalLines(state));
  lines.push(`published: ${state.published ? 'yes' : 'no'}`);
  lines.push(nextLine(state, facts.sync));
  return lines;
}

function read(ctx) {
  try {
    return gitrules.baseState(ctx);
  } catch (err) {
    if (err.code === 'ENOBASE') throw refusal(1, 'base: no base branch is stored. Ask the user for the base branch.');
    throw err;
  }
}

module.exports = {
  name: 'base',
  summary: 'Show how far the branch is behind its base and rehearse the merge; nothing is fetched or changed',
  usage: USAGE,
  needs: { repo: true, feature: true, alive: 'armed' },
  render,
  run(ctx, argv) {
    if (argv.length > 0) throw refusal(2, 'forgectl base: usage: ' + USAGE);
    const state = read(ctx);
    if (!state.known) throw refusal(1, `base: the base ${ctx.feature.control.base.ref} is not in this repository. Ask the user for the base branch.`);
    const git = ctx.feature.control.extra.git || {};
    ctx.append('base.checked', {
      ref: state.ref, sha: state.sha, behind: state.behind, ahead: state.ahead, fetchedAt: state.fetchedAt,
      overlap: state.overlap.length, conflicts: state.rehearsal ? state.rehearsal.conflicts.length : null, published: state.published,
      tree: ctx.live.tree(),
    });
    ctx.out.lines(render(state, { branch: ctx.branch, now: ctx.now(), sync: git.sync }));
    return 0;
  },
};
