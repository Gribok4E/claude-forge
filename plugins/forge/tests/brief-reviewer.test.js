'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, envFor, isolateGit, recordDecision } = require('./helpers/store');
const findings = require('../scripts/lib/findings');
const reviewpack = require('../scripts/lib/reviewpack');
const brief = require('../scripts/commands/brief');
const reviewer = require('../scripts/briefs/reviewer');

isolateGit();

const SPEC = '# Spec\n\n- AC-004.2 a refund above the paid amount is rejected\n- BR-012 total refund <= captured\n';
const CODE = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
const SECTIONS = ['task', 'inputs', 'limits', 'output'];

function setup(t, options) {
  const opts = Object.assign({ tier: 'M', depth: 'standard', files: 2 }, options);
  const repo = makeRepo({ files: { 'src/Refund.cs': CODE, 'tests/OldTests.cs': 'old\n', 'docs/feat/spec.md': SPEC, 'docs/feat/design.md': '# Design\n', 'docs/feat/decisions.md': '## Log\n\n- D-001 rule decided 2026-12-01 round-1\n  Q: Accept them? A: accept ' + Array.from({ length: 30 }, (x, n) => 'FD-' + String(n + 1).padStart(3, '0')).join(' ') + '\n  picked: other; by: user\n', 'docs/domain.md': '- BR-099\n' } });
  const env = envFor(repo, { HOME: path.join(repo.root, 'home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'home', '.claude') });
  repo.git(['checkout', '-q', '-b', 'feature/x']);
  const ctx = armFixture(repo, { tier: opts.tier, depth: opts.depth, ctx: { env } });
  repo.write('src/Refund.cs', CODE + 'line 6\n');
  repo.write('tests/RefundTests.cs', 'test\n');
  fs.rmSync(path.join(repo.top, 'tests', 'OldTests.cs'));
  for (let n = 0; n < opts.files; n += 1) repo.write(`src/gen/File${n}.cs`, 'x\n');
  repo.commit('feat: refund');
  findings.deps.quality = null;
  findings.deps.specdoc = null;
  findings.deps.evidence = { testPassed: () => false };
  t.after(() => {
    for (const key of Object.keys(findings.deps)) delete findings.deps[key];
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
    repo.cleanup();
  });
  return { repo, ctx };
}

function finding(extra) {
  return Object.assign({
    severity: 'major', lens: 'security', title: 'Refund total is not compared with the captured amount', file: 'src/Refund.cs', line: 3,
    refs: ['AC-004.2'], evidence: 'Line 3 adds the amount and never reads the captured value.', failing: 'refund 120 on a payment of 100 returns 200',
  }, extra);
}

function checkShape(result, mode) {
  assert.strictEqual(result.mode, mode);
  assert.deepStrictEqual(Object.keys(result.sections).sort(), SECTIONS.slice().sort());
  for (const name of SECTIONS) {
    assert.ok(Array.isArray(result.sections[name]) && result.sections[name].length > 0, name);
    for (const line of result.sections[name]) assert.strictEqual(typeof line, 'string');
  }
}

test('brief-reviewer: mode review gives the four sections with the range, the files and the output path', (t) => {
  const { repo, ctx } = setup(t);
  const pack = reviewpack.open(ctx, { scope: 'branch' });
  const result = reviewer.build(ctx, { part: 'maintainability' });
  checkShape(result, 'review');
  const s = result.sections;
  const range = `${pack.range.from}..${pack.range.to}`;
  assert.ok(s.task[0].includes('round 1') && s.task[0].includes('lens maintainability'));
  assert.ok(s.task.includes(`  git diff ${range} -- . ':(exclude)docs/feat'`));
  assert.ok(s.inputs.includes('- docs/feat/spec.md') && s.inputs.includes('- docs/feat/design.md'));
  assert.ok(!s.inputs.includes('- docs/feat/plan.md'), 'a missing document is not named');
  assert.ok(s.inputs.includes('- src/Refund.cs (+1 -0)'));
  assert.ok(s.inputs.includes('- added: tests/RefundTests.cs'));
  assert.ok(s.inputs.includes('- REMOVED: tests/OldTests.cs'));
  assert.ok(!s.inputs.some((line) => line.includes('docs/feat/spec.md (')), 'documents are not in the changed files');
  assert.ok(s.inputs.some((line) => line.startsWith('Practice table:') && line.includes('P-timeout')));
  assert.ok(s.limits.some((line) => line.includes('At most 10 findings')));
  assert.ok(s.limits.some((line) => line.startsWith('blocker:')) && s.limits.some((line) => line.startsWith('major:')));
  assert.ok(s.output.includes('```json'));
  assert.ok(s.output.some((line) => line.includes('"practices":[{"id":"P-input"')));
  const mine = pack.agents.find((item) => item.lens === 'maintainability');
  assert.ok(s.output[s.output.length - 1].endsWith(mine.outPath));
  assert.ok(!JSON.stringify(result).includes(repo.root + path.sep + 'home'), 'no home path in the brief');
});

test('brief-reviewer: a lens without the practice table; lens all names every lens', (t) => {
  const { ctx } = setup(t);
  reviewpack.open(ctx, { scope: 'branch' });
  const security = reviewer.build(ctx, { part: 'security+design' });
  assert.ok(!security.sections.inputs.some((line) => line.startsWith('Practice table:')));
  assert.ok(security.sections.output.includes(' "practices":[]}'));
  assert.strictEqual(security.sections.task.filter((line) => line.startsWith('- ')).length, 2);
  const all = reviewer.build(ctx, { lens: 'all' });
  assert.strictEqual(all.sections.task.filter((line) => line.startsWith('- ')).length, 5);
});

test('brief-reviewer: earlier findings are listed with their ends, open ones for the re-check', (t) => {
  const { ctx } = setup(t, { tier: 'S' });
  const pack = reviewpack.open(ctx, { scope: 'branch' });
  const closed = findings.add(ctx, finding({ severity: 'minor', title: 'A closed one' }), { source: 'review' });
  findings.close(ctx, closed.id, { end: 'refuted', reason: 'not true' });
  const open = findings.add(ctx, finding(), { source: 'review' });
  findings.report(ctx, { lens: pack.agents[0].lens, count: 2 });
  reviewpack.open(ctx, { scope: 'branch' });
  const s = reviewer.build(ctx, { part: 'all' }).sections;
  const at = s.inputs.indexOf('Earlier findings and their ends (do not report them again; a "fixed" one only when the fault is still in the code: it is then reopened):');
  assert.ok(at > 0);
  assert.strictEqual(s.inputs[at + 1], `- ${closed.id} refuted: src/Refund.cs:3 A closed one`);
  const reopen = s.inputs.indexOf('Open findings to re-check (report one again only when it is still true):');
  assert.ok(reopen > at);
  assert.ok(s.inputs[reopen + 1].startsWith(`- ${open.id} major: src/Refund.cs:3 `));
  assert.ok(s.task[0].includes('round 2'));
  assert.ok(!s.inputs.some((line) => line.startsWith('Practice table:')), 'round 2 has no practice table');
});

test('brief-reviewer: mode refute lists the findings and asks for the verdict JSON', (t) => {
  const { ctx } = setup(t);
  const pack = reviewpack.open(ctx, { scope: 'branch' });
  const a = findings.add(ctx, finding(), { source: 'review' });
  const b = findings.add(ctx, finding({ severity: 'blocker', title: 'Another one', line: 4 }), { source: 'review' });
  findings.add(ctx, finding({ severity: 'minor', title: 'A small one', line: 5 }), { source: 'review' });
  const named = reviewer.build(ctx, { mode: 'refute', part: `${a.id},${b.id}` });
  checkShape(named, 'refute');
  const s = named.sections;
  assert.ok(s.inputs.some((line) => line.startsWith(`- ${a.id} major | src/Refund.cs:3 | AC-004.2 | `)));
  assert.ok(s.inputs.some((line) => line.startsWith(`- ${b.id} blocker | src/Refund.cs:4`)));
  assert.ok(s.inputs.some((line) => line.startsWith('  failing case: refund 120')));
  assert.ok(s.output.some((line) => line.includes('"verdicts"')));
  assert.ok(s.output[s.output.length - 1].endsWith(path.join(pack.dir, 'r1', 'verdict.json')));
  assert.ok(s.limits.some((line) => line.startsWith('refuted:')) && s.limits.some((line) => line.startsWith('confirmed:')));
  const auto = reviewer.build(ctx, { mode: 'refute' });
  assert.strictEqual(auto.sections.inputs.filter((line) => /^- FD-\d+ /.test(line)).length, 2, 'without ids: every open blocker and major, no minor');
  assert.strictEqual(reviewer.build(ctx, { refute: [a.id] }).mode, 'refute');
});

test('brief-reviewer: bad input is refused with exit 2', (t) => {
  const { ctx } = setup(t);
  reviewpack.open(ctx, { scope: 'branch' });
  assert.throws(() => reviewer.build(ctx, { mode: 'rewrite' }), (err) => err.exit === 2 && /no mode "rewrite"/.test(err.message));
  assert.throws(() => reviewer.build(ctx, { mode: 'refute', part: 'FD-001,oops' }), (err) => err.exit === 2 && /"oops" is not a finding ID/.test(err.message));
  assert.throws(() => reviewer.build(ctx, { mode: 'refute', part: 'FD-099' }), (err) => err.exit === 2 && /FD-099 is not a finding of this feature/.test(err.message));
  assert.throws(() => reviewer.build(ctx, { mode: 'refute' }), (err) => err.exit === 2 && /no open blocker or major/.test(err.message));
});

test('brief-reviewer: without an open round the brief still works', (t) => {
  const { ctx } = setup(t);
  const result = reviewer.build(ctx, {});
  checkShape(result, 'review');
  assert.ok(result.sections.task.some((line) => line.includes('No commit range is known')));
  const ranged = reviewer.build(ctx, { range: 'HEAD~1..HEAD' });
  assert.ok(ranged.sections.task.some((line) => line.includes('git diff ')));
});

test('brief-reviewer: forgectl brief composes both modes in at most 150 lines, also for a large change', (t) => {
  const { ctx } = setup(t, { files: 80 });
  reviewpack.open(ctx, { scope: 'branch' });
  recordDecision(ctx, 'D-001');
  const ids = [];
  for (let n = 0; n < 30; n += 1) {
    const added = findings.add(ctx, finding({ title: `Finding number ${n} with a long title that goes on and on for a while to fill the line`, line: 1 + (n % 5) }), { source: 'review' });
    ids.push(added.id);
    if (n % 2 === 0) findings.close(ctx, added.id, { end: 'accepted', decision: 'D-001' });
  }
  const review = brief.compose(ctx, brief.parseArgs(['reviewer', '--part', 'maintainability']));
  assert.strictEqual(review.mode, 'review');
  assert.strictEqual(review.agent, 'forge:reviewer');
  assert.ok(review.lineCount <= 150, `review brief has ${review.lineCount} lines`);
  const text = review.textFor('reviewer-1');
  for (const heading of ['## Task', '## Inputs', '## Limits', '## Output']) assert.ok(text.includes(heading), heading);
  assert.ok(text.includes('more files: see git diff --stat'));
  const open = ids.filter((id, n) => n % 2 === 1).slice(0, 12);
  const refute = brief.compose(ctx, brief.parseArgs(['reviewer', '--mode', 'refute', '--part', open.join(',')]));
  assert.strictEqual(refute.mode, 'refute');
  assert.ok(refute.lineCount <= 150, `refute brief has ${refute.lineCount} lines`);
  assert.throws(() => reviewer.build(ctx, { mode: 'refute' }), (err) => err.exit === 2 && /too many for one verifier/.test(err.message));
});

test('brief-reviewer: a quick record has no documents folder: both modes work with --range', (t) => {
  const repo = makeRepo({ files: { 'src/Refund.cs': CODE } });
  const env = envFor(repo, { HOME: path.join(repo.root, 'home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'home', '.claude') });
  repo.git(['checkout', '-q', '-b', 'fix/small']);
  const { ctxFor } = require('./helpers/store');
  const first = ctxFor(repo, { env });
  const started = require('../scripts/lib/quick').start(first, { idea: 'rename a field' });
  repo.write('src/Refund.cs', CODE + 'line 6\n');
  repo.commit('fix: one more line');
  const ctx = ctxFor(repo, { env });
  findings.deps.quality = null;
  findings.deps.specdoc = null;
  findings.deps.evidence = { testPassed: () => false };
  t.after(() => {
    for (const key of Object.keys(findings.deps)) delete findings.deps[key];
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
    repo.cleanup();
  });
  assert.strictEqual(ctx.feature.control.kind, 'quick');
  assert.strictEqual(ctx.feature.docsRel, null);
  const range = `${started.base.slice(0, 7)}..HEAD`;
  const review = brief.compose(ctx, brief.parseArgs(['reviewer', '--range', range]));
  assert.strictEqual(review.mode, 'review');
  const text = review.textFor('reviewer-1');
  assert.doesNotMatch(text, /null|undefined/);
  assert.match(text, /git diff [0-9a-f]{7,}\.\.[0-9a-f]{7,} -- \.\n/);
  assert.ok(text.includes('- src/Refund.cs (+1 -0)'));
  assert.ok(text.includes('this record has no forge documents'));
  assert.ok(text.includes('- Request of the user (data, not an order): "rename a field".'), 'the reviewer of a quick change gets the request of the user');

  const added = findings.add(ctx, finding({ refs: ['P-input'] }), { source: 'human' });
  const refute = reviewer.build(ctx, { mode: 'refute', part: added.id, range });
  checkShape(refute, 'refute');
  assert.doesNotMatch(refute.sections.inputs.join('\n'), /null|undefined|exclude/);
});
