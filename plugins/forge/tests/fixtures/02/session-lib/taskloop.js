'use strict';
const fs = require('node:fs');
const path = require('node:path');

function flag(ctx, name) {
  return fs.existsSync(path.join(ctx.feature.dir, name));
}

module.exports = {
  builderStop(ctx) {
    if (flag(ctx, 'fixture-throw')) throw new Error('fixture taskloop failure');
    if (flag(ctx, 'fixture-green')) return null;
    return { message: 'forge: T-012 has no green record. Run forgectl task green T-012 and commit, or report why you stop.' };
  },
};
