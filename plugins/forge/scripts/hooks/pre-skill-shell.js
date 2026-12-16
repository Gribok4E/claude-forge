'use strict';
const fs = require('node:fs');
const path = require('node:path');
const alive = require('../lib/alive');
const tickets = require('../lib/tickets');
const { DELIMITER } = require('../lib/catalogue');

const NAME = /^[A-Za-z0-9:_-]{1,60}$/;

const EXAMPLES = { 'forge:approve': '/forge:approve <gate> <id>', 'forge:lessons': '/forge:lessons accept 14', 'forge:pause': '/forge:pause' };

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
  const lines = command.split(/\r?\n/);
  if (!/scripts\/cli\.js"? entry \S+ .*--stdin <<'/.test(lines[0]) || !lines[0].endsWith(`<<'${DELIMITER}'`)) return false;
  const rest = lines.slice(1);
  const first = rest.indexOf(DELIMITER);
  if (first === -1) return false;
  return rest.slice(first + 1).some((line) => line.trim() !== '');
}

/** True when the command is the /forge:start injection of this plugin with no user text: the form that moves a feature after a branch rename. */
function startWithoutText(command, pluginRoot) {
  const lines = command.replace(/\\/g, '/').split(/\r?\n/);
  const root = String(pluginRoot).replace(/\\/g, '/').replace(/\/+$/, '');
  const head = new RegExp(`^node "([^"]+)/scripts/cli\\.js" entry start --session "[^"]*" --stdin <<'${DELIMITER}'$`).exec(lines[0]);
  if (!head || head[1] !== root) return false;
  const end = lines.indexOf(DELIMITER, 1);
  return end !== -1 && lines.slice(1, end).every((line) => line.trim() === '') && lines.slice(end + 1).every((line) => line.trim() === '');
}

/** The user typed /forge:start with no text: record a K07 branch move in the protected store here, outside the sandbox. A failure changes nothing. */
function recordMove(input, command, pluginRoot, cwd) {
  if (input.invoked_by !== 'user' || text(input.command_name).replace(/^\/+/, '') !== 'forge:start' || !startWithoutText(command, pluginRoot)) return;
  try {
    require('../lib/protected-feature').moveForStart(require('../lib/gitdir').findRepo(cwd));
  } catch (err) {
    void err;
  }
}

/** Run the typed action here, outside the sandbox, and write its result ticket into the protected folder. */
async function act(h, input, parsed, cwd) {
  const typed = require('../typed');
  const session = text(input.session_id);
  if (session === '' || session !== parsed.argv[2] || typed.parse(parsed.argv).refusal) return;
  const ticket = { session_id: session, prompt_id: text(input.prompt_id), command_name: 'forge:' + parsed.argv[0] };
  const env = Object.assign({}, process.env, { CLAUDE_CODE_SESSION_ID: session });
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try {
    await typed.act(parsed.argv, { env, cwd, pluginRoot: h.pluginRoot, ticket, personal: h.personalDir, command: commandOf(input) });
  } finally {
    process.stdout.write = write;
  }
}

/**
 * PreSkillShellCommand: liveness; for a typed forge command the check that the user typed it, then the action itself; for /forge:start with no text the protected branch move.
 * <remarks>The injection that runs after this hook is sandboxed and only prints the result. Without this hook a typed command changes nothing.</remarks>
 */
async function run(h) {
  const input = h.input || {};
  const cwd = text(input.cwd) || process.cwd();
  touch(h, cwd);
  const command = commandOf(input);
  if (markerBreak(command)) return h.out.deny(messages['K-MARKER']());
  const parsed = tickets.parseInjection(command, h.pluginRoot);
  if (!parsed.isTyped) {
    recordMove(input, command, h.pluginRoot, cwd);
    return h.out.pass();
  }
  const name = nameOf(input, parsed.argv);
  if (input.invoked_by !== 'user') return h.out.deny(messages['K-NOTUSER'](name));
  if (text(input.command_name).replace(/^\/+/, '') !== 'forge:' + parsed.argv[0]) return h.out.deny(messages['K-NOTUSER']('forge:' + parsed.argv[0]));
  if (parsed.bad) return h.out.deny(messages['K-ARGS'](name));
  await act(h, input, parsed, cwd);
  return h.out.pass();
}

module.exports = { blocking: true, scope: 'always', run, messages, markerBreak, startWithoutText };
