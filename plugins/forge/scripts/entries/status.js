'use strict';
const card = require('../lib/card');

module.exports = {
  name: 'status',
  run(ctx) {
    ctx.out.lines(card.statusLines(ctx, { all: true }));
    return 0;
  },
};
