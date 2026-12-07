'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ENV_SWITCH = 'CLAUDE_CODE_DISABLE_AUTO_MEMORY';
const SETTING = 'autoMemoryEnabled';
const ADVICE = 'It is a second learning channel beside the forge lessons, and it needs no approval. Read its notes with /memory. '
  + `To switch it off, set "${SETTING}": false in the Claude Code settings. Forge changes nothing here.`;
const MAX_NOTES = 500;

function homeOf(env) {
  return (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || os.homedir();
}

function configDir(env, home) {
  return env.CLAUDE_CONFIG_DIR ? path.resolve(env.CLAUDE_CONFIG_DIR) : path.join(home || homeOf(env), '.claude');
}

function fromEnv(env) {
  const value = String(env[ENV_SWITCH] === undefined ? '' : env[ENV_SWITCH]).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return { on: false, source: `${ENV_SWITCH} is set` };
  if (['0', 'false', 'no', 'off'].includes(value)) return { on: true, source: `${ENV_SWITCH} is ${value}` };
  return null;
}

function settingOf(file) {
  try {
    const settings = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return settings && typeof settings[SETTING] === 'boolean' ? settings[SETTING] : null;
  } catch (err) {
    return null;
  }
}

function fromSettings(top, config) {
  const files = [];
  if (top) {
    files.push({ scope: 'local', file: path.join(top, '.claude', 'settings.local.json') });
    files.push({ scope: 'project', file: path.join(top, '.claude', 'settings.json') });
  }
  files.push({ scope: 'user', file: path.join(config, 'settings.json') });
  for (const item of files) {
    const value = settingOf(item.file);
    if (value !== null) return { on: value, source: `${item.scope} settings` };
  }
  return null;
}

/** The folder name Claude Code gives a project: every character that is no letter and no digit becomes "-". */
function projectKey(top) {
  return path.resolve(top).replace(/[^A-Za-z0-9]/g, '-');
}

function noteCount(top, config) {
  if (!top) return 0;
  try {
    const dir = path.join(config, 'projects', projectKey(top), 'memory');
    return fs.readdirSync(dir).filter((name) => name.toLowerCase().endsWith('.md')).slice(0, MAX_NOTES).length;
  } catch (err) {
    return 0;
  }
}

function fromNotes(top, config) {
  const count = noteCount(top, config);
  return count > 0 ? { on: true, source: `${count} note file${count === 1 ? '' : 's'} for this repository` } : null;
}

/** Verdict. options: { top, env, home }. It only reads. The state is "unknown" when no switch, no setting and no note is found. */
function inspect(options) {
  const opts = options || {};
  const env = opts.env || {};
  const config = configDir(env, opts.home);
  const top = opts.top || null;
  const found = fromEnv(env) || fromSettings(top, config) || fromNotes(top, config);
  if (!found) return { status: 'warn', line: 'auto memory: state unknown', fix: ADVICE };
  if (!found.on) return { status: 'ok', line: `auto memory: off (${found.source}). The forge lessons are the only learning channel.`, fix: '' };
  return { status: 'warn', line: `auto memory: on (${found.source}). Claude Code can save notes there with no approval by you.`, fix: ADVICE };
}

/** Doctor check: Claude Code auto memory is a second learning channel. Warn only; it changes nothing. */
function run(ctx) {
  return inspect({ top: ctx.repo ? ctx.repo.top : null, env: ctx.env || process.env });
}

module.exports = { name: 'auto-memory', run, inspect, projectKey, ADVICE };
