'use strict';
const fs = require('node:fs');
const path = require('node:path');
const deep = require('../lib/deep');

const USAGE = 'forgectl deep start <workflow> [--gate <gate>] [--mode <mode>] [--round n] [--copy] | forgectl deep done <workflow> --file <path>';
const KNOWN = Object.keys(deep.WORKFLOWS).join(' ');
const MAX_INLINE = 240;
const MAX_RESULT_BYTES = 2 * 1024 * 1024;
const VALUE_FLAGS = { '--gate': 'gate', '--mode': 'mode', '--round': 'round', '--file': 'file' };
const START_FLAGS = ['gate', 'mode', 'round', 'copy'];
const DONE_FLAGS = ['file'];

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'deep: usage: ' + USAGE);
}

function parse(argv, allowed) {
  const out = { name: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--copy') out.copy = true;
    else if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, arg)) {
      const value = argv[i + 1];
      if (typeof value !== 'string' || value === '' || value.startsWith('--')) throw usage();
      out[VALUE_FLAGS[arg]] = value;
      i += 1;
    } else if (arg.startsWith('-') || out.name !== null) throw usage();
    else out.name = arg;
  }
  if (out.name === null) throw usage();
  for (const key of Object.keys(out)) {
    if (key !== 'name' && !allowed.includes(key)) throw usage();
  }
  return out;
}

function needKnown(name) {
  if (!deep.known(name)) throw refusal(1, `refused: unknown workflow ${name}. Known: ${KNOWN}`);
}

function needDeep(ctx) {
  if (ctx.feature.control.depth !== 'deep') throw refusal(1, 'refused: depth is standard: use the single-agent steps of forgectl next');
}

