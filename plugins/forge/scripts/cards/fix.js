'use strict';

const LINE = 'Finished and waiting for the pull request. CI failed, people commented, or a bug came back: type /forge:fix ci, /forge:fix comments or /forge:fix bug.';

module.exports = {
  name: 'fix',
  order: 70,
  LINE,
  /** One line for a finished feature: how the user reports what came back after the pull request. */
  resume(ctx) {
    if (!ctx || !ctx.feature) return [];
    return ctx.feature.control.state === 'done' ? [LINE] : [];
  },
};
