'use strict';
const fs = require('node:fs');
const path = require('node:path');
const causes = require('../lib/causes');
const lessons = require('../lib/lessons');
const deliver = require('../lib/lesson-deliver');
const typed = require('../lib/lessons-typed');
const write = require('../lib/lesson-write');

const USAGE = 'forgectl lessons list [--all] [--facts] | match [--phase <p>] [--stack a,b] [--role <r>] [--paths f1,f2] [--max <n>] [--block] | queue --kind lesson|fact|taste|check --text "<text>" [--slot <n>] [--cause <code>] [--stack a,b] [--role a,b] [--trigger <t>] [--replaces <id>] [--scope <s>] [--from <id> --check <kind> --a <x> --b <glob> --bad <s> --good <s>] | check [--base <sha>] [--head <sha>]';
const FLAGS = {
  list: { bools: ['--all', '--facts'], values: [] },
  match: { bools: ['--block'], values: ['--phase', '--stack', '--role', '--paths', '--max'] },
  queue: { bools: [], values: ['--kind', '--text', '--slot', '--cause', '--stack', '--role', '--trigger', '--replaces', '--scope', '--from', '--check', '--a', '--b', '--bad', '--good'] },
  check: { bools: [], values: ['--base', '--head'] },
};
const BUSY = 'lessons: another session is writing the lessons. Try again.';
const MAX_MATCH = 30;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function parse(sub, argv) {
  const spec = FLAGS[sub];
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (spec.bools.includes(flag)) out[flag.slice(2)] = true;
    else if (spec.values.includes(flag) && i + 1 < argv.length) out[flag.slice(2)] = String(argv[i += 1]);
    else throw refusal(2, `lessons: unknown or incomplete option "${String(flag).slice(0, 40)}". Run: forgectl help lessons`);
  }
  return out;
}

function list(ctx, opts) {
  ctx.out.lines(typed.listLines(ctx, { all: opts.all, facts: opts.facts }));
  return 0;
}

function isArmed(ctx) {
  return Boolean(ctx.feature) && ctx.feature.control.state === 'armed';
}

function matchQuery(ctx, opts) {
  const vocab = causes.load(ctx.pluginRoot);
  const q = { phase: opts.phase || deliver.phaseOf(ctx) || 'any', role: opts.role || 'main', via: 'match' };
  if (!vocab.phases.includes(q.phase)) throw refusal(2, `lessons: unknown phase "${q.phase}". Phases: ${vocab.phases.join(' ')}`);
  if (!vocab.roles.includes(q.role)) throw refusal(2, `lessons: unknown role "${q.role}". Roles: ${vocab.roles.join(' ')}`);
  const extra = ctx.feature ? ctx.feature.control.extra : null;
  q.stack = opts.stack ? opts.stack.split(',') : (extra && extra.stack) || [];
  q.paths = opts.paths ? opts.paths.split(',').map((item) => item.trim()).filter(Boolean) : [];
  q.max = lessons.BLOCK_MAX;
  if (opts.max !== undefined) {
    if (!/^[1-9]\d?$/.test(opts.max) || Number(opts.max) > MAX_MATCH) throw refusal(2, `lessons: --max is a number from 1 to ${MAX_MATCH}`);
    q.max = Number(opts.max);
  }
  q.jit = Boolean(ctx.config && ctx.config.jit === true);
  return q;
}

function match(ctx, opts) {
  const q = matchQuery(ctx, opts);
  const all = lessons.readAll(ctx);
  const table = lessons.counters(ctx);
  q.recurred = {};
  for (const id of Object.keys(table)) if (table[id].recurred > 0) q.recurred[id] = table[id].recurred;
  const found = lessons.matchIn(all, q);
  if (isArmed(ctx) && found.ids.length > 0) lessons.match(ctx, q);
  if (opts.block) {
    const text = lessons.block(found, { phase: q.phase });
    if (text !== '') ctx.out.lines(text.split(/\r?\n/));
    return 0;
  }
  if (found.lines.length === 0) ctx.out.line(`lessons: none match (phase ${q.phase}, role ${q.role})`);
  ctx.out.lines(found.lines);
  if (found.more > 0) ctx.out.line(`+${found.more} more matched, not shown: forgectl lessons match --phase ${q.phase} --max ${MAX_MATCH}`);
  return 0;
}

