'use strict';
module.exports = {
  stopLine(ctx) {
    return `forge: NOT DONE: final verify is stale; 2 more. forgectl done (${ctx.feature.name})`;
  },
};
