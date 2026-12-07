'use strict';
const card = require('../lib/card');
const sandbox = require('../lib/protected-sandbox');

const USAGE = 'forgectl status [--json] [--all]';
const FLAGS = new Set(['--json', '--all']);

function exitOf(ctx) {
  if (ctx.lookup && ctx.lookup.error) return 1;
  if (!ctx.feature) return 3;
  return ctx.feature.control.damaged ? 1 : 0;
}

function checkoutLines(ctx) {
  let slots;
  try {
    slots = require('../lib/slots');
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return [];
    throw err;
  }
  if (typeof slots.listCheckouts !== 'function') return [];
  const list = slots.listCheckouts(ctx);
  return (Array.isArray(list) ? list : []).map((item) => {
    const missing = item.exists === false ? ' (folder is missing)' : '';
    return `checkout ${item.slot} | ${item.branch || '(no branch)'} | ${item.feature || '(no feature)'} | ${item.path}${missing}`;
  });
}

function allLines(ctx) {
  const list = require('../lib/store').listFeatures(ctx.repo);
  if (list.length === 0) return [`forge ${ctx.version} | no feature in this repository`].concat(checkoutLines(ctx));
  return list.map((item) => `${item.branch} | ${item.feature} | ${item.kind} | ${item.state || 'unknown'}`).concat(checkoutLines(ctx));
}

module.exports = {
  name: 'status',
  summary: 'Print the computed state',
  usage: USAGE,
  needs: { repo: true, feature: false, alive: 'armed' },
  run(ctx, argv) {
    const bad = argv.find((arg) => !FLAGS.has(arg));
    if (bad !== undefined) throw Object.assign(new Error(`forgectl status: usage: ${USAGE}`), { exit: 2 });
    if (argv.includes('--json')) {
      process.stdout.write(JSON.stringify({ state: ctx.state(), check: ctx.check }) + '\n');
    } else if (argv.includes('--all')) {
      ctx.out.lines(sandbox.withStatusLine(ctx, allLines(ctx)));
    } else {
      ctx.out.lines(sandbox.withStatusLine(ctx, card.statusLines(ctx, { all: true })));
    }
    return exitOf(ctx);
  },
};
