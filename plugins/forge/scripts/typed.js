#!/usr/bin/env node
'use strict';
const path = require('node:path');
const tickets = require('./lib/tickets');

const MAX_LINES = 12;
const USAGE = 'usage: /forge:approve <gate> <id>, /forge:pause or /forge:lessons [list | accept <ids> | retire <ids>]';
const NO_TICKET = 'this command counts only when the user types it alone on one line. Nothing changed.';
const BUSY = 'forge is busy (a lock is held). Nothing changed. Type the command again.';
const LESSON_WRITES = new Set(['accept', 'drop', 'retire', 'level', 'promote']);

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

function recordLesson(ctx, parsed, result, ticket) {
  if (!result.ok || parsed.command !== 'lessons' || !LESSON_WRITES.has(parsed.args[0])) return;
  require('./lib/protected').recordLesson(ctx.personal, {
    sub: parsed.args[0], ids: parsed.args.slice(1), session: parsed.session, prompt: ticket.prompt_id || null, t: ctx.now().toISOString(),
  });
}

async function dispatch(parsed, ctx, ticket, opts) {
  try {
    return await parsed.mod.run(ctx, parsed.args, { ticket, load: opts.load, loadLib: opts.loadLib });
  } catch (err) {
    if (err && err.code === 'ELOCKED') return refusal('T15', BUSY);
    throw err;
  }
}

function freshFeature(ctx) {
  if (!ctx.feature || (ctx.lookup && ctx.lookup.moved)) return;
  ctx.feature.control = require('./lib/control').load(ctx.feature.dir, { fresh: true });
  ctx.forget();
}

function collector() {
  let text = '';
  return { stream: { write(chunk) { text += String(chunk); return true; } }, text: () => text };
}

/**
 * Run the action of a typed command. Only the PreSkillShellCommand hook calls it, outside the sandbox, after it checked that the user typed it.
 * options: { env, cwd, now, pluginRoot, ticket: { prompt_id, session_id, command_name }, load, loadLib }. Returns { text } or { crash }.
 * <remarks>It refuses (T01) when ticket.command_name is not the forge command of argv.</remarks>
 */
async function perform(argv, options) {
  const opts = options || {};
  const parsed = parse(argv);
  if (parsed.refusal) return { text: linesOf(parsed.command || 'typed', parsed.refusal).join('\n') + '\n' };
  const box = collector();
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();
  const ticket = opts.ticket || {};
  if (ticket.command_name !== 'forge:' + parsed.command) return { text: linesOf(parsed.command, refusal('T01', NO_TICKET)).join('\n') + '\n' };
  try {
    const ctx = require('./lib/ctx').createCtx({
      cwd: opts.cwd || process.cwd(), env: opts.env || process.env, stream: box.stream, origin: 'typed', command: parsed.command,
      maxLines: MAX_LINES, now: nowFn, pluginRoot: opts.pluginRoot, sessionId: parsed.session,
    });
    freshFeature(ctx);
    const result = await dispatch(parsed, ctx, ticket, opts);
    record(ctx, parsed.command, result);
    recordLesson(ctx, parsed, result, ticket);
    ctx.out.lines(linesOf(parsed.command, result));
    ctx.out.finish();
    return { text: box.text() };
  } catch (err) {
    return { crash: oneLine((err && err.message) || err) };
  }
}

/**
 * perform, then write its result ticket into the protected folder, as the PreSkillShellCommand hook does.
 * options: the options of perform plus { personal, command }. Returns the ticket file.
 */
async function act(argv, options) {
  const opts = options || {};
  const cwd = opts.cwd || process.cwd();
  const personal = opts.personal || require('./lib/paths').personalRoot(opts.env || process.env);
  const ticket = opts.ticket || {};
  const done = await perform(argv, Object.assign({}, opts, { cwd }));
  const dir = tickets.dir(require('./lib/gitdir').findRepo(cwd), personal);
  const now = Date.now();
  tickets.sweep(dir, now);
  tickets.drop(dir, { sessionId: ticket.session_id, argv, cwd, now });
  return tickets.write(dir, Object.assign({ v: 1, argv, command: opts.command || '', cwd, time: now }, ticket, done));
}

function crashText(message) {
  return `forge typed command: internal error: ${oneLine(message)}. Run /forge:doctor\n`;
}

/**
 * The injection of a typed command (sandboxed): prints the result that the hook wrote, at most 12 lines. It writes nothing.
 * Returns 0 for OK and for a refusal, 1 when the action crashed.
 */
async function main(argv, options) {
  const opts = options || {};
  const env = opts.env || process.env;
  const cwd = opts.cwd || process.cwd();
  const stream = opts.stream || process.stdout;
  const errors = opts.errors || process.stderr;
  const nowFn = typeof opts.now === 'function' ? opts.now : () => new Date();
  const parsed = parse(argv);
  if (parsed.refusal) {
    stream.write(linesOf(parsed.command || 'typed', parsed.refusal).join('\n') + '\n');
    return 0;
  }
  let found = null;
  if (env.CLAUDE_CODE_SESSION_ID === parsed.session) {
    const repo = require('./lib/gitdir').findRepo(cwd);
    const personal = require('./lib/paths').personalRoot(env);
    found = tickets.consume(tickets.dirs(repo, personal), { sessionId: parsed.session, argv: parsed.argv, cwd, now: nowFn().getTime() });
  }
  if (!found || (typeof found.text !== 'string' && typeof found.crash !== 'string')) {
    stream.write(linesOf(parsed.command, refusal('T01', NO_TICKET)).join('\n') + '\n');
    return 0;
  }
  if (typeof found.crash === 'string') {
    errors.write(crashText(found.crash));
    return 1;
  }
  stream.write(found.text);
  return 0;
}

function crashed(err) {
  process.stderr.write(crashText((err && err.message) || err));
  process.exitCode = 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  }, crashed);
}

module.exports = { main, perform, act, parse, MAX_LINES };
