'use strict';
const path = require('node:path');
const signals = require('../lib/signals');

const USAGE = 'forgectl signals lint [--gate spec|design|plan] | observe [--milestone Mn] [--since <ISO time>] [--bundle <dir>] [--wait <seconds>] | drill | trace <trace-id> [--tap <file>] [--expect <service,...>]';
const GATES = ['spec', 'design', 'plan'];
const MAX_PROBLEMS = 30;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function treeOf(ctx) {
  try {
    return ctx.live.tree() || null;
  } catch (err) {
    return null;
  }
}

function usage() {
  return refusal(2, 'forgectl signals: usage: ' + USAGE);
}

function flags(argv, known) {
  const out = { rest: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      out.rest.push(arg);
      continue;
    }
    const at = arg.indexOf('=');
    const name = at > 0 ? arg.slice(2, at) : arg.slice(2);
    if (!known.includes(name)) throw usage();
    const value = at > 0 ? arg.slice(at + 1) : argv[i += 1];
    if (value === undefined || value === '') throw usage();
    out[name] = value;
  }
  return out;
}

function lint(ctx, argv) {
  const opts = flags(argv, ['gate']);
  if (opts.rest.length > 0 || (opts.gate !== undefined && !GATES.includes(opts.gate))) throw usage();
  const gate = opts.gate || signals.defaultGate(ctx);
  const result = signals.lint(ctx, gate);
  if (result.refused) {
    ctx.out.line(result.refused);
    return 1;
  }
  const count = result.problems.length;
  ctx.out.line(`signals lint ${gate}: ${result.ok ? 'green' : 'red'}, ${count} ${count === 1 ? 'problem' : 'problems'}`);
  const all = result.problems.concat(result.warnings);
  for (const item of all.slice(0, MAX_PROBLEMS)) {
    const where = item.line ? `${item.file}:${item.line}` : item.file;
    ctx.out.line(` ${item.level === 'warn' ? 'warning' : 'red'} ${where} ${item.text}`);
  }
  if (all.length > MAX_PROBLEMS) ctx.out.line(` ... and ${all.length - MAX_PROBLEMS} more`);
  ctx.append('signals.linted', { ok: result.ok, tree: treeOf(ctx), gate, result: result.ok ? 'green' : 'red', problems: count, warnings: result.warnings.length });
  return result.ok ? 0 : 1;
}

async function observe(ctx, argv) {
  const opts = flags(argv, ['milestone', 'since', 'bundle', 'wait']);
  if (opts.rest.length > 0) throw usage();
  if (opts.milestone !== undefined && !/^M\d{1,2}$/.test(opts.milestone)) throw usage();
  if (opts.since !== undefined && Number.isNaN(Date.parse(opts.since))) throw usage();
  if (opts.wait !== undefined && !/^\d{1,4}$/.test(opts.wait)) throw usage();
  const record = await signals.observe(ctx, {
    milestone: opts.milestone, since: opts.since, bundleDir: opts.bundle,
    waitMs: opts.wait === undefined ? undefined : Number(opts.wait) * 1000,
  });
  ctx.out.lines(signals.observeLines(record));
  return record.result === 'red' ? 1 : 0;
}

async function drill(ctx, argv) {
  if (argv.length > 0) throw usage();
  try {
    const record = await signals.drill(ctx);
    ctx.out.lines(signals.drillLines(record));
    return record.result === 'red' ? 1 : 0;
  } catch (err) {
    if (err.code !== 'EDRILLREFUSED' || !err.skipped) throw err;
    ctx.out.line(err.message);
    return 0;
  }
}

function tapOf(ctx, given) {
  if (given !== undefined) return path.resolve(ctx.cwd, given);
  const run = signals.readRun(ctx.repo.top);
  if (run === null || typeof run.tap !== 'string' || run.tap === '') throw refusal(1, 'signals trace: no tap in .dev/run.json. Run ./dev up, or pass --tap <file>.');
  return path.resolve(ctx.repo.top, run.tap);
}

async function trace(ctx, argv) {
  const opts = flags(argv, ['tap', 'expect']);
  if (opts.rest.length !== 1) throw usage();
  if (!/^[0-9a-fA-F]{32}$/.test(opts.rest[0])) throw refusal(2, 'signals trace: the trace id must be 32 hex characters.');
  const file = tapOf(ctx, opts.tap);
  const shown = path.relative(ctx.repo.top, file).split(path.sep).join('/');
  const expect = opts.expect === undefined ? [] : opts.expect.split(',').map((item) => item.trim()).filter(Boolean);
  let result = null;
  try {
    result = await signals.trace(file, opts.rest[0], { expect });
  } catch (err) {
    if (err.code !== 'ENOTAP') throw err;
    throw refusal(1, `signals trace: the tap file ${shown} does not exist.`);
  }
  const data = { ok: result.found && result.missingServices.length === 0, tree: treeOf(ctx), spans: result.spans.length, logs: result.logs.length, missing: result.missingServices };
  ctx.append('signals.traced', data);
  if (!result.found) {
    ctx.out.line(`signals trace: no span with this id in ${shown}.`);
    return 1;
  }
  ctx.out.lines(signals.traceLines(result, { max: result.missingServices.length > 0 ? 39 : 40 }));
  if (result.missingServices.length > 0) {
    ctx.out.line(`signals trace: no span from ${result.missingServices.join(', ')}.`);
    return 1;
  }
  return 0;
}

module.exports = {
  name: 'signals',
  summary: 'Lint the signal tables, check the signals of the e2e run in the tap, drill the health endpoints, print one trace',
  usage: USAGE,
  async run(ctx, argv) {
    const subs = { lint, observe, drill, trace };
    const sub = subs[argv[0]];
    if (!sub) throw usage();
    try {
      return await sub(ctx, argv.slice(1));
    } catch (err) {
      if (Number.isInteger(err.exit) && ['EOBSREFUSED', 'EDRILLREFUSED', 'ETRACEID', 'EGATE'].includes(err.code)) {
        ctx.out.line(err.message);
        return err.exit;
      }
      throw err;
    }
  },
};
