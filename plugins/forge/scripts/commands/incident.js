'use strict';
const causes = require('../lib/causes');
const incidents = require('../lib/incidents');
const lint = require('../lib/lesson-lint');
const store = require('../lib/store');

const USAGE = 'forgectl incident --cause <code> --what "<text>" [--ref <seq>] [--kind <kind>] [--task T-nnn] [--gate <gate>] [--missed-by <step>] [--src run|user|text] | forgectl incident --list';
const VALUE_FLAGS = ['--cause', '--what', '--ref', '--kind', '--task', '--gate', '--missed-by', '--src'];
const SOURCES = ['run', 'user', 'text'];
const MAX_WHAT = 160;
const MAX_WORD = 60;
const WORD = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function parse(argv) {
  const out = { list: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--list') out.list = true;
    else if (VALUE_FLAGS.includes(flag) && i + 1 < argv.length) out[flag.slice(2)] = String(argv[i += 1]);
    else throw refusal(2, 'incident: usage: ' + USAGE);
  }
  return out;
}

function codeList(vocab) {
  const codes = vocab.causes.map((c) => c.code);
  const size = Math.ceil(codes.length / 3);
  return [codes.slice(0, size), codes.slice(size, 2 * size), codes.slice(2 * size)].map((part) => part.join(' ')).join('\n');
}

function openWindow(ctx) {
  const all = store.events(ctx);
  const from = incidents.windowOf(all).from;
  return { all, from, list: incidents.build(all.filter((event) => event.seq > from), all) };
}

function listLines(ctx) {
  const window = openWindow(ctx);
  const machine = window.list.filter((incident) => incident.by === 'machine');
  if (window.list.length === 0) return [`incident: no incidents since seq ${window.from}`];
  const lines = [`incident: ${window.list.length} since seq ${window.from} (${machine.length} by scripts, ${window.list.length - machine.length} by the model)`];
  for (const incident of window.list) {
    const state = incident.by === 'model' ? 'by the model' : incident.explained ? 'explained' : 'no cause yet';
    lines.push(`seq ${incident.seq} ${incident.rule}${incident.count > 1 ? ' x' + incident.count : ''} ${incident.cause}: ${state}`);
  }
  return lines;
}

function checkWhat(what) {
  if (typeof what !== 'string' || what.trim() === '' || what.length > MAX_WHAT || /[\r\n]/.test(what)) {
    throw refusal(2, `incident: --what is one line of at most ${MAX_WHAT} characters`);
  }
  if (lint.lint(what, 'what').length > 0) throw refusal(1, 'incident: the text looks like it holds a secret or an address. Write it without.');
  return what.trim();
}

function word(name, value) {
  if (value === undefined) return undefined;
  if (value.length > MAX_WORD || !WORD.test(value)) throw refusal(2, `incident: --${name} is one plain word`);
  return value;
}

function refOf(ctx, opts) {
  if (opts.ref === undefined) return null;
  const seq = /^[1-9]\d{0,8}$/.test(opts.ref) ? Number(opts.ref) : NaN;
  const found = openWindow(ctx).list.find((incident) => incident.by === 'machine' && incident.seqs.includes(seq));
  if (!found) throw refusal(1, `incident: seq ${opts.ref} is not an incident. See: forgectl incident --list`);
  return { seq: found.seq, rule: found.rule };
}

function record(ctx, opts) {
  const vocab = causes.load(ctx.pluginRoot);
  if (!causes.cause(opts.cause, vocab)) {
    process.stderr.write(`incident: unknown cause "${opts.cause === undefined ? '' : opts.cause.slice(0, 60)}". Codes:\n${codeList(vocab)}\n`);
    return 2;
  }
  const text = checkWhat(opts.what);
  if (opts.kind !== undefined && !vocab.kinds.includes(opts.kind)) throw refusal(2, `incident: unknown kind "${opts.kind}". Kinds: ${vocab.kinds.join(' ')}`);
  if (opts.src !== undefined && !SOURCES.includes(opts.src)) throw refusal(2, `incident: --src is one of ${SOURCES.join(', ')}`);
  if (opts.cause === 'review.missed' && !opts['missed-by']) {
    throw refusal(1, 'incident: review.missed needs --missed-by <step> (the check that should have caught it), for example --missed-by review, verify, spec-check, attack, test');
  }
  const ref = refOf(ctx, opts);
  let src = opts.src;
  if (!src) src = ref ? 'run' : opts.kind === 'user' ? 'user' : 'text';
  const data = { cause: opts.cause, text, kind: opts.kind || (ref ? undefined : 'other'), src };
  if (ref) data.ref = ref.seq;
  for (const [key, flag] of [['task', 'task'], ['gate', 'gate'], ['missed_by', 'missed-by']]) {
    const value = word(flag, opts[flag]);
    if (value !== undefined) data[key] = value;
  }
  if (data.kind === undefined) delete data.kind;
  const seq = store.append(ctx, 'incident.recorded', data).seq;
  ctx.out.line(`incident recorded: seq ${seq}, cause ${opts.cause}${ref ? `, explains seq ${ref.seq} (${ref.rule})` : ''}`);
  return 0;
}

module.exports = {
  name: 'incident',
  summary: 'Record the cause of something that went wrong, or list the open incidents',
  usage: USAGE,
  needs: { feature: false },
  run(ctx, argv) {
    if (!ctx.feature || ctx.feature.control.state !== 'armed') throw refusal(3, 'incident: no active forge feature on this branch');
    const opts = parse(argv);
    if (opts.list) {
      ctx.out.lines(listLines(ctx));
      return 0;
    }
    return record(ctx, opts);
  },
};
