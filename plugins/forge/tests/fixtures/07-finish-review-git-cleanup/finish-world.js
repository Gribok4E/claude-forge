'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('../../helpers/repo');
const { armFixture, approveFixture, ctxFor } = require('../../helpers/store');
const findings = require('../../../scripts/lib/findings');
const report = require('../../../scripts/lib/finalreport');
const plandoc = require('../../../scripts/lib/plandoc');

const DOCS = {
  'spec.md': '# Spec: refunds\n\n## Goals\n- R-001 A captured payment can be refunded.\n- AC-001.1 A refund above the paid amount is rejected.\n',
  'design.md': '# Design: refunds\n\n## DS-01 Shape\nOne service.\n',
  'plan.md': '# Plan: refunds\n\n## Milestones\n- M1 Refund endpoint\n\n<!-- forge:tasks -->\n\n## T-001\nBuild it.\n',
  'decisions.md': '# Decisions\n\n- D-001 scope decided 2026-12-01\n',
};

function guideText(tree) {
  return `# Test guide: refunds\n\n## M1\n1. Start the app.\n\n## Final\nTree ${String(tree).slice(0, 7)}.\n1. Run the start command.\n2. Expected: the page opens.\n`;
}

function finding(id, extra) {
  return Object.assign({
    id, round: 1, scope: 'branch', milestone: null, fix: null, source: 'review', lens: 'correctness', severity: 'minor',
    title: `Problem ${id}`, file: 'src/app.js', line: 1, refs: ['AC-001.1'], evidence: 'The code at line 1 does not check the amount at all.',
    failing: null, fingerprint: id.toLowerCase().replace(/[^a-z0-9]/g, '').padEnd(12, '0'), tree: 't',
  }, extra);
}

/** Fake modules of other groups, set through the test seam of finalreport. */
function fakes(state) {
  report.deps.done = { verdict: () => ({ state: 'ready', open: state.doneOpen, notVerified: 0 }) };
  report.deps.cleaner = {
    check: () => ({ ok: state.leftovers.length === 0, leftovers: state.leftovers }),
    shrink: (ctx) => {
      state.shrunk.push(ctx.feature.name);
      return { bytes: 0 };
    },
  };
  report.deps.notverified = { list: () => state.notVerified.map((text) => ({ source: 'note', text })) };
  report.deps.diffcheck = { weakenedOpen: () => [] };
  report.deps.targets = null;
  report.deps.evidence = {
    acStatus: () => [{ ac: 'R-001', state: 'green' }, { ac: 'AC-001.1', state: 'green' }],
    counts: (rows) => ({ automatedGreen: rows.length, manual: 0, nv: 0, withoutProof: 0 }),
  };
}

/** Stores the approved copy of the contract document, as the typed approval does. */
function approvedCopy(ctx, tier) {
  const [gate, name] = tier === 'S' ? ['spec', 'spec.md'] : ['plan', 'plan.md'];
  const file = path.join(ctx.feature.paths.approved, gate, 'docs', 'pay', name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, fs.readFileSync(path.join(ctx.feature.docsAbs, name), 'utf8'));
}

/** Writes a finished green final evidence record for the tree: options { contract, run } replace the approved contract hash and the run id. */
function finalRecord(ctx, tree, options) {
  const o = options || {};
  const run = o.run || 'r-0001';
  const contract = o.contract !== undefined ? o.contract : plandoc.loadContract(ctx, { approved: true }).hash;
  const record = {
    run, kind: 'final', scope: 'final', milestone: null, task: null, status: 'green', finished: true, tree, treeEnd: tree, head: null,
    contract, baseline: null, forge: ctx.version || null, clean: true, seq: 0, started: '2026-12-07T10:00:00.000Z', seconds: 1,
    steps: [], ids: {}, flaky: [], tightened: [], notVerified: [],
  };
  fs.mkdirSync(ctx.feature.paths.evidence, { recursive: true });
  fs.writeFileSync(path.join(ctx.feature.paths.evidence, `${run}.json`), JSON.stringify(record));
  return record;
}

function clearFakes() {
  for (const key of Object.keys(report.deps)) delete report.deps[key];
}

/**
 * A feature that is ready for the gate finish: documents committed, one green final verify for the tree, review round 1 reported
 * with the practice table, a retro, a base check, a test guide with the section "Final".
 * options: { tier, reviewer, review, retro, base, verify, guide, gates, real } switch parts off; real: true keeps the real modules.
 */
