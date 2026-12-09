'use strict';
const gitrules = require('../lib/gitrules');
const gitlib = require('../lib/git');

const LIMIT = 72;
const PROBLEM = 'longer than 72';

function forkOf(ctx) {
  const base = ctx.feature.control.base || {};
  for (const ref of [base.ref, base.sha]) {
    if (typeof ref !== 'string' || ref === '') continue;
    const fork = gitlib.mergeBase(ctx.repo.top, ref, 'HEAD');
    if (fork) return fork;
  }
  return null;
}

/** Commits since the base whose subject is longer than 72 characters: [{ sha, subject, problem }]. */
function longSubjects(ctx) {
  if (!ctx || !ctx.feature || !ctx.repo) return [];
  const from = forkOf(ctx);
  if (!from) return [];
  return gitrules.checkSubjects(ctx.repo.top, { from, to: 'HEAD', control: ctx.feature.control }).filter((row) => row.problem === PROBLEM);
}

function headLine(found) {
  const first = found[0];
  const more = found.length > 1 ? ` and ${found.length - 1} more` : '';
  return `subjects: ${first.sha} "${first.subject.slice(0, 40)}..." is longer than ${LIMIT} characters${more}. The finish gate refuses it.`;
}

module.exports = {
  name: 'subjects',
  order: 40,
  LIMIT,
  longSubjects,
  /** One line when a commit subject since the base is longer than 72 characters. */
  status(ctx) {
    const found = longSubjects(ctx);
    return found.length === 0 ? [] : [headLine(found)];
  },
  /** The same warning and what to do now, before more commits pile up on top. */
  next(ctx) {
    const found = longSubjects(ctx);
    if (found.length === 0) return [];
    return [
      headLine(found),
      `Tell the user now: a subject is fixed only by a history rewrite. Keep new subjects at most ${LIMIT} characters, for example "docs: plan".`,
    ];
  },
};
