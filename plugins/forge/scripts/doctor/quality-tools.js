'use strict';
const fs = require('node:fs');
const path = require('node:path');
const quality = require('../lib/quality');

const WIN_EXT = ['.exe', '.cmd', '.bat', '.com'];

function envValue(env, name) {
  const key = Object.keys(env || {}).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? env[key] : '';
}

/** True when a program with this name is in a folder of PATH. It starts no program. */
function onPath(command, env, platform) {
  const win = (platform || process.platform) === 'win32';
  const names = win ? WIN_EXT.map((ext) => command + ext).concat([command]) : [command];
  for (const dir of String(envValue(env, 'PATH')).split(win ? ';' : path.delimiter).filter(Boolean)) {
    for (const name of names) {
      try {
        if (fs.statSync(path.join(dir, name)).isFile()) return true;
      } catch (err) {
        continue;
      }
    }
  }
  return false;
}

/** Pure verdict: judge([{ id, use, present }]). Never 'fail': the built-in checks run without these tools. */
function judge(tools) {
  const missing = tools.filter((tool) => !tool.present);
  if (missing.length === 0) return { status: 'ok', line: `optional quality tools: ${tools.map((tool) => tool.id).join(', ') || 'none listed'}`, fix: '' };
  return {
    status: 'warn',
    line: `optional quality tools not found: ${missing.map((tool) => `${tool.id} (${tool.use})`).join(', ')}. The built-in checks still run`,
    fix: 'nothing to do for the built-in checks. A profile row that names a missing tool gets the mode "none (not installed)", and its done item is "not verified". Install a tool only with the OK of the user',
  };
}

function run(ctx) {
  const env = (ctx && ctx.env) || process.env;
  const tools = (quality.data().optionalTools || []).map((tool) => ({ id: tool.id, use: tool.use, present: onPath(tool.command, env) }));
  return judge(tools);
}

module.exports = { name: 'quality-tools', run, judge, onPath };
