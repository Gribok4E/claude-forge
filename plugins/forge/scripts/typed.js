#!/usr/bin/env node
'use strict';
const path = require('node:path');
const tickets = require('./lib/tickets');

const MAX_LINES = 12;
const USAGE = 'usage: /forge:approve <gate>, /forge:pause or /forge:lessons [list | accept <ids> | retire <ids>]';
const NO_TICKET = 'this command counts only when the user types it alone on one line. Nothing changed.';
const BUSY = 'forge is busy (a lock is held). Nothing changed. Type the command again.';

function refusal(code, text, extra) {
  return Object.assign({ ok: false, code, text }, extra);
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function loadCommand(name) {
  return require(path.join(__dirname, 'typed', name + '.js'));
}

/** Split the arguments of typed.js: { command, session, args } or { refusal }. */
function parse(argv) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const command = list[0];
  if (!tickets.COMMANDS.includes(command)) return { command: null, refusal: refusal('T00', USAGE) };
  const mod = loadCommand(command);
  if (list[1] !== '--session' || !tickets.SESSION.test(list[2] || '')) return { command, refusal: refusal('T00', mod.usage) };
  const args = list.slice(3);
  if (list.length > tickets.MAX_WORDS || args.some((word) => !tickets.WORD.test(word))) {
    return { command, refusal: refusal('T10', `takes only names and IDs. Example: ${mod.example}`) };
  }
  return { command, session: list[2], args, argv: list, mod, refusal: mod.precheck(args) };
}

function takeTicket(parsed, env, cwd, now) {
  if (env.CLAUDE_CODE_SESSION_ID !== parsed.session) return null;
  const repo = require('./lib/gitdir').findRepo(cwd);
  const personal = require('./lib/paths').personalRoot(env);
  return tickets.consume(tickets.dir(repo, personal), { sessionId: parsed.session, argv: parsed.argv, cwd, now: now.getTime() });
}

function linesOf(command, result) {
  const more = Array.isArray(result.lines) ? result.lines.map(String) : [];
  const first = result.ok
    ? `FORGE OK ${command}${result.head ? ' ' + result.head : ''}`
    : `FORGE REFUSED ${result.code}: ${oneLine(result.text)}`;
  return [first].concat(more);
}

function record(ctx, command, result) {
  if (result.ok || result.code === 'T15' || !ctx.feature || ctx.feature.control.damaged) return;
  try {
    const data = { command, code: result.code };
    if (result.gate) data.gate = result.gate;
    ctx.append('typed.refused', data);
  } catch (err) {
    return;
  }
}

async function dispatch(parsed, ctx, ticket, opts) {
  if (!ticket) return refusal('T01', NO_TICKET);
  try {
    return await parsed.mod.run(ctx, parsed.args, { ticket, load: opts.load, loadLib: opts.loadLib });
  } catch (err) {
    if (err && err.code === 'ELOCKED') return refusal('T15', BUSY);
    throw err;
  }
}

/** Run one typed command: prints at most 12 lines and returns 0 for OK and for a refusal. A throw is a crash. */
async function main(argv, options) {
  const opts = options || {};
  const env = opts.env || process.env;
  const cwd = opts.cwd || process.cwd();
  const stream = opts.stream || process.stdout;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();
  const parsed = parse(argv);
  if (parsed.refusal) {
    stream.write(linesOf(parsed.command || 'typed', parsed.refusal).join('\n') + '\n');
    return 0;
  }
  const ticket = takeTicket(parsed, env, cwd, nowFn());
  const ctx = require('./lib/ctx').createCtx({
    cwd, env, stream, origin: ticket ? 'typed' : 'cli', command: parsed.command, maxLines: MAX_LINES, now: nowFn, pluginRoot: opts.pluginRoot,
  });
  const result = await dispatch(parsed, ctx, ticket, opts);
  record(ctx, parsed.command, result);
  ctx.out.lines(linesOf(parsed.command, result));
  ctx.out.finish();
  return 0;
}

function crashed(err) {
  process.stderr.write(`forge typed command: internal error: ${oneLine((err && err.message) || err)}. Run /forge:doctor\n`);
  process.exitCode = 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, crashed);
}

module.exports = { main, parse, MAX_LINES };
