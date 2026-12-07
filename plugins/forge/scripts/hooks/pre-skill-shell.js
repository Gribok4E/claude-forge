'use strict';
const fs = require('node:fs');
const path = require('node:path');
const alive = require('../lib/alive');
const tickets = require('../lib/tickets');
const { DELIMITER } = require('../lib/catalogue');

const NAME = /^[A-Za-z0-9:_-]{1,60}$/;

const EXAMPLES = { 'forge:approve': '/forge:approve design', 'forge:lessons': '/forge:lessons accept 14', 'forge:pause': '/forge:pause' };

const messages = {
  'K-NOTUSER': (name) => `forge: /${name} counts only when the user types it. Nothing changed. Do not try another way. Tell the user to type it alone on one line.`,
  'K-MARKER': () => 'forge: the text holds a forge marker line; remove it and type again.',
  'K-ARGS': (name) => `forge: /${name} takes only names and IDs (letters, digits, "-", ".", "_"). Nothing changed. Type it again on one line, for example: ${EXAMPLES[name.startsWith('forge:') ? name : 'forge:' + name] || EXAMPLES['forge:approve']}`,
};

function text(value) {
  return typeof value === 'string' ? value : '';
}

function commandOf(input) {
  return input.tool_input !== null && typeof input.tool_input === 'object' ? text(input.tool_input.command) : '';
}

function nameOf(input, argv) {
  const given = text(input.command_name).replace(/^\/+/, '');
  if (NAME.test(given)) return given;
  return tickets.COMMANDS.includes(argv[0]) ? 'forge:' + argv[0] : 'forge:approve';
}

function versionOf(pluginRoot) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(pluginRoot, '.claude-plugin', 'plugin.json'), 'utf8').replace(/^\uFEFF/, ''));
    return typeof manifest.version === 'string' ? manifest.version : '0.0.0';
  } catch (err) {
    return '0.0.0';
  }
}

function touch(h, cwd) {
  alive.touch(h.armed && h.armed.repo ? h.armed.repo : null, cwd, h.personalDir, {
    event: 'PreSkillShellCommand',
    session: text(h.input.session_id) || null,
    permission_mode: text(h.input.permission_mode) || 'default',
    forge: versionOf(h.pluginRoot),
  });
}

/** True when the user text of a heredoc skill block would end the heredoc early and run as shell. */
function markerBreak(command) {
  const lines = command.split('\n');
  if (!/scripts\/cli\.js"? entry \S+ .*--stdin <<'/.test(lines[0]) || !lines[0].endsWith(`<<'${DELIMITER}'`)) return false;
  const rest = lines.slice(1);
  const first = rest.indexOf(DELIMITER);
  if (first === -1) return false;
  return rest.slice(first + 1).some((line) => line.trim() !== '');
}

/** PreSkillShellCommand: liveness, then the proof that the user typed the command (one ticket). */
function run(h) {
  const input = h.input || {};
  const cwd = text(input.cwd) || process.cwd();
  touch(h, cwd);
  const command = commandOf(input);
  if (markerBreak(command)) return h.out.deny(messages['K-MARKER']());
  const parsed = tickets.parseInjection(command, h.pluginRoot);
  if (!parsed.isTyped) return h.out.pass();
  const name = nameOf(input, parsed.argv);
  if (input.invoked_by !== 'user') return h.out.deny(messages['K-NOTUSER'](name));
  if (parsed.bad) return h.out.deny(messages['K-ARGS'](name));
  const dir = tickets.dir(h.armed && h.armed.repo ? h.armed.repo : null, h.personalDir);
  tickets.sweep(dir, h.now);
  tickets.write(dir, {
    v: 1,
    session_id: text(input.session_id),
    prompt_id: text(input.prompt_id),
    command_name: name,
    argv: parsed.argv,
    command,
    cwd,
    time: h.now,
  });
  return h.out.pass();
}

module.exports = { blocking: true, scope: 'always', run, messages, markerBreak };
