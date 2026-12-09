'use strict';
const path = require('node:path');
const paths = require('../lib/paths');

const RULE = 'Bash(forgectl *)';

function optional(file) {
  try {
    require.resolve(file);
  } catch (err) {
    return null;
  }
  return require(file);
}

/** The first foreign "forgectl" of PATH (not the one of this plugin), or null. */
function foreign(env, pluginRoot, platform) {
  const bin = path.join(pluginRoot, 'bin');
  const pathcheck = optional(path.join(__dirname, '..', 'lib', 'pathcheck.js'));
  if (pathcheck && typeof pathcheck.findForeign === 'function') {
    const found = pathcheck.findForeign('forgectl', env, bin);
    return found.length > 0 ? found[0].file : null;
  }
  const first = require('./path-shadow').firstOnPath(env, platform || process.platform);
  return first !== null && !paths.same(path.dirname(first), bin) ? first : null;
}

/** Pure verdict. facts: { selfApprove, foreign }. */
function judge(facts) {
  if (facts.selfApprove !== true) {
    return { status: 'ok', line: `self-approval is off: Claude Code asks before a forgectl call outside a typed forge command. Allow rule to add: ${RULE}`, fix: '' };
  }
  if (facts.foreign) {
    return {
      status: 'fail',
      line: `self-approval is on, but another "forgectl" is in PATH: ${facts.foreign}. No forgectl call is approved by forge`,
      fix: 'remove that program from PATH, or set "selfApprove" to false in approved/config.json of the personal folder',
    };
  }
  return { status: 'ok', line: 'self-approval is on: a plain forgectl call runs with no prompt', fix: '' };
}

function run(ctx) {
  const selfApprove = Boolean(ctx.config && ctx.config.selfApprove === true);
  return judge({ selfApprove, foreign: selfApprove ? foreign(process.env, ctx.pluginRoot) : null });
}

module.exports = { name: 'self-approve', run, judge, foreign, RULE };
