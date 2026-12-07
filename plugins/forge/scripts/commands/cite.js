'use strict';
const cites = require('../lib/cites');
const specdoc = require('../lib/specdoc');

const USAGE = 'forgectl cite [--renew <D-id>]... | forgectl cite show <D-id> | forgectl cite show --all';
const D_ID = /^D-\d{3}$/;
const QUOTE_CHARS = 120;

function refusal(exit, text) {
  return Object.assign(new Error(text), { exit });
}

function usage() {
  return refusal(2, 'forgectl cite: usage: ' + USAGE);
}

function loadDocs(ctx) {
  const docs = specdoc.loadDocs(ctx);
  if (docs.missing.includes('decisions')) {
    const tierS = ctx.feature.control.tier === 'S';
    throw refusal(1, tierS
      ? `${docs.rel.spec} has no "## Decisions" part. Create it from templates/spec-s.md (forgectl guide discover).`
      : `${docs.rel.decisions} does not exist. Create it from templates/decisions.md (forgectl guide discover).`);
  }
  return docs;
}

function renewIds(argv) {
  const ids = [];
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] !== '--renew' || !D_ID.test(argv[i + 1] || '')) throw usage();
    ids.push(argv[i + 1]);
  }
  return ids;
}

function stateLine(id, state, reason) {
  if (state === 'conflict') return `${id} conflict    ${reason}. Ask the user; then add "resolved:" to ${id}.`;
  return `${id} ${state.padEnd(11)} ${reason}`;
}

function check(ctx, argv) {
  const renew = renewIds(argv);
  const result = cites.syncCites(ctx, loadDocs(ctx), { renew });
  const c = result.counts;
  const red = result.problems.length > 0 || c.conflict > 0;
  ctx.out.line(`cite: ${red ? 'FAIL' : 'OK'}  ${c.rules} rules: ${c.verified} verified, ${c.unverified} unverified, ${c.conflict} conflict`);
  for (const id of Object.keys(result.computed)) {
    if (result.computed[id] !== 'verified') ctx.out.line(stateLine(id, result.computed[id], result.reasons[id]));
  }
  for (const item of result.problems) ctx.out.line(`${item.code} ${item.msg}`);
  for (const note of result.notes) ctx.out.line(note);
  if (result.notChecked.length > 0) {
    ctx.out.line('Sources not checked: ' + result.notChecked.map((item) => `${item.source} (${item.count} ${item.count === 1 ? 'rule' : 'rules'})`).join(', '));
  }
  if (result.modelRead.length > 0) ctx.out.line('Read by Claude, not checked by a script: ' + result.modelRead.join('; '));
  ctx.append('cites.checked', {
    rules: c.rules, verified: c.verified, unverified: c.unverified, conflict: c.conflict, stale: c.stale,
    notChecked: result.notChecked.map((item) => item.source),
  });
  return red ? 1 : 0;
}

function cut(text) {
  return text.length > QUOTE_CHARS ? text.slice(0, QUOTE_CHARS - 3) + '...' : text;
}

function citedNow(ctx) {
  const docs = specdoc.loadDocs(ctx);
  if (docs.missing.includes('decisions')) return null;
  const out = new Set();
  for (const item of docs.decisions.items) {
    if (!item.id) continue;
    for (const entry of cites.parseChecked(item.checked || '').entries) out.add(`${item.id}|${entry.source}|${entry.ref}`);
  }
  return out;
}

function show(ctx, argv) {
  if (argv.length !== 1 || (argv[0] !== '--all' && !D_ID.test(argv[0]))) throw usage();
  const cited = citedNow(ctx);
  const snaps = cites.readSnapshots(ctx).filter((snap) => argv[0] === '--all' || snap.d === argv[0])
    .filter((snap) => cited === null || cited.has(`${snap.d}|${snap.source}|${snap.ref}`))
    .sort((a, b) => (a.d === b.d ? String(a.ref).localeCompare(String(b.ref)) : a.d.localeCompare(b.d)));
  if (snaps.length === 0) {
    ctx.out.line(argv[0] === '--all' ? 'cite show: no stored quote. Run forgectl cite first.' : `cite show: no stored quote for ${argv[0]}. Run forgectl cite first.`);
    return 1;
  }
  ctx.out.line(`cite show: ${snaps.length} ${snaps.length === 1 ? 'quote' : 'quotes'}`);
  for (const snap of snaps) {
    const where = snap.state === 'moved' ? ` (moved to line ${snap.newLine})` : snap.state === 'stale' ? ' (stale)' : '';
    const text = typeof snap.text === 'string' ? cut(snap.text) : '(read by Claude, not checked by a script)';
    ctx.out.line(`${snap.d} ${snap.source} ${snap.ref} ${snap.says}${where}: ${text}`);
  }
  return 0;
}

module.exports = {
  name: 'cite',
  summary: 'Verify the "checked:" lines of the decisions, store the quotes and compute the check states',
  usage: USAGE,
  run(ctx, argv) {
    return argv[0] === 'show' ? show(ctx, argv.slice(1)) : check(ctx, argv);
  },
};
