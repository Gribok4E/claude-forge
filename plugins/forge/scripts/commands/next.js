'use strict';
const card = require('../lib/card');

module.exports = {
  name: 'next',
  summary: 'Print the card of the current phase: state, next step, guide',
  usage: 'forgectl next',
  maxLines: 150,
  run(ctx) {
    try {
      card.printNext(ctx);
    } catch (err) {
      if (err.code !== 'ENOGUIDE') throw err;
      throw Object.assign(new Error(`forgectl next: guide "${err.guide}" is missing in this plugin version`), { exit: 1 });
    }
    return 0;
  },
};
