'use strict';
const card = require('../lib/card');
const sandbox = require('../lib/protected-sandbox');

module.exports = {
  name: 'status',
  run(ctx) {
    ctx.out.lines(sandbox.withStatusLine(ctx, card.statusLines(ctx, { all: true })));
    return 0;
  },
};
