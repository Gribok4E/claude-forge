'use strict';
const path = require('node:path');

const failfacts = require('../lib/failfacts');

const MAX_NAMES = 4;
const LOG_LINES = 4;
const WORD = { running: 'running', ok: 'ok', failed: 'failed', lost: 'lost' };

function optional(name) {
  try {
    return require('../lib/' + name);
  } catch (err) {
    return null;
  }
}

function jobsOf(ctx) {
  const bg = optional('bg');
  if (!ctx.feature || !bg || typeof bg.listJobs !== 'function') return [];
  return bg.listJobs(ctx);
}

function names(list) {
  const shown = list.slice(0, MAX_NAMES).map((item) => item.job).join(', ');
  return list.length > MAX_NAMES ? `${shown} and ${list.length - MAX_NAMES} more` : shown;
}

function seconds(ms) {
  return Number.isFinite(ms) ? ` ${Math.round(ms / 1000)} s` : '';
}

function statusLine(jobs) {
  if (jobs.length === 0) return [];
  const parts = [];
  for (const state of ['running', 'failed', 'lost', 'ok']) {
    const list = jobs.filter((item) => item.state === state);
    if (list.length > 0) parts.push(`${list.length} ${WORD[state]} (${names(list)})`);
  }
  return parts.length === 0 ? [] : ['jobs: ' + parts.join(' | ')];
}

function logOf(ctx, job) {
  return path.join(ctx.feature.dir, ...String(job.logRel).split('/'));
}

function jobLines(ctx, jobs) {
  const lines = [];
  const of = (state) => jobs.filter((item) => item.state === state);
  for (const job of of('failed')) {
    const last = failfacts.tail(logOf(ctx, job), { lines: LOG_LINES });
    lines.push(`job ${job.job} failed (exit ${job.code}). ${last.length > 0 ? 'Its last lines are below. ' : `Run it again: forgectl ${job.argv.join(' ')}. `}Log: ${logOf(ctx, job)}`, ...last);
  }
  for (const job of of('lost')) lines.push(`job ${job.job} was stopped before its end. Run it again: forgectl ${job.job}. Log: ${logOf(ctx, job)}`);
  for (const job of of('running')) lines.push(`job ${job.job} is running${seconds(job.ms)}. Do not wait for it.`);
  for (const job of of('ok').filter((item) => item.result)) lines.push(`job ${job.job}: ${job.result} (exit ${job.code}). Show it: forgectl ${job.argv.join(' ')}. Log: ${logOf(ctx, job)}`);
  const ok = of('ok').filter((item) => !item.result);
  if (ok.length > 0) lines.push(`jobs done: ${names(ok)}. Logs: ${path.join(ctx.feature.dir, 'logs')}`);
  return lines;
}

function proposedGate(ctx) {
  const state = typeof ctx.state === 'function' ? ctx.state() : null;
  const gates = state && Array.isArray(state.gates) ? state.gates : [];
  const open = gates.find((gate) => gate.own === 'proposed');
  return open ? open.gate : null;
}

function prepLine(ctx) {
  const deep = optional('deep');
  if (!ctx.feature || !deep || typeof deep.prepState !== 'function') return [];
  if (ctx.feature.control.depth !== 'deep') return [];
  const gate = proposedGate(ctx);
  if (!gate) return [];
  const state = deep.prepState(ctx, gate);
  if (state === 'fresh') return [`prep ${gate}: fresh`];
  if (state === 'stale') return [`prep ${gate}: out of date (a document changed). Run: forgectl deep start prep --gate ${gate}`];
  return [];
}

function safe(fn) {
  try {
    return fn();
  } catch (err) {
    return [];
  }
}

module.exports = {
  name: 'jobs',
  order: 70,
  /** One line with the background jobs by state, one line for the deep preparation. */
  status(ctx) {
    return safe(() => statusLine(jobsOf(ctx))).concat(safe(() => prepLine(ctx)));
  },
  /** What to do about each job: failed and lost first, then running, then the finished ones. */
  next(ctx) {
    return safe(() => jobLines(ctx, jobsOf(ctx))).concat(safe(() => prepLine(ctx)));
  },
};
