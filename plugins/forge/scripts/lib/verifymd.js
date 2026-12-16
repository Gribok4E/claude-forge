'use strict';
const fs = require('node:fs');
const path = require('node:path');
const evidence = require('./evidence');
const notverified = require('./notverified');
const store = require('./store');
const taskloop = require('./taskloop');

const NOT_RUN = 'not run';
const MAX_ROWS = 400;
const TEXT_CHARS = 200;
const HASH = /^sha256:[0-9a-f]{64}$/;

function guarded(name) {
  try {
    return require(name);
  } catch (err) {
    if (err.code === 'MODULE_NOT_FOUND') return null;
    throw err;
  }
}

function safe(fn, fallback) {
  try {
    const value = fn();
    return value === undefined || value === null ? fallback : value;
  } catch (err) {
    return fallback;
  }
}

function cell(text) {
  return String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').replace(/\|/g, '/').trim().slice(0, TEXT_CHARS);
}

function label(record) {
  return record.scope === 'final' ? 'final' : `M${record.milestone}`;
}

/** The newest finished record of each milestone and of the final scope, milestones first. */
function latest(ctx) {
  const seen = new Map();
  for (const record of safe(() => evidence.list(ctx, { finished: true }), [])) {
    if (record.scope !== 'milestone' && record.scope !== 'final') continue;
    if (!seen.has(label(record))) seen.set(label(record), record);
  }
  const order = (record) => (record.scope === 'final' ? 1000 : Number(record.milestone) || 0);
  return [...seen.values()].sort((a, b) => order(a) - order(b));
}

// #region Sections

/** The facts that `forgectl propose adopt` reads back in another clone: one line "- <key>: <value>" each. */
function runFacts(ctx) {
  const control = ctx.feature.control;
  const base = control.base || {};
  const lines = [`- tier: ${control.tier || 'unknown'}`, `- depth: ${control.depth || 'unknown'}`];
  const ref = base.branch || base.ref || base.sha || null;
  if (ref) lines.push(`- base: ${cell(ref)}`);
  if (base.sha && base.sha !== ref) lines.push(`- base commit: ${cell(base.sha)}`);
  lines.push(`- forge: ${cell(ctx.version || 'unknown')}`);
  lines.push(`- ui: ${control.ui === true ? 'yes' : 'no'}`);
  if (control.tier !== 'S' && Number(control.milestones) > 0) lines.push(`- milestones: ${Number(control.milestones)}`);
  return lines;
}

function hashPairs(hashes) {
  return Object.keys(hashes || {}).sort().filter((key) => HASH.test(String(hashes[key])) && !/[;=|]/.test(key)).map((key) => `; ${key}=${hashes[key]}`).join('');
}

/** One line per gate. An approved gate carries its full hashes: a short hash can never be compared. */
function approvals(ctx) {
  const rows = safe(() => ctx.state().gates, []);
  if (rows.length === 0) return ['No gate yet.'];
  const gates = ctx.feature.control.gates || {};
  return rows.map((row) => {
    const event = row.own === 'approved' ? safe(() => store.lastEvent(ctx, 'gate.approved', (item) => item.data.gate === row.gate), null) : null;
    const when = event ? ` (ledger ${event.seq}, ${String(event.t || '').slice(0, 16).replace('T', ' ')} UTC)` : '';
    const approved = row.own === 'approved' && gates[row.gate] ? gates[row.gate].approved : null;
    return `- ${row.gate}: ${row.own === 'approved' ? 'approved by the user' : row.own === 'none' ? 'not approved' : row.own}${when}${approved ? hashPairs(approved.hashes) : ''}`;
  });
}

function stepText(step) {
  const counts = step.counts ? ` ${step.counts.total} tests, ${step.counts.failed} failed, ${step.counts.skipped} skipped` : '';
  const why = step.status === 'green' || step.status === 'not-run' || !step.reasons || step.reasons.length === 0 ? '' : ` (${cell(step.reasons[0])})`;
  return `  - ${step.id}: ${step.status}${counts}${why}`;
}

function evidenceLines(ctx, records) {
  if (records.length === 0) return [NOT_RUN];
  const tree = safe(() => ctx.live.tree(), null);
  const out = [];
  for (const record of records) {
    const state = record.tree !== tree ? 'for other code' : safe(() => evidence.isStale(ctx, record), false) ? 'stale' : 'for the current code';
    out.push(`- ${label(record)}: ${record.status}, run ${record.run}, tree ${record.tree}, ${state}`);
    for (const step of record.steps || []) out.push(stepText(step));
  }
  return out;
}

function coverage(ctx) {
  const rows = safe(() => evidence.acStatus(ctx, { upTo: 'all' }), null);
  if (!rows || rows.length === 0) return [NOT_RUN];
  const out = ['| ID | Milestone | Level | State | Test |', '|---|---|---|---|---|'];
  for (const row of rows.slice(0, MAX_ROWS)) {
    const test = row.tests[0] ? `${cell(row.tests[0].test)} (${row.tests[0].run})${row.tests.length > 1 ? ` +${row.tests.length - 1}` : ''}` : '';
    out.push(`| ${row.ac} | ${row.milestone || '-'} | ${row.level || ''} | ${row.state} | ${test} |`);
  }
  if (rows.length > MAX_ROWS) out.push(`${rows.length - MAX_ROWS} more rows are not shown.`);
  out.push('', evidence.formatTrace(rows).pop());
  return out;
}

function stepSection(records, ids) {
  const out = [];
  for (const record of records) {
    for (const step of record.steps || []) {
      if (ids.includes(step.id) && step.status !== 'not-run') out.push(`- ${label(record)} ${step.id}: ${step.status}${step.reasons && step.reasons[0] ? ` (${cell(step.reasons[0])})` : ''} (${record.run})`);
    }
  }
  return out.length > 0 ? out : [NOT_RUN];
}

