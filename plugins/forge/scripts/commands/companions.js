'use strict';
const catalogue = require('../lib/catalogue');
const companions = require('../lib/companions');

const USAGE = 'forgectl companions [set <key>=<yes|no> ...]';

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function pairsOf(cat, words) {
  try {
    return companions.parsePairs(cat, words);
  } catch (err) {
    if (err.code === 'EKEY' || err.code === 'EVALUE') throw refusal(2, `forgectl companions: ${err.message}`);
    throw err;
  }
}

function run(ctx, argv) {
  const cat = catalogue.load(ctx.pluginRoot);
  if (argv.length > 0) {
    if (argv[0] !== 'set' || argv.length < 2) throw refusal(2, 'forgectl companions: usage: ' + USAGE);
    companions.record(ctx, pairsOf(cat, argv.slice(1)));
  }
  ctx.out.lines(companions.rows(cat, companions.current(ctx, cat)));
  const open = companions.sessionKeys(cat).filter((key) => !companions.seenOf(ctx)[key]);
  if (open.length > 0) ctx.out.line(`Not recorded in this session: ${open.join(', ')}. Record with: forgectl companions set <key>=<yes|no>`);
  return 0;
}

module.exports = {
  name: 'companions',
  summary: 'Print the companion tools with their state, or record the tools Claude sees in this session',
  usage: USAGE,
  needs: { feature: false },
  run,
};
