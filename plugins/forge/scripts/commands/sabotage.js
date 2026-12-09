'use strict';
const fs = require('node:fs');
const path = require('node:path');
const sabotage = require('../lib/sabotage');

const USAGE = 'forgectl sabotage plan [--json] | forgectl sabotage run --from <file> [--retry] [--json] | forgectl sabotage run (only when the plan asks for 0 faults)';
const REFUSALS = new Set(['ECONTROL', 'EDIRTY', 'ETARGETS', 'EMAINCHANGED', 'EFAULT', 'ECOUNT', 'ERETRY', 'ENOMILESTONE', 'EWORKTREE', 'ESURVIVOR']);

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl sabotage: usage: ' + USAGE);
}

function translate(err) {
  if (err && err.code === 'EPLAN') return refusal(1, `sabotage: ${err.message}.`);
  if (err && REFUSALS.has(err.code)) return refusal(1, /^sabotage: /.test(err.message) ? err.message : `sabotage: ${err.message}.`);
  return err;
}

function parseRun(argv) {
  const args = { from: null, retry: false, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--retry') args.retry = true;
    else if (argv[i] === '--json') args.json = true;
    else if (argv[i] === '--from' && typeof argv[i + 1] === 'string' && args.from === null) args.from = argv[++i];
    else throw usage();
  }
  if (args.from === '' || (args.from === null && args.retry)) throw usage();
  return args;
}

function faultFile(ctx, from) {
  const file = path.resolve(ctx.cwd, from);
  const rel = path.relative(ctx.repo.top, file);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw refusal(1, 'sabotage: the fault file must be inside the repository.');
  return file;
}

function readFaults(file, shown) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    throw refusal(1, `sabotage: the fault file ${shown} does not exist. The saboteur writes it (forgectl sabotage plan).`);
  }
  let data;
  try {
    data = JSON.parse(text.replace(/^﻿/, ''));
  } catch (err) {
    throw refusal(1, `sabotage: the fault file ${shown} is not JSON.`);
  }
  if (!data || !Array.isArray(data.faults)) throw refusal(1, `sabotage: the fault file ${shown} needs {"faults": [...]}.`);
  return data.faults;
}

/** A run with no fault file: only when the plan asks for 0 faults. It runs the control suite and records the proof for the code tree. */
function noFaults(ctx) {
  let plan;
  try {
    plan = sabotage.plan(ctx);
  } catch (err) {
    throw translate(err);
  }
  if (plan.reason) throw refusal(1, `sabotage: ${plan.reason}.`);
  if (plan.logic + plan.guards.length > 0) throw usage();
  return [];
}

function showPlan(ctx, argv) {
  if (argv.length > 1 || (argv.length === 1 && argv[0] !== '--json')) throw usage();
  let plan;
  try {
    plan = sabotage.plan(ctx);
  } catch (err) {
    throw translate(err);
  }
  if (argv[0] === '--json') ctx.out.line(JSON.stringify(plan));
  else ctx.out.lines(sabotage.planLines(plan));
  return 0;
}

async function runFaults(ctx, argv) {
  const args = parseRun(argv);
  const file = args.from === null ? null : faultFile(ctx, args.from);
  const faults = file === null ? noFaults(ctx) : readFaults(file, args.from);
  let result;
  try {
    result = await sabotage.run(ctx, { faults, retry: args.retry });
  } catch (err) {
    throw translate(err);
  }
  if (result.ok && file !== null) fs.rmSync(file, { force: true });
  if (args.json) ctx.out.line(JSON.stringify(result));
  else ctx.out.lines(sabotage.resultLines(result));
  return result.ok ? 0 : 1;
}

module.exports = {
  name: 'sabotage',
  summary: 'Plant faults in a throwaway copy of the code and check that the tests catch them',
  usage: USAGE,
  run(ctx, argv) {
    const args = Array.isArray(argv) ? argv : [];
    if (args[0] === 'plan') return showPlan(ctx, args.slice(1));
    if (args[0] === 'run') return runFaults(ctx, args.slice(1));
    throw usage();
  },
};
