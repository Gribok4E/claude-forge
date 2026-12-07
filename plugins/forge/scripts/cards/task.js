'use strict';
const taskloop = require('../lib/taskloop');

function inBuild(ctx) {
  return Boolean(ctx && ctx.feature) && ctx.state().phase === 'build';
}

module.exports = {
  name: 'task',
  order: 20,
  /** The next step of the task loop, in the build phase. */
  next(ctx) {
    if (!inBuild(ctx)) return [];
    return [taskloop.nextStep(ctx).line];
  },
  /** The open task of this checkout. */
  resume(ctx) {
    const line = ctx && ctx.feature ? taskloop.resumeLine(ctx) : null;
    return line ? [line] : [];
  },
};
