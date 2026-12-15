'use strict';
const fs = require('node:fs');
const path = require('node:path');
const coverage = require('../lib/coverage');

const USAGE = 'forgectl coverage [--task T-nnn | --milestone | --final] [--report <path>]... [--json]';
const SCOPE_FLAGS = { '--milestone': 'milestone', '--final': 'final' };
const MAX_FILES = 30;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl coverage: usage: ' + USAGE);
}

function parse(argv) {
  const opts = { scope: null, task: null, reports: [], json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    let scope = SCOPE_FLAGS[arg] || null;
    if (arg === '--json') {
      opts.json = true;
      continue;
    }
    if (arg === '--report') {
      const file = argv[i += 1];
      if (!file) throw usage();
      opts.reports.push(file);
      continue;
    }
    if (arg === '--task') {
      opts.task = argv[i += 1];
      if (!/^T-\d{3}$/.test(String(opts.task))) throw usage();
      scope = 'task';
    }
    if (scope === null || opts.scope !== null) throw usage();
    opts.scope = scope;
  }
  if (opts.scope === null) opts.scope = 'milestone';
  return opts;
}

function age(ms) {
  const minutes = Math.max(0, Math.round(ms / 60000));
  return minutes < 120 ? `${minutes} min old` : `${Math.round(minutes / 60)} h old`;
}

function reportLine(ctx, result) {
  const first = result.reports[0];
  let old = '';
  try {
    const abs = path.isAbsolute(first) ? first : path.join(ctx.repo.top, first);
    old = ` (${age(ctx.now().getTime() - fs.statSync(abs).mtimeMs)})`;
  } catch (err) {
    old = '';
  }
  return `reports: ${first}${old}${result.reports.length > 1 ? ` and ${result.reports.length - 1} more` : ''}`;
}

function scopeText(result) {
  if (result.scope === 'milestone') return `milestone M${result.milestone}`;
  return result.scope === 'task' ? `task ${result.task}` : result.scope;
}

function print(ctx, result) {
  ctx.out.line(`coverage ${scopeText(result)}: ${coverage.headLine(result)}`);
  const width = Math.min(60, result.files.reduce((max, item) => Math.max(max, item.file.length), 0));
  const order = { 'not-in-report': 0, measured: 1, 'declaration-only': 2 };
  const files = result.files.slice().sort((a, b) => order[a.state] - order[b.state] || (b.missed || []).length - (a.missed || []).length);
  for (const item of files.slice(0, MAX_FILES)) ctx.out.line(coverage.fileLine(item, width));
  if (files.length > MAX_FILES) ctx.out.line(`  ${files.length - MAX_FILES} more files: see the full result`);
  if (result.outside.length > 0) ctx.out.line(`outside the repo, not counted: ${result.outside.length} paths, first ${result.outside[0]}`);
  ctx.out.line(reportLine(ctx, result));
  if (result.source === 'manual' && result.reports.length > 1) ctx.out.line(`manual run: not proof; reports merged: ${result.reports.join(', ')}`);
  if (result.ignored && result.ignored.length > 0) ctx.out.line(`reports ignored (older than the run): ${result.ignored.join(', ')}`);
  ctx.out.line('full result: ' + path.join(ctx.feature.paths.evidence, `coverage-${result.scope}.json`));
}

module.exports = {
  name: 'coverage',
  summary: 'Measure the test coverage of the added lines of a task, a milestone or the feature',
  usage: USAGE,
  parse,
  run(ctx, argv) {
    const opts = parse(argv);
    const result = coverage.runFor(ctx, { scope: opts.scope, task: opts.task, reports: opts.reports });
    if (opts.json) {
      ctx.out.line(JSON.stringify({
        scope: result.scope, ok: result.ok, mode: result.mode, measured: result.measured, notVerified: result.notVerified,
        pct: result.pct, covered: result.covered, total: result.total, min: result.min,
        notInReport: result.files.filter((item) => item.state === 'not-in-report').length,
        file: result.measured ? `evidence/coverage-${result.scope}.json` : null,
      }));
    } else if (!result.measured) ctx.out.line(result.line);
    else print(ctx, result);
    return result.ok ? 0 : 1;
  },
};
