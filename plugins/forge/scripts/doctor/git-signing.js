'use strict';
const gitrules = require('../lib/gitrules');

/** Pure verdict. facts: { on, format, keyFile, keyFileExists } of gitrules.signing. The key path is never printed. */
function judge(facts) {
  if (!facts.on) return { status: 'ok', line: 'commit signing is off', fix: '' };
  if (facts.keyFileExists === false) {
    return {
      status: 'warn',
      line: `commit signing is on (${facts.format}) but the key file of user.signingkey is missing: every commit will fail`,
      fix: 'put the key file back or correct user.signingkey yourself. Forge never turns signing off',
    };
  }
  if (facts.keyFileExists === true) return { status: 'ok', line: `commit signing is on (${facts.format}), the key file exists`, fix: '' };
  return { status: 'ok', line: `commit signing is on (${facts.format}). Forge cannot check the key: when a commit fails, it stops and tells you`, fix: '' };
}

function run(ctx) {
  return judge(gitrules.signing(ctx.repo ? ctx.repo.top : ctx.cwd));
}

module.exports = { name: 'git-signing', run, judge };