function tagLine(record) {
  if (record.kind === 'lesson') return `tags: stack=${record.stack} role=${record.role} cause=${record.cause}`;
  if (record.kind === 'taste') return `tags: scope=${record.scope}`;
  if (record.kind === 'check') return `tags: from=${record.from} check=${record.check} level=${record.level}`;
  return `tags: cause=${record.cause || 'none'} (a fact of this repo)`;
}

function queue(ctx, opts) {
  if (opts.kind === undefined || (opts.kind !== 'check' && opts.text === undefined)) throw refusal(2, 'lessons: queue needs --kind and --text. Run: forgectl help lessons');
  if (opts.slot !== undefined && !/^[1-9]$/.test(opts.slot)) throw refusal(2, 'lessons: --slot is a number from 1 to 3');
  const scopes = causes.load(ctx.pluginRoot).tasteScopes;
  if (opts.kind === 'taste' && opts.scope !== undefined && !scopes.includes(opts.scope)) {
    throw refusal(1, `lessons: not queued. M1: unknown scope "${opts.scope.slice(0, 40)}". Scopes: ${scopes.join(' ')}`);
  }
  let result;
  try {
    result = write.queue(ctx, Object.assign({}, opts, { slot: opts.slot === undefined ? undefined : Number(opts.slot) }));
  } catch (err) {
    if (err.code === 'ELOCKED') throw refusal(1, BUSY);
    throw err;
  }
  if (!result.ok) {
    if (result.refusal) throw refusal(result.code || 1, result.refusal);
    for (const e of result.errors) process.stderr.write((e.rule === 'hint' ? e.msg : `lessons: not queued. ${e.rule}: ${e.msg}`) + '\n');
    return 1;
  }
  ctx.out.line(`queued as ${result.n} (${result.record.kind}): ${result.record.text}`);
  ctx.out.line(tagLine(result.record));
  ctx.out.line(`The user types /forge:lessons to read it, then saves it with: /forge:lessons accept ${result.n}`);
  return 0;
}

function checksLib(ctx) {
  const file = path.join(ctx.pluginRoot, 'scripts', 'lib', 'lesson-checks.js');
  try {
    const lib = fs.existsSync(file) ? require(file) : null;
    return lib && typeof lib.run === 'function' ? lib : null;
  } catch (err) {
    return null;
  }
}

function check(ctx, opts) {
  if (!isArmed(ctx)) throw refusal(3, 'lessons: check needs an active forge feature on this branch');
  const lib = checksLib(ctx);
  if (!lib) {
    ctx.out.line('lesson checks: not verified (forge stage 2)');
    return 0;
  }
  const result = lib.run(ctx, { base: opts.base, head: opts.head });
  const hits = result.hits || [];
  const broken = result.broken || [];
  ctx.out.line(`lesson checks: ${result.ran} ran, ${hits.length} hit${hits.length === 1 ? '' : 's'}, ${broken.length} broken`);
  for (const hit of hits) {
    ctx.out.line(`${hit.id} (${hit.level}) ${hit.file}${hit.line ? ':' + hit.line : ''}${hit.text ? ` has "${hit.text}"` : ''}${hit.missing ? ` lacks "${hit.missing}"` : ''}`);
    ctx.out.line(`  lesson: ${hit.lesson}`);
    ctx.out.line(`  wrong alarm? /forge:lessons retire ${hit.id}`);
  }
  for (const id of broken) ctx.out.line(`${id} is broken (its own samples fail): it did not run`);
  return result.blocked ? 1 : 0;
}

const SUBS = { list, match, queue, check };

module.exports = {
  name: 'lessons',
  summary: 'List the lessons, print the ones that fit, queue a candidate for the user, run the lesson checks',
  usage: USAGE,
  needs: { repo: false, feature: false, alive: 'never' },
  run(ctx, argv) {
    const sub = argv[0] || 'list';
    if (!Object.prototype.hasOwnProperty.call(SUBS, sub)) {
      throw refusal(2, `lessons: unknown sub-command "${String(sub).slice(0, 40)}". Use: list, match, queue, check. Accept and retire are typed by the user: /forge:lessons`);
    }
    return SUBS[sub](ctx, parse(sub, argv.slice(1)));
  },
};