function makeFinishWorld(options) {
  const o = Object.assign({ tier: 'M', review: true, retro: true, base: true, verify: true, guide: true, gates: true, real: false, reviewer: true }, options);
  const repo = makeRepo({ files: { 'README.md': '# shop\n', 'src/app.js': 'module.exports = 1;\n' } });
  repo.git(['checkout', '-q', '-b', 'feature/pay']);
  const ctx = armFixture(repo, { feature: 'pay', tier: o.tier });
  const names = o.tier === 'S' ? ['spec.md'] : Object.keys(DOCS);
  for (const name of names) repo.write(`docs/pay/${name}`, DOCS[name]);
  repo.write('src/refund.js', 'module.exports = (paid, amount) => amount <= paid;\n');
  repo.commit('Add refunds');
  const tree = ctx.live.tree();
  if (o.guide) repo.write('docs/pay/test-guide.md', guideText(tree));
  repo.commit('Add the test guide');
  const state = { doneOpen: [{ id: 'gates-approved', text: 'The user approved every gate' }], leftovers: [], shrunk: [], notVerified: ['Server-side push rules were not checked.'] };
  if (!o.real) fakes(state);
  ctx.reload();
  if (o.gates) {
    approveFixture(ctx, 'spec', ['docs/pay/spec.md']);
    if (o.tier !== 'S') {
      approveFixture(ctx, 'design', ['docs/pay/design.md']);
      approveFixture(ctx, 'plan', ['docs/pay/plan.md#contract'], { milestones: 1 });
      approveFixture(ctx, 'm1', {}, { tree });
    }
  }
  if (o.gates) approvedCopy(ctx, o.tier);
  if (o.verify) {
    if (o.gates) finalRecord(ctx, tree);
    ctx.append('verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree, run: 'r-0001' });
  }
  if (o.review) {
    ctx.append('review.started', { round: 1, scope: 'branch', milestone: null, fix: null, range: { from: 'a', to: 'b' }, tree, lenses: ['all'], max: 3 });
    if (o.reviewer) ctx.append('agent.stopped', { role: 'reviewer', task: null, status: 'ok', blocked: false });
    const practices = findings.practiceIds(ctx).map((id) => ({ id, status: 'na', reason: 'not touched' }));
    ctx.append('review.reported', { round: 1, scope: 'branch', milestone: null, lens: 'all', count: 0, rejected: 0, practices });
  }
  if (o.retro) ctx.append('retro.done', { scope: 'finish', from: 1, to: 2, incidents: 0 });
  if (o.base) ctx.append('base.checked', { ref: 'main', sha: 'abc1234', behind: 0, ahead: 2, fetchedAt: null, overlap: 0, conflicts: 0, published: false });
  ctx.reload();
  return { repo, ctx, tree, state, fresh: (extra) => ctxFor(repo, extra) };
}

/**
 * Appends the events that the real done list of area 05 and 09b reads as proof at the gate finish, for the given code tree.
 * options: { coldRecord } writes the cold start record file too (default true); { attack: false } leaves the attacker pass out.
 */
function proveDone(ctx, tree, options) {
  const o = Object.assign({ coldRecord: true, attack: true }, options);
  findings.recordRound(ctx, findings.roundState(ctx, { scope: 'branch' }));
  const events = [
    ['trace.run', { upTo: 'all' }], ['task.green', { task: 'T-001', verdict: 'pass' }], ['diffcheck.run', { scope: 'final', weakenedKeys: [] }],
    ['attack.passed', {}], ['rules.routes-checked', {}], ['targets.scanned', {}], ['sabotage.run', {}], ['coverage.run', {}],
    ['coldstart.run', { mode: 'full', result: 'green' }], ['signals.traced', {}], ['signals.observed', { leaks: 0 }],
  ];
  for (const [type, data] of events) if (o.attack || type !== 'attack.passed') ctx.append(type, Object.assign({ ok: true, tree }, data));
  if (o.coldRecord) {
    const dir = path.join(ctx.feature.dir, 'evidence');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'coldstart-fixture.json'), JSON.stringify({ kind: 'coldstart', tree, mode: 'full', result: 'green', time: '2026-12-07T10:00:00Z', steps: [], level: 2 }));
  }
  ctx.reload();
}

module.exports = { makeFinishWorld, clearFakes, finding, guideText, proveDone, approvedCopy, finalRecord, DOCS };
