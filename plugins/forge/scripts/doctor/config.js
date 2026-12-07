'use strict';

/** Pure text. config: the parsed config.json with defaults; error: the parse error or null. */
function judge(config, error) {
  const roles = Object.keys(config.roles || {}).sort().map((role) => `${role} -> ${config.roles[role]}`);
  const parts = [`selfApprove ${config.selfApprove === true ? 'on' : 'off'}`, 'roles: ' + (roles.length > 0 ? roles.join(', ') : 'none')];
  if (config.selfApprove !== true) parts.push('allow rule to add: Bash(forgectl *)');
  if (error) parts.push('defaults are used, config.json is broken (see personal-folder)');
  return { status: 'ok', line: parts.join(' | '), fix: '' };
}

function run(ctx) {
  return judge(ctx.config || { selfApprove: false, roles: {} }, ctx.configError || null);
}

module.exports = { name: 'config', quick: true, run, judge };
