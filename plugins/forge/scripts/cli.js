'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const NAME = /^[a-z][a-z0-9-]*$/;
const TYPED_ONLY = new Set(['approve', 'pause', 'adopt', 'typed']);
const DAMAGE_OK = new Set(['status', 'next', 'note', 'doctor', 'selftest', 'entry']);
const OWN_CHECK_LINES = new Set(['status', 'next', 'entry', 'doctor']);
const DEFAULT_NEEDS = { repo: true, feature: true, alive: 'armed' };
const COMMANDS_DIR = path.join(__dirname, 'commands');
const MAX_CHECK_LINES = 3;

let pipeGuard = false;

function refuse(code, text) {
  process.stderr.write(text + '\n');
  return code;
}

function unknown(name) {
  return refuse(2, `forgectl: unknown command "${name}". Run: forgectl help`);
}

function oneLine(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

function commandNames() {
  let files = [];
  try {
    files = fs.readdirSync(COMMANDS_DIR);
  } catch (err) {
    return [];
  }
  return files.filter((file) => file.endsWith('.js')).map((file) => file.slice(0, -3))
    .filter((name) => NAME.test(name) && !TYPED_ONLY.has(name)).sort();
}

function loadCommand(name) {
  if (!commandNames().includes(name)) return null;
  const mod = require(path.join(COMMANDS_DIR, name + '.js'));
  if (!mod || typeof mod.run !== 'function') throw new Error(`the command module "${name}" has no run function`);
  return mod;
}

function summaryOf(name) {
  try {
    return oneLine(loadCommand(name).summary || '');
  } catch (err) {
    return '(this command cannot be loaded)';
  }
}

function help(argv) {
  const { createOutput } = require('./lib/out');
  const out = createOutput({ maxLines: 150 });
  if (argv.length > 0) {
    const name = argv[0];
    if (!NAME.test(name) || TYPED_ONLY.has(name) || !commandNames().includes(name)) return unknown(name);
    const mod = loadCommand(name);
    out.line('usage: ' + (mod.usage || 'forgectl ' + name));
    if (mod.summary) out.line(oneLine(mod.summary));
  } else {
    const names = commandNames();
    const width = names.reduce((max, name) => Math.max(max, name.length), 4);
    out.line('usage: forgectl <command> [arguments]');
    for (const name of names) out.line(`  ${name.padEnd(width)}  ${summaryOf(name)}`.trimEnd());
    out.line(`  ${'help'.padEnd(width)}  Print this list, or the usage of one command: forgectl help <command>`);
  }
  out.finish();
  return 0;
}

function stampOf(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function writeErrorLog(ctx, name, err) {
  const base = ctx && ctx.feature
    ? ctx.feature.paths.logs
    : path.join((ctx && ctx.tempRoot) || path.join(os.tmpdir(), 'forge-norepo'), 'logs');
  const file = path.join(base, `${stampOf(new Date())}-${name}-error.log`);
  try {
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, String((err && err.stack) || err) + '\n', { mode: 0o600 });
    return file;
  } catch (cause) {
    return '(the log could not be written)';
  }
}

function lockName(err) {
  const found = /the lock (.+?) in \d+ ms/.exec(String(err.message));
  if (!found) return 'unknown';
  const base = path.basename(found[1]);
  return base === 'lock' ? path.basename(path.dirname(found[1])) : base;
}

function failure(ctx, name, err) {
  if (err && Number.isInteger(err.exit)) {
    if (err.message) process.stderr.write(oneLine(err.message) + '\n');
    return err.exit;
  }
  if (err && err.code === 'ELOCKED') {
    return refuse(1, `forgectl: forge is busy (lock "${lockName(err)}" is held). Run the command again.`);
  }
  const message = oneLine((err && err.message) || err).replace(/[.]+$/, '');
  return refuse(1, `forgectl: internal error: ${message}. Log: ${writeErrorLog(ctx, name, err)}`);
}

function hooksNeeded(ctx, needs) {
  return needs.alive === 'always' || (needs.alive === 'armed' && Boolean(ctx.lookup && ctx.lookup.armed));
}

function entryRefusal(ctx, needs) {
  const broken = Boolean(ctx.lookup && (ctx.lookup.error || ctx.lookup.ambiguous));
  if (needs.repo && !ctx.repo) return [3, 'forgectl: not inside a git repository'];
  if (needs.feature && !ctx.feature && !broken) {
    return [3, `forgectl: no forge feature on branch "${ctx.branch || '(detached)'}". The user starts one with /forge:start <idea>`];
  }
  if (needs.feature && ctx.feature && ctx.feature.control.state === 'paused') {
    return [3, `forgectl: feature "${ctx.feature.name}" is paused. The user resumes it with /forge:start`];
  }
  if (hooksNeeded(ctx, needs) && !(ctx.alive && ctx.alive.fresh)) {
    return [3, 'forgectl: forge hooks are not running: run /forge:doctor'];
  }
  return null;
}

function isAdoptProposal(ctx, name, args) {
  return name === 'propose' && args[0] === 'adopt' && Boolean(ctx.feature);
}

function checkRefusal(ctx, name, needs, args) {
  if (needs.alive === 'never') return null;
  const block = (code) => ctx.check.find((item) => item.code === code && item.level === 'block');
  const newer = block('K01');
  if (newer) return [1, 'forgectl: ' + newer.line];
  const damaged = block('K02');
  if (damaged && !DAMAGE_OK.has(name) && !isAdoptProposal(ctx, name, args)) return [1, 'forgectl: ' + damaged.line];
  if (ctx.lookup && ctx.lookup.ambiguous) {
    return [1, `forgectl: two features fit this checkout: ${(ctx.lookup.candidates || []).join(', ')}. Run /forge:doctor`];
  }
  return null;
}

function printCheckLines(ctx, name) {
  if (OWN_CHECK_LINES.has(name)) return;
  const lines = require('./lib/card').checkLines(ctx);
  if (lines.length <= MAX_CHECK_LINES) return ctx.out.lines(lines);
  ctx.out.lines(lines.slice(0, MAX_CHECK_LINES - 1));
  ctx.out.line(`check: ${lines.length - MAX_CHECK_LINES + 1} more: run forgectl status`);
}

function ledgerSeq(ctx) {
  return ctx.feature ? require('./lib/store').control(ctx).ledger.seq : null;
}

function journal(ctx, before, args, code, ms) {
  if (!ctx.feature || before === null) return;
  try {
    if (ledgerSeq(ctx) !== before) return;
    ctx.append('cmd.run', { args: args.join(' ').slice(0, 200), exit: code, ms });
  } catch (err) {
    return;
  }
}

function finishBgJob(ctx, code) {
  const job = ctx.env && ctx.env.FORGE_BG_JOB;
  if (typeof job !== 'string' || job === '') return;
  try {
    const bg = require('./lib/bg');
    if (typeof bg.finishJob === 'function') bg.finishJob(ctx, job, code);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return;
    process.stderr.write(`forgectl: the background job "${oneLine(job).slice(0, 60)}" could not be closed: ${oneLine(err.message)}\n`);
  }
}

function leave(ctx, code) {
  if (ctx) finishBgJob(ctx, code);
  return code;
}

async function runCommand(name, mod, args) {
  const started = Date.now();
  let ctx = null;
  try {
    const extra = typeof mod.ctxOptions === 'function' ? mod.ctxOptions(args) : null;
    ctx = require('./lib/ctx').createCtx(Object.assign({}, extra, { origin: 'cli', command: name, maxLines: mod.maxLines || 40 }));
    const needs = Object.assign({}, DEFAULT_NEEDS, mod.needs);
    const first = entryRefusal(ctx, needs);
    if (first) return leave(ctx, refuse(first[0], first[1]));
    ctx.check = require('./lib/check').run(ctx);
    const second = checkRefusal(ctx, name, needs, args);
    if (second) return leave(ctx, refuse(second[0], second[1]));
    printCheckLines(ctx, name);
  } catch (err) {
    return leave(ctx, failure(ctx, name, err));
  }
  let before = null;
  let code;
  try {
    before = ledgerSeq(ctx);
    code = await mod.run(ctx, args);
    if (!Number.isInteger(code)) code = 0;
  } catch (err) {
    code = failure(ctx, name, err);
  }
  journal(ctx, before, args, code, Date.now() - started);
  ctx.out.finish();
  return leave(ctx, code);
}

async function run(argv) {
  const name = argv[0];
  if (name === undefined || name === 'help' || name === '-h' || name === '--help') return help(argv.slice(1));
  if (typeof name !== 'string' || !NAME.test(name)) return unknown(name);
  if (TYPED_ONLY.has(name)) return refuse(2, `forgectl: "${name}" is not a CLI command. The user types /forge:${name}`);
  let mod;
  try {
    mod = loadCommand(name);
  } catch (err) {
    return failure(null, name, err);
  }
  if (!mod) return unknown(name);
  return runCommand(name, mod, argv.slice(1));
}

function ignoreClosedPipe() {
  if (pipeGuard) return;
  pipeGuard = true;
  process.stdout.on('error', (err) => {
    if (err && err.code === 'EPIPE') return;
    throw err;
  });
}

/** Run one forgectl command: sets process.exitCode and returns the exit code. */
async function main(argv) {
  ignoreClosedPipe();
  let code;
  try {
    code = await run(Array.isArray(argv) ? argv : []);
  } catch (err) {
    code = failure(null, 'forgectl', err);
  }
  process.exitCode = code;
  return code;
}

if (require.main === module) main(process.argv.slice(2));

module.exports = { main };
