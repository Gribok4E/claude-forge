'use strict';
const metrics = require('../lib/metrics');

const USAGE = 'forgectl metrics [--tier S|M|L] [--last <n>]';
const TIERS = ['S', 'M', 'L'];
const LAST = /^[1-9]\d{0,2}$/;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function parse(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const known = flag === '--tier' || flag === '--last';
    if (!known || i + 1 >= argv.length || out[flag.slice(2)] !== undefined) throw refusal(2, 'metrics: usage: ' + USAGE);
    out[flag.slice(2)] = String(argv[i += 1]);
  }
  const opts = {};
  if (out.tier !== undefined) {
    opts.tier = out.tier.toUpperCase();
    if (!TIERS.includes(opts.tier)) throw refusal(2, 'metrics: --tier is S, M or L');
  }
  if (out.last !== undefined) {
    if (!LAST.test(out.last)) throw refusal(2, 'metrics: --last is a number from 1 to 999');
    opts.last = Number(out.last);
  }
  return opts;
}

/** The IDs of the active personal lessons, or undefined when the lessons cannot be read. Reads only. */
function activeIds(ctx) {
  try {
    const all = require('../lib/lessons').readAll(ctx);
    return all.personal.filter((lesson) => !lesson.state).map((lesson) => lesson.id);
  } catch (err) {
    return undefined;
  }
}

module.exports = {
  name: 'metrics',
  summary: 'Show the trend of the finished features from metrics.jsonl (numbers from scripts)',
  usage: USAGE,
  needs: { repo: false, feature: false, alive: 'never' },
  /** Print the metrics view. Writes nothing. */
  run(ctx, argv) {
    const opts = parse(argv || []);
    const data = metrics.read(ctx.personal || ctx.personalDir);
    ctx.out.lines(metrics.view(data, Object.assign({ ids: activeIds(ctx) }, opts)));
    return 0;
  },
};
