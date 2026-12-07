'use strict';

const TYPED_ONLY = new Set(['forge:approve', 'forge:pause', 'forge:lessons']);
const K_SKILL = 'forge: /forge:approve, /forge:pause and /forge:lessons work only when the user types them. Do not call them with the Skill tool. Show the summary and stop.';

function skillOf(input) {
  const toolInput = input && input.tool_input !== null && typeof input.tool_input === 'object' ? input.tool_input : {};
  const name = typeof toolInput.skill === 'string' ? toolInput.skill : '';
  return name;
}

/** True for a typed-only command. The short name (no "forge:") counts only in a checkout that forge knows. */
function isTypedOnly(skill, known) {
  const name = String(typeof skill === 'string' ? skill : '').trim().replace(/^\/+/, '').toLowerCase();
  if (name.startsWith('forge:')) return TYPED_ONLY.has(name);
  return known === true && !name.includes(':') && TYPED_ONLY.has('forge:' + name);
}

/** PreToolUse for the Skill tool: the model may not call a typed-only forge command. */
function run(h) {
  if (isTypedOnly(skillOf(h.input), Boolean(h.armed) && h.armed.state !== 'none')) return h.out.deny(K_SKILL);
  return h.out.pass();
}

module.exports = { blocking: true, scope: 'always', run, messages: { 'K-SKILL': K_SKILL }, TYPED_ONLY, isTypedOnly };
