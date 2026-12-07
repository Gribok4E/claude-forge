'use strict';

const FIX = 'start a new session. If it stays: claude plugin list, node --version, then /forge:doctor';

function age(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 120) return `${seconds} s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3600)} h`;
}

/** Pure verdict. facts: { inRepo, fresh, ageMs }. */
function judge(facts) {
  if (facts.fresh) return { status: 'ok', line: `a hook ran ${age(facts.ageMs || 0)} ago`, fix: '' };
  if (!facts.inRepo) return { status: 'warn', line: 'not in a git repository: hooks cannot be checked here', fix: 'run /forge:doctor inside the repository' };
  if (typeof facts.ageMs !== 'number') return { status: 'fail', line: 'no hook has ever run in this repository', fix: FIX };
  return { status: 'fail', line: `no hook has run in this repository for ${age(facts.ageMs)}`, fix: FIX };
}

function run(ctx) {
  const alive = ctx.alive || { fresh: false, ageMs: null };
  return judge({ inRepo: Boolean(ctx.repo), fresh: alive.fresh === true, ageMs: alive.ageMs });
}

module.exports = { name: 'hooks-alive', quick: true, run, judge };
