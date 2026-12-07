'use strict';
module.exports = {
  subagentText(ctx, agentType) {
    const role = String(agentType).replace(/^forge:/, '');
    if (role === 'reviewer') return 'Lessons: ' + '[review] when a finding has no file and line, drop it. '.repeat(80);
    return `Lessons: [build] when a test needs the clock, inject it. (${role})`;
  },
};
