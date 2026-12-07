'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SAMPLES = ['git push', 'git push origin main'];
const TAIL = 'Forge only prints the push command.';

function homeOf(env) {
  return (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
}

function denyRules(file) {
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\ufeff/, ''));
    const deny = settings && settings.permissions && settings.permissions.deny;
    return Array.isArray(deny) ? deny.filter((rule) => typeof rule === 'string') : [];
  } catch (err) {
    return [];
  }
}

function globMatches(pattern, command) {
  const source = pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*');
  return new RegExp(`^${source}$`).test(command);
}

/** True when a deny rule of the permission settings stops a git push by the Bash tool. */
function blocksPush(rule) {
  const found = /^Bash(?:\((.*)\))?$/.exec(String(rule).trim());
  if (!found) return false;
  if (found[1] === undefined) return true;
  const pattern = found[1].trim();
  if (pattern === '' || pattern === '*') return true;
  if (pattern.endsWith(':*')) {
    const prefix = pattern.slice(0, -2).trim();
    return SAMPLES.some((command) => command === prefix || command.startsWith(prefix + ' '));
  }
  return SAMPLES.some((command) => globMatches(pattern, command));
}

function settingsFiles(top, config) {
  const files = [{ scope: 'user', file: path.join(config, 'settings.json') }];
  if (top) {
    files.push({ scope: 'project', file: path.join(top, '.claude', 'settings.json') });
    files.push({ scope: 'local', file: path.join(top, '.claude', 'settings.local.json') });
  }
  return files;
}

/** Verdict. options: { top, env, home }. It only reads; it never tries a push. */
function inspect(options) {
  const opts = options || {};
  const env = opts.env || {};
  const config = env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(opts.home || homeOf(env), '.claude');
  const hit = settingsFiles(opts.top || null, config).find((item) => denyRules(item.file).some(blocksPush));
  if (hit) return { status: 'ok', line: `push by Claude: blocked by your deny rule (${hit.scope} settings). ${TAIL}`, fix: '' };
  return { status: 'ok', line: `push by Claude: no deny rule found. ${TAIL}`, fix: '' };
}

function run(ctx) {
  return inspect({ top: ctx.repo ? ctx.repo.top : null, env: ctx.env || process.env });
}

module.exports = { name: 'push-block', run, inspect, blocksPush };
