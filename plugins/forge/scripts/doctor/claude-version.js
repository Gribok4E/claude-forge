'use strict';
const fs = require('node:fs');
const path = require('node:path');
const proc = require('../lib/proc');

const VERSION = /(\d+)\.(\d+)\.(\d+)/;
const AGENT = /^claude-code_(\d+)-(\d+)-(\d+)_/;
const RUN_LIMIT_MS = 2400;

function parse(text) {
  const found = VERSION.exec(String(text || ''));
  return found ? found.slice(1, 4).map(Number) : null;
}

function compare(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** The lowest Claude Code version this plugin needs, from engines of plugin.json: [a, b, c] or null. */
function needed(pluginRoot) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8').replace(/^\ufeff/, ''));
    return manifest.engines === undefined ? null : parse(JSON.stringify(manifest.engines));
  } catch (err) {
    return null;
  }
}

/** The running Claude Code version: AI_AGENT, then the exec path, then claude on PATH: { version, source } or null. */
function detect(env, runner) {
  const agent = AGENT.exec(String(env.AI_AGENT || ''));
  if (agent) return { version: agent.slice(1, 4).map(Number), source: 'this session' };
  const programs = [];
  if (env.CLAUDE_CODE_EXECPATH) programs.push([env.CLAUDE_CODE_EXECPATH, 'the running copy']);
  programs.push(['claude', 'claude on PATH']);
  for (const [program, source] of programs) {
    const r = runner(program, ['--version'], { timeoutMs: RUN_LIMIT_MS });
    const version = r.code === 0 ? parse(r.stdout) : null;
    if (version) return { version, source };
  }
  return null;
}

/** Pure verdict. facts: { found: { version, source } or null, min: [a, b, c] or null }. */
function judge(facts) {
  const min = facts.min ? facts.min.join('.') : null;
  if (!facts.found) {
    return {
      status: 'warn', line: 'claude not found on PATH: in the desktop app check the version with /status',
      fix: min ? `forge needs Claude Code >= ${min}` : 'compare it with the version the forge README names',
    };
  }
  const have = facts.found.version.join('.');
  if (!facts.min) {
    return { status: 'warn', line: `Claude Code ${have} (${facts.found.source}); plugin.json names no needed version`, fix: 'install forge again: plugin.json has no engines entry' };
  }
  if (compare(facts.found.version, facts.min) < 0) {
    return { status: 'fail', line: `Claude Code ${have} is older than ${min}`, fix: 'update Claude Code (desktop app: update the app)' };
  }
  return { status: 'ok', line: `Claude Code ${have} (needs >= ${min})`, fix: '' };
}

function run(ctx) {
  return judge({ found: detect(process.env, proc.run), min: needed(ctx.pluginRoot) });
}

module.exports = { name: 'claude-version', run, judge, detect, needed };
