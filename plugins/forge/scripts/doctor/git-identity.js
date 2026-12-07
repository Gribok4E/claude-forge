'use strict';
const gitrules = require('../lib/gitrules');

/** Pure verdict. facts: { name: boolean, email: boolean }. The values are never read into the result. */
function judge(facts) {
  const missing = ['name', 'email'].filter((key) => !facts[key]).map((key) => 'user.' + key);
  if (missing.length === 0) return { status: 'ok', line: 'user.name and user.email are set', fix: '' };
  return {
    status: 'warn',
    line: `${missing.join(' and ')} ${missing.length === 1 ? 'is' : 'are'} not set: a commit can fail or carry a wrong author`,
    fix: `set ${missing.join(' and ')} yourself in your git settings. Forge writes no git setting`,
  };
}

function run(ctx) {
  return judge(gitrules.identity(ctx.repo ? ctx.repo.top : ctx.cwd));
}

module.exports = { name: 'git-identity', run, judge };
