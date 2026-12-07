'use strict';
module.exports = { testAuthorMayWrite(ctx, absPath) { return /\.test\.cs$/.test(absPath); } };
