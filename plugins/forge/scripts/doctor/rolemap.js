'use strict';
const path = require('node:path');
const catalogue = require('../lib/catalogue');

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Verdict for the role map of config.json. cat: the catalogue; roles: the map; configFile: the path named in the fix. */
function judge(cat, roles, configFile) {
  const map = isObject(roles) ? roles : {};
  const known = new Set(cat.agents.map((row) => row.name));
  const mapped = [];
  for (const role of Object.keys(map).sort()) {
    if (typeof map[role] !== 'string' || map[role].trim() === '') continue;
    if (!known.has(role)) {
      return { status: 'warn', line: `roles: "${role}" is not a forge role, the entry is ignored`, fix: `remove roles.${role} from ${configFile}` };
    }
    try {
      mapped.push(`${role} -> ${catalogue.agentType(cat, role, { roles: map }).type}`);
    } catch (err) {
      if (err.code !== 'ENOTMAPPABLE') throw err;
      return { status: 'fail', line: 'roles: ' + err.message, fix: `remove roles.${role} from ${configFile}` };
    }
  }
  if (mapped.length === 0) return { status: 'ok', line: 'roles: bundled agents', fix: '' };
  return { status: 'ok', line: `roles: ${mapped.join(', ')} (not checked: does the agent exist)`, fix: '' };
}

function run(ctx) {
  const roles = ctx.config && ctx.config.roles;
  const file = path.join(ctx.personal || '<forge personal folder>', 'config.json');
  return judge(catalogue.load(ctx.pluginRoot), roles, file);
}

module.exports = { name: 'rolemap', quick: true, run, judge };
