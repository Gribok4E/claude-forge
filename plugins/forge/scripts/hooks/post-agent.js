'use strict';
const resume = require('../lib/resume');
const roles = require('../lib/roles');

const FLAG_TEXT = 'forge: the UI reviewer got more than its brief line. This review is listed under "Weakened". Start reviewers with the brief line only.';

function append(ctx, type, data) {
  try {
    require('../lib/store').append(ctx, type, data, { waitMs: 2000 });
    return true;
  } catch (err) {
    return false;
  }
}

function promptFlag(ctx, agentType, prompt, load) {
  const uiRole = load('ui-role');
  if (!uiRole || typeof uiRole.promptCheck !== 'function') return false;
  const result = uiRole.promptCheck(agentType, typeof prompt === 'string' ? prompt : '');
  if (!result || result.ok !== false) return false;
  append(ctx, 'ui.prompt-flagged', { agent: agentType, chars: typeof result.chars === 'number' ? result.chars : null });
  return true;
}

/** Count the agent start in the ledger: true when the UI prompt check flagged the prompt. Never throws. */
function record(h, load) {
  try {
    if (!h.armed || h.armed.state !== 'armed') return false;
    const ctx = resume.ctxOf(h, 'post-agent');
    if (!ctx.feature || ctx.feature.control.damaged) return false;
    const tool = h.input.tool_input !== null && typeof h.input.tool_input === 'object' ? h.input.tool_input : {};
    const agentType = typeof tool.subagent_type === 'string' && tool.subagent_type !== '' ? tool.subagent_type.slice(0, 80) : 'unknown';
    const role = roles.roleOf(agentType, ctx.config) || agentType;
    append(ctx, 'agent.started', { role, phase: resume.phaseOf(ctx).phase });
    return promptFlag(ctx, agentType, tool.prompt, load || ((name) => resume.optional(h.pluginRoot, name)));
  } catch (err) {
    return false;
  }
}

/** PostToolUse Agent: report only. No output, but one context line when the UI reviewer got more than its brief. */
function run(h, load) {
  return record(h, load) ? h.out.context('PostToolUse', FLAG_TEXT) : h.out.pass();
}

module.exports = { blocking: false, scope: 'armed', run, record, FLAG_TEXT };
