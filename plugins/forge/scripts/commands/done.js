'use strict';
const done = require('../lib/done');
const store = require('../lib/store');

const USAGE = 'forgectl done [--quiet]';
const MAX_OPEN_SHOWN = 30;
const MAX_REPORTS_SHOWN = 4;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function sameAsLast(ctx, data) {
  const last = store.lastEvent(ctx, 'done.checked');
  if (!last || !last.data) return false;
  return last.data.state === data.state && last.data.notVerified === data.notVerified && JSON.stringify(last.data.open || []) === JSON.stringify(data.open);
}

/** The output lines of a verdict. */
function linesOf(result, quiet) {
  const lines = [done.headLine(result)];
  if (quiet) return lines;
  if (result.open.length > 0) {
    lines.push('open:');
    const width = Math.max(...result.open.map((item) => item.key.length));
    for (const item of result.open.slice(0, MAX_OPEN_SHOWN)) lines.push(`  ${String(item.id).padStart(2)} ${item.key.padEnd(width)}  ${item.text}`);
  }
  if (result.reports.length > 0) {
    lines.push('report only (never open):');
    for (const item of result.reports.slice(0, MAX_REPORTS_SHOWN)) lines.push(`  ${String(item.id).padStart(2)} ${item.key}  ${item.text}`);
  }
  lines.push(`not verified: ${result.notVerified} (forgectl verify --status)`);
  return lines;
}

/** forgectl done: the verdict. Exit 1 while an item is open. deps: { stage, modules } (tests). */
function runWith(ctx, argv, deps) {
  const list = Array.isArray(argv) ? argv.map(String) : [];
  const unknown = list.find((word) => word !== '--quiet');
  if (unknown !== undefined) throw refusal(2, `forgectl done: unknown argument "${unknown.slice(0, 40)}". usage: ${USAGE}`);
  let result;
  try {
    result = done.verdict(ctx, deps);
  } catch (err) {
    if (err && err.code === 'EDONELIST') throw refusal(1, err.message);
    throw err;
  }
  const data = { state: result.state, open: result.open.map((item) => item.key), notVerified: result.notVerified };
  if (!sameAsLast(ctx, data)) ctx.append('done.checked', data);
  ctx.out.lines(linesOf(result, list.includes('--quiet')));
  return result.state === 'not-done' ? 1 : 0;
}

module.exports = {
  name: 'done',
  summary: 'Print the verdict: NOT DONE, READY or DONE, from the done list, the ledger and the code tree id',
  usage: USAGE,
  run: (ctx, argv) => runWith(ctx, argv),
  runWith,
  linesOf,
  verdict: done.verdict,
  stopLine: done.stopLine,
};
