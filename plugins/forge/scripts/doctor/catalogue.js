'use strict';
const catalogue = require('../lib/catalogue');

const FIX = 'reinstall the plugin';

/** Verdict for the catalogue of a plugin copy: the list and the files must agree. */
function inspect(pluginRoot) {
  let faults;
  let cat = null;
  try {
    cat = catalogue.load(pluginRoot);
    faults = catalogue.check(cat, pluginRoot);
  } catch (err) {
    faults = Array.isArray(err.faults) && err.faults.length > 0 ? err.faults : [String(err.message).split('\n')[0]];
  }
  if (faults.length > 0) {
    return { status: 'fail', line: `catalogue: ${faults[0]}${faults.length > 1 ? ` (+${faults.length - 1} more)` : ''}`, fix: FIX };
  }
  return { status: 'ok', line: `catalogue: ${cat.skills.length} commands, ${cat.agents.length} agents, files match`, fix: '' };
}

function run(ctx) {
  return inspect(ctx.pluginRoot);
}

module.exports = { name: 'catalogue', quick: true, run, inspect };