function optional(name) {
  try {
    return require(name);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

// #region Start

function touchesStack(name, mode) {
  return name === 'final-verify' || (name === 'attack' && mode === 'final');
}

/** The stack of the checkout: { up: true | false | null, baseUrl }. up is null when no launcher library can tell. */
function stackOf(ctx) {
  const launcher = optional('../lib/launcher');
  if (!launcher || typeof launcher.isUp !== 'function') return { up: null, baseUrl: null };
  const up = Boolean(launcher.isUp(ctx));
  const baseUrl = up && typeof launcher.baseUrl === 'function' ? launcher.baseUrl(ctx) || null : null;
  return { up, baseUrl };
}

function stackChecks(ctx, deps) {
  const guard = deps.guard(ctx, 'attack');
  if (!guard.ok) throw refusal(1, 'refused: data targets are not confirmed as local: no attack and no walk');
  const stack = deps.stack(ctx);
  if (stack.up === false) throw refusal(1, 'refused: the stack is not up: run ./dev up');
  return stack;
}

function argsLine(call) {
  const inline = '  args: ' + JSON.stringify(call.args);
  if (inline.length <= MAX_INLINE) return inline;
  return `  args: the JSON object in the file "${call.argsFile}" (read it and pass it unchanged)`;
}

/** The printed lines of a start: the exact tool call and the two follow-up lines. */
function startLines(name, call, notes) {
  const target = call.scriptPath ? `scriptPath: ${call.scriptPath}` : `name: forge:${name}`;
  return [
    'Call the Workflow tool once:',
    '  ' + target,
    argsLine(call),
    ...notes,
    `It runs in the background. When its result arrives: forgectl deep done ${name} --file <output-file of the notification>`,
    'If the tool is missing or the call is refused: forgectl guide deep   (part "Fallback")',
  ];
}

function start(ctx, argv, deps) {
  const opts = parse(argv, START_FLAGS);
  needKnown(opts.name);
  needDeep(ctx);
  const notes = [];
  if (touchesStack(opts.name, opts.mode)) {
    const stack = stackChecks(ctx, deps);
    opts.baseUrl = stack.baseUrl;
    if (stack.up === null) notes.push('Not checked: that the stack is up. Run ./dev up first and give the agents the base URL it prints.');
  }
  let args;
  try {
    args = deep.buildArgs(ctx, opts.name, opts);
  } catch (err) {
    if (err && err.code === 'EDEEP_PRECONDITION') throw refusal(1, 'refused: ' + err.message);
    throw err;
  }
  const call = { args, argsFile: deep.writeArgs(ctx, opts.name, args), scriptPath: opts.copy ? deep.copyScript(ctx, opts.name) : null };
  ctx.append('deep.started', {
    workflow: opts.name, mode: args.mode || null, gate: args.gate || null, round: args.round || null, argsHash: deep.argsHash(args),
  });
  ctx.out.lines(startLines(opts.name, call, notes));
  return 0;
}

// #endregion

// #region Done

function readResult(name, file) {
  let text;
  try {
    if (fs.statSync(file).size > MAX_RESULT_BYTES) throw refusal(1, `refused: the result of ${name} does not match its shape: the file is over 2 MB`);
    text = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  } catch (err) {
    if (err.exit) throw err;
    throw refusal(1, `refused: the result file cannot be read: ${file}`);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw refusal(1, `refused: the result of ${name} does not match its shape: the file is not JSON`);
  }
  if (json && typeof json === 'object' && !Array.isArray(json) && json.result && typeof json.result === 'object' && !Array.isArray(json.result)) {
    const inner = deep.checkResult(name, json.result);
    if (inner.ok) return json.result;
  }
  return json;
}

function countText(counts) {
  return Object.keys(counts).map((key) => `${counts[key]} ${key}`).join(', ');
}

function nextLine(name, file, gate) {
  if (name === 'review') return `next: forgectl review-check add "${file}" --source review`;
  if (name === 'attack') return `next: forgectl review-check add "${file}" --source attack`;
  if (name === 'prep') return `next: the notes wait for the approval of the gate ${gate}. forgectl next`;
  if (name === 'design-options') return 'next: write the options and your choice into design.md (forgectl guide design). Read the stored file first.';
  return 'next: fix every "weak", "missing" and failed walk step, then forgectl done';
}

/** The printed lines of a stored result. */
function doneLines(name, json, file, counts, incomplete) {
  const lines = [`deep ${name}: stored. ${countText(counts)}`, `file: ${file}`];
  if (incomplete) lines.push('INCOMPLETE: one or more agents failed. Their part is missing. Run the workflow again, or do that part with the fallback of forgectl guide deep.');
  lines.push(nextLine(name, file, json.gate));
  return lines;
}

function done(ctx, argv) {
  const opts = parse(argv, DONE_FLAGS);
  needKnown(opts.name);
  if (!opts.file) throw usage();
  const store = require('../lib/store');
  if (!store.lastEvent(ctx, 'deep.started', (event) => event.data && event.data.workflow === opts.name)) {
    throw refusal(1, `refused: no deep.start for ${opts.name} in this feature`);
  }
  const json = readResult(opts.name, path.resolve(ctx.cwd, opts.file));
  const checked = deep.checkResult(opts.name, json);
  if (!checked.ok) throw refusal(1, `refused: the result of ${opts.name} does not match its shape: ${checked.errors[0]}`);
  let file;
  try {
    file = deep.storeResult(ctx, opts.name, json);
  } catch (err) {
    if (err && err.code === 'EDEEP_SHAPE') throw refusal(1, 'refused: ' + err.message);
    throw err;
  }
  const counts = deep.countsOf(opts.name, json);
  const incomplete = deep.isIncomplete(json);
  ctx.append('deep.done', { workflow: opts.name, fileRel: deep.fileRel(ctx, file), counts, incomplete });
  ctx.out.lines(doneLines(opts.name, json, file, counts, incomplete));
  return 0;
}

// #endregion

const DEPS = {
  guard: (ctx, kind) => require('../lib/targets').guard(ctx, kind),
  stack: stackOf,
};

module.exports = {
  name: 'deep',
  summary: 'Deep mode: print the Workflow tool call of a forge workflow, and store its result',
  usage: USAGE,
  maxLines: 12,
  startLines,
  doneLines,
  stackOf,
  deps: DEPS,
  run(ctx, argv) {
    const sub = argv[0];
    if (sub === 'start') return start(ctx, argv.slice(1), module.exports.deps);
    if (sub === 'done') return done(ctx, argv.slice(1));
    throw usage();
  },
};
