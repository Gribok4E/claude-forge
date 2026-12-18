'use strict';
const path = require('node:path');
const coldstart = require('../lib/coldstart');
const failfacts = require('../lib/failfacts');

const USAGE = 'forgectl coldstart [--level] [--if-needed] [--allow-dirty] [--keep] [--work <dir>] [--step-timeout <seconds>]';
const PER_LINE = 3;
const MAX_STEP_LINES = 12;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl coldstart: usage: ' + USAGE);
}

function parse(argv) {
  const opts = { mode: 'full' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--level') opts.mode = 'level';
    else if (arg === '--if-needed') opts.ifNeeded = true;
    else if (arg === '--allow-dirty') opts.allowDirty = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--work' && argv[i + 1]) opts.workDir = argv[i += 1];
    else if (arg === '--step-timeout' && /^[1-9]\d{0,4}$/.test(String(argv[i + 1]))) opts.stepTimeoutMs = Number(argv[i += 1]) * 1000;
    else throw usage();
  }
  return opts;
}

function seconds(ms) {
  return (ms / 1000).toFixed(1);
}

function stepText(step) {
  const head = `${step.ok ? 'ok' : 'FAIL'} ${step.name}`;
  if (step.timedOut) return `${head} (timeout)`;
  if (step.name === 'control-dead-target' && step.counts) return `${head} (${step.counts.total} tests, ${step.counts.passed} passed)`;
  if (step.name === 'control-stack-down' || (!step.ok && step.exit !== undefined)) return `${head} (exit ${step.exit})`;
  if (step.name === 'e2e' && step.counts) return `${head} (${step.counts.total})`;
  if (!step.ok && step.problems) return `${head} (${step.problems[0]})`;
  return head;
}

function leakText(leaks) {
  const parts = [];
  for (const [name, label] of [['containers', 'container'], ['volumes', 'volume'], ['networks', 'network'], ['openPorts', 'open port'], ['pids', 'process'], ['files', 'file'], ['trackedChanged', 'changed tracked file']]) {
    if (leaks[name].length) parts.push(`${leaks[name].length} ${label}: ${leaks[name].slice(0, 2).join(', ')}`);
  }
  return parts.join('; ');
}

/** The printed lines of a record, at most 40. */
function render(record, last) {
  const short = (id) => String(id || '').slice(0, 8) || '-';
  const level = record.level === null ? '' : `  level ${record.level}`;
  const lines = [`coldstart ${record.result}  tree ${short(record.tree)}  commit ${short(record.commit)}  ${seconds(record.totalMs)} s${level}`];
  if (record.reason) lines.push(` skipped: ${record.reason}`);
  const steps = record.steps.filter((s) => s.name !== 'clone' || !s.ok).map(stepText);
  for (let i = 0; i < steps.length && lines.length <= MAX_STEP_LINES; i += PER_LINE) lines.push(' ' + steps.slice(i, i + PER_LINE).join(' | '));
  if (record.hollow.length) lines.push(` hollow (passed at a dead address): ${record.hollow.slice(0, 5).join('; ')}`);
  const leaks = leakText(record.leaks);
  if (leaks) lines.push(` left behind: ${leaks}`);
  if (record.outsideHome.length) lines.push(` written outside the temp home: ${record.outsideHome.slice(0, 3).join(', ')}`);
  if (record.emulated.length) lines.push(` emulated: ${record.emulated.join(', ')}`);
  if (record.dirty) lines.push(' dirty tree: no gate accepts this record');
  if (record.mode === 'level') lines.push(' mode: level (a measurement, not a proof)');
  lines.push(` not verified: ${record.notVerified.join(', ')}`);
  if (record.log) lines.push(` failure log: ${record.log}`, ...(last || []));
  if (record.kept) lines.push(` kept: ${record.kept.clone}`);
  if (record.left) lines.push(` not deleted (a process still holds it): ${record.left.join(', ')}`);
  lines.push(` record: ${record.record}`);
  return lines;
}

module.exports = {
  name: 'coldstart',
  summary: 'Start the product from a clean clone and prove that it stops without leftovers',
  usage: USAGE,
  render,
  async run(ctx, argv, testOptions) {
    const opts = Object.assign(parse(argv), testOptions);
    let record;
    try {
      record = await coldstart.runColdstart(ctx, opts);
    } catch (err) {
      if (err && err.code === 'ECOLDREFUSED') throw refusal(1, err.message);
      throw err;
    }
    ctx.out.lines(render(record, record.log ? failfacts.tail(path.join(ctx.feature.dir, ...record.log.split('/')), { lines: 16 }) : []));
    return record.result === 'red' && record.mode !== 'level' ? 1 : 0;
  },
};
