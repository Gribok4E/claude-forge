'use strict';
const companions = require('../lib/companions');

/** Verdict line for the tools a script can find. found: the result of companions.detect. Never a failure. */
function judge(found) {
  return {
    status: 'ok',
    line: `tools: postman ${found.postman}, playwright ${found.playwright}; session tools: run forgectl companions`,
    fix: '',
  };
}

function run(ctx) {
  return judge(companions.detect(ctx));
}

module.exports = { name: 'companions', quick: true, run, judge };
