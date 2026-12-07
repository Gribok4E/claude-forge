'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = {
  builderCheck(ctx, who) {
    const green = fs.existsSync(path.join(ctx.feature.dir, 'fixture-green'));
    return { ok: green, task: 'T-007', reason: green ? null : 'no green record', agentId: who.agentId, cwd: who.cwd };
  },
};