function provider(ctx, lib, fallback) {
  const mod = guarded('./' + lib);
  if (!mod || typeof mod.mdSection !== 'function') return fallback;
  const lines = safe(() => mod.mdSection(ctx), null);
  return Array.isArray(lines) && lines.length > 0 ? lines.map(String) : fallback;
}

function weakened(ctx, records) {
  const checks = provider(ctx, 'diffcheck', []);
  const none = checks.length === 1 && /^Weakened checks: none\.$/.test(checks[0]);
  const out = none ? [] : checks.slice();
  const st = safe(() => taskloop.state(ctx), { reopened: [], reworks: {}, tasks: {} });
  for (const item of st.reopened) out.push(`- reopened test ${item.file} (${item.task || '-'}): ${cell(item.reason)}${item.decision ? ` [${item.decision}]` : ''}`);
  for (const name of [...new Set(records.flatMap((record) => record.flaky || []))].sort()) out.push(`- flaky test: ${cell(name)}`);
  for (const key of Object.keys(st.reworks).sort()) out.push(`- rework of ${key === 'finish' ? 'finish' : 'M' + key}: ${st.reworks[key]}`);
  const noRed = Object.keys(st.tasks).filter((id) => st.tasks[id].enabling && ['green', 'done'].includes(st.tasks[id].state)).sort();
  if (noRed.length > 0) out.push(`- tasks without a red proof: ${noRed.join(', ')}`);
  return out.length > 0 ? out : none ? checks : ['Nothing.'];
}

function findings(ctx) {
  const lib = guarded('./findings');
  if (!lib || typeof lib.list !== 'function') return [NOT_RUN];
  const all = safe(() => lib.list(ctx, {}), null);
  if (!Array.isArray(all)) return [NOT_RUN];
  if (all.length === 0) return ['No finding is recorded.'];
  return all.slice(0, MAX_ROWS).map((item) => `- ${item.id} ${item.severity || ''} ${(item.end === 'refuted' ? (item.verdict === 'refuted' ? 'rejected by a verifier' : 'rejected by Claude') : item.end) || item.state || (item.open === false ? 'closed' : 'open')}: ${cell(item.title)}`);
}

function notVerified(ctx) {
  const list = safe(() => notverified.list(ctx), []);
  return list.length > 0 ? list.map((item) => `- ${cell(item.text)}${item.ids.length > 0 ? ` [${item.ids.join(', ')}]` : ''}`) : ['Nothing.'];
}

function finalReport(ctx, records) {
  const final = records.find((record) => record.scope === 'final');
  const lines = [];
  lines.push(final ? `- final verify: ${final.status}, run ${final.run}, tree ${final.tree}, clean checkout: ${final.clean ? 'yes' : 'no'}` : `- final verify: ${NOT_RUN}`);
  const done = guarded('./done');
  const result = done ? safe(() => done.verdict(ctx), null) : null;
  if (result) lines.push(`- verdict: ${done.headLine(result)}`);
  return lines;
}

// #endregion

/** The sections "Findings" and "Final report" of area 07, or the own short form when the report module is not installed or fails. */
function reportSections(ctx, records) {
  const report = guarded('./finalreport');
  const found = report && typeof report.sections === 'function' ? safe(() => report.sections(ctx), null) : null;
  const of = (heading) => (Array.isArray(found) ? found.find((section) => section && section.heading === heading && Array.isArray(section.lines) && section.lines.length > 0) : null);
  const list = of('Findings');
  const final = of('Final report');
  return { findings: list ? list.lines.map(String) : findings(ctx), final: final ? final.lines.map(String) : finalReport(ctx, records) };
}

/**
 * The text of verify.md: render(ctx) -> string. Every line comes from the ledger, the evidence records and the documents.
 * @remarks It holds no clock time but the times stored in the ledger, so two calls give the same bytes.
 */
function render(ctx) {
  if (!ctx || !ctx.feature) throw Object.assign(new Error('no forge feature on this branch'), { code: 'ENOFEATURE' });
  const records = latest(ctx);
  const report = reportSections(ctx, records);
  const body = [
    `# Verification: ${ctx.feature.name}`,
    '',
    'Generated by forge from the ledger and the evidence records. Do not edit: the next run writes it again.',
    '',
    '## Run facts', '', ...runFacts(ctx), '',
    '## Approvals', '', ...approvals(ctx), '',
    '## Evidence', '', ...evidenceLines(ctx, records), '',
    '## Coverage', '', ...coverage(ctx), '',
    '## Signals', '', ...stepSection(records, ['observe', 'drill']), '',
    '## Cold start', '', ...stepSection(records, ['coldstart']), '',
    '## Planted faults', '', ...provider(ctx, 'sabotage', [NOT_RUN]), '',
    '## Weakened', '', ...weakened(ctx, records), '',
    '## Findings', '', ...report.findings, '',
    '## Not verified', '', ...notVerified(ctx), '',
    '## Final report', '', ...report.final, '',
  ];
  return body.join('\n');
}

/** Write verify.md into the docs folder of the feature: write(ctx) -> { path, changed }. The file is written only when its text differs. */
function write(ctx) {
  const text = render(ctx);
  const file = path.join(ctx.feature.docsAbs, 'verify.md');
  let before = null;
  try {
    before = fs.readFileSync(file, 'utf8');
  } catch (err) {
    before = null;
  }
  if (before === text) return { path: file, changed: false };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text);
  fs.renameSync(temp, file);
  return { path: file, changed: true };
}

module.exports = { render, write };
