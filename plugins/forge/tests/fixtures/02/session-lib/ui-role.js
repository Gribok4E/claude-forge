'use strict';
module.exports = {
  promptCheck(agentType, prompt) {
    if (agentType !== 'forge:ui-reviewer') return { ok: true, chars: prompt.length };
    return { ok: /^brief: \S+$/.test(prompt) && prompt.length <= 300, chars: prompt.length };
  },
};
