'use strict';
const path = require('node:path');
module.exports = {
  writeLimit(agentType, ctx) {
    if (agentType === 'forge:attacker') return { allow: [path.join(ctx.repo.top, 'tests', 'attack')] };
    if (agentType === 'forge:saboteur') return { allow: [path.join(ctx.repo.top, 'docs', 'feat', '.forge-in', 'faults.json')] };
    return null;
  },
};
