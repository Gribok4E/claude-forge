'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const report = require('../scripts/lib/finalreport');
const propose = require('../scripts/commands/propose');
const approve = require('../scripts/typed/approve');
const gate = require('../scripts/gates/finish');
const { makeFinishWorld, clearFakes, finding, guideText, proveDone, finalRecord } = require('./fixtures/07-finish-review-git-cleanup/finish-world');

isolateGit();

const worlds = [];
test.after(() => {
  clearFakes();
  worlds.forEach((w) => w.repo.cleanup());
});

function world(options) {
  const w = makeFinishWorld(options);
  worlds.push(w);
  return w;
}

async function runLints(ctx) {
  const out = {};
  for (const lint of gate.lints(ctx)) out[lint.name] = await lint.run();
  return out;
}

const OK = { ok: true, lines: [] };

test('gate finish: the module has the gate shape and names the documents', () => {
  const w = world();
  for (const key of ['documents', 'lints', 'summary', 'canApprove', 'onApproved']) assert.strictEqual(typeof gate[key], 'function', key);
  assert.deepStrictEqual(gate.documents(w.ctx), [
    { path: 'docs/pay/spec.md' }, { path: 'docs/pay/design.md' }, { path: 'docs/pay/plan.md', part: 'contract' },
    { path: 'docs/pay/test-guide.md' }, { path: 'docs/pay/decisions.md' },
  ]);
  assert.deepStrictEqual(gate.lints(w.ctx).map((lint) => lint.name),
    ['change', 'rework', 'done', 'evidence', 'review', 'reviewer', 'findings', 'fix', 'clean', 'committed', 'subjects', 'test-guide', 'readme', 'retro', 'base']);
});

test('gate finish: tier S has two documents and no readme or retro lint', () => {
  const w = world({ tier: 'S' });
  assert.deepStrictEqual(gate.documents(w.ctx), [{ path: 'docs/pay/spec.md' }, { path: 'docs/pay/test-guide.md' }]);
  assert.deepStrictEqual(gate.lints(w.ctx).map((lint) => lint.name), ['change', 'rework', 'done', 'evidence', 'review', 'reviewer', 'findings', 'fix', 'clean', 'committed', 'subjects', 'test-guide', 'base']);
});

test('gate finish: the full fixture is green in every lint and can be approved', async () => {
  const w = world();
  const result = await runLints(w.ctx);
  for (const name of Object.keys(result)) assert.deepStrictEqual(result[name], OK, name);
  assert.deepStrictEqual(gate.canApprove(w.ctx), { ok: true, reason: '' });
});

test('gate finish: lint done is red for an open item other than the approval of finish', async () => {
  const w = world();
  w.state.doneOpen.push({ id: 'ac-tests', text: 'Every requirement has a passed test' });
  const result = (await runLints(w.ctx)).done;
  assert.strictEqual(result.ok, false);
  assert.deepStrictEqual(result.lines, ['done: open: ac-tests Every requirement has a passed test', 'Run forgectl done for the list.']);
});

test('gate finish: the approval of finish stays an open item while another gate is not approved', async () => {
  const w = world({ gates: false });
  const result = (await runLints(w.ctx)).done;
  assert.deepStrictEqual(result.lines, ['done: open: gates-approved The user approved every gate', 'Run forgectl done for the list.']);
});

test('gate finish: lint done warns when the done module is not installed', async () => {
  const w = world();
  report.deps.done = null;
  const result = (await runLints(w.ctx)).done;
  assert.deepStrictEqual([result.ok, result.warn], [false, true]);
});

test('gate finish: lint review is red without a round, and red while the loop is not READY', async () => {
  const none = world({ review: false });
  const first = (await runLints(none.ctx)).review;
  assert.deepStrictEqual(first, { ok: false, lines: ['review: no review round for scope branch. Run forgectl review-check pack --scope branch'] });
  assert.strictEqual(gate.canApprove(none.ctx).ok, false);

  const open = world();
  open.ctx.append('finding.added', finding('FD-001', { severity: 'major' }));
  const second = (await runLints(open.ctx)).review;
  assert.strictEqual(second.ok, false);
  assert.match(second.lines[0], /^review: round 1 of 3 says CONTINUE \(open 0 blocker, 1 major; final verify: fresh\)/);
  assert.match(gate.canApprove(open.ctx).reason, /the review loop is not READY \(CONTINUE\)/);
});

test('gate finish: an open rework of finish with no new commit is red and blocks the approval', async () => {
  const w = world();
  w.ctx.append('rework.started', { milestone: 'finish', reason: 'the refund button   does nothing', count: 1 });
  const line = 'rework 1 of finish: no commit since the feedback of the user ("the refund button does nothing"). Fix it first. Run: forgectl next';
  assert.deepStrictEqual((await runLints(w.ctx)).rework, { ok: false, lines: [line] });
  const can = gate.canApprove(w.ctx);
  assert.strictEqual(can.ok, false);
  assert.ok(can.reason.startsWith(line), can.reason);
  w.repo.write('src/fix.js', 'module.exports = 2;\n');
  w.repo.commit('fix: refund button');
  assert.deepStrictEqual((await runLints(w.ctx)).rework, OK);
});

test('gate finish: a rework of a milestone does not block finish', async () => {
  const w = world();
  w.ctx.append('rework.started', { milestone: 1, reason: 'wrong total', count: 1 });
  assert.deepStrictEqual((await runLints(w.ctx)).rework, OK);
});

test('guide finish: tiers M and L run the sabotage plan after the last commit', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'guides', 'finish.md'), 'utf8');
  const full = text.split('<!-- forge:if tier=M,L -->').slice(1).map((part) => part.split('<!-- forge:end -->')[0]).join('\n');
  assert.match(full, /forgectl sabotage plan`\. `Start no saboteur`: run `forgectl sabotage run`\. Faults due: follow `forgectl guide sabotage`\./);
});

test('gate finish: lint findings is red for a finding without an end and for a missing practice row', async () => {
  const w = world();
  w.ctx.append('finding.added', finding('FD-001'));
  const open = (await runLints(w.ctx)).findings;
  assert.deepStrictEqual(open, { ok: false, lines: ['FD-001 (minor) has no end. Close it: forgectl review-check close FD-001 ...'] });
  w.ctx.append('finding.closed', { id: 'FD-001', end: 'refuted', reason: 'not a problem' });
  assert.deepStrictEqual((await runLints(w.ctx)).findings, OK);

  const bare = world({ review: false });
  const missing = (await runLints(bare.ctx)).findings;
  assert.strictEqual(missing.ok, false);
  assert.match(missing.lines[0], /^practice P-[a-z-]+ is missing\.$/);
  assert.strictEqual(missing.lines.length, 9, 'the real quality module: the diff holds code, so every practice needs a row');

  report.deps.quality = { touchedPractices: (ctx, options) => (options.scope === 'final' ? ['P-input'] : null) };
  assert.deepStrictEqual((await runLints(bare.ctx)).findings, { ok: false, lines: ['practice P-input is missing.'] });
  report.deps.quality = { touchedPractices: () => [] };
  assert.deepStrictEqual((await runLints(bare.ctx)).findings, OK);
  report.deps.quality = { touchedPractices: () => { throw new Error('no range'); } };
  assert.strictEqual((await runLints(bare.ctx)).findings.ok, false);
  delete report.deps.quality;
});

test('gate finish: lint fix is red when a fixed finding of the open fix names no missed check', async () => {
  const w = world();
  w.ctx.append('fix.opened', { n: 1, kind: 'comments', ref: 'PR 1', tree: w.tree });
  w.ctx.append('finding.added', finding('FD-001', { fix: 1, scope: 'fix', source: 'human' }));
  w.ctx.append('finding.closed', { id: 'FD-001', end: 'fixed', commit: 'abc1234' });
  const result = (await runLints(w.ctx)).fix;
  assert.deepStrictEqual(result, { ok: false, lines: ['FD-001: name the check that missed it: --missed-by <check> --cause <code>.'] });
  w.ctx.append('finding.closed', { id: 'FD-001', end: 'fixed', commit: 'abc1234', missedBy: 'review', cause: 'human-review' });
  assert.deepStrictEqual((await runLints(w.ctx)).fix, OK);
});

test('gate finish: lint clean is red with a leftover, and the approval is blocked', async () => {
  const w = world();
  w.state.leftovers.push({ id: 'c-1', kind: 'dir', ref: '/tmp/x', reason: 'can be removed: run forgectl clean' });
  const result = (await runLints(w.ctx)).clean;
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.lines[0], 'clean: c-1 dir /tmp/x: can be removed: run forgectl clean');
  assert.match(gate.canApprove(w.ctx).reason, /1 leftover\(s\) of forge/);
});

test('gate finish: lint committed is red for a change that was not dirty at intake', async () => {
  const w = world();
  w.repo.write('docs/pay/notes.md', 'not committed\n');
  const result = (await runLints(w.ctx)).committed;
  assert.strictEqual(result.ok, false);
  assert.match(result.lines[0], /^committed: 1 file is not committed \(first: docs\/pay\/notes\.md\)/);
  assert.match(result.lines[0], /then run forgectl propose finish again\. Do not run verify again/, 'a dirty docs file asks for no verify run: verify writes verify.md again');
  assert.doesNotMatch(result.lines[0], /verify --final/);
  w.repo.write('src/extra.js', 'x\n');
  const code = (await runLints(w.ctx)).committed;
  assert.match(code.lines[0], /^committed: 2 files are not committed .*Commit with explicit paths, then run forgectl verify --final again\.$/);
});

test('gate finish: lint subjects is red for a wip commit', async () => {
  const w = world();
  w.repo.write('docs/pay/decisions.md', '# Decisions\n\n- D-002\n');
  w.repo.commit('wip more');
  const result = (await runLints(w.ctx)).subjects;
  assert.strictEqual(result.ok, false);
  assert.match(result.lines[0], /^subjects: [0-9a-f]{7} "wip more": fixup or wip$/);
});

test('gate finish: lint test-guide is red without the section "Final" and for another tree id', async () => {
  const w = world();
  w.repo.write('docs/pay/test-guide.md', '# Test guide\n\n## M1\n1. Start.\n');
  w.repo.commit('Change the guide');
  assert.deepStrictEqual((await runLints(w.ctx))['test-guide'], { ok: false, lines: ['test-guide: docs/pay/test-guide.md has no section "Final".'] });
  w.repo.write('docs/pay/test-guide.md', guideText('0000000aaaa') + '\n## After\nTree ' + w.tree.slice(0, 7) + '\n');
  w.repo.commit('Change the guide again');
  const other = (await runLints(w.ctx))['test-guide'];
  assert.strictEqual(other.ok, false);
  assert.match(other.lines[0], /does not name the current tree id [0-9a-f]{7}\.$/);

  const gone = world({ guide: false });
  assert.deepStrictEqual((await runLints(gone.ctx))['test-guide'], { ok: false, lines: ['test-guide: docs/pay/test-guide.md is missing.'] });
});

test('gate finish: lint readme is red in a new product and a warning in an existing repo', async () => {
  const w = world();
  w.repo.write('dev', '#!/bin/sh\n');
  w.repo.write('dev.cmd', '@echo off\r\n');
  const warned = (await runLints(w.ctx)).readme;
  assert.deepStrictEqual([warned.ok, warned.warn], [false, true]);
  w.ctx.feature.control.repoType = 'new';
  const red = (await runLints(w.ctx)).readme;
  assert.deepStrictEqual([red.ok, red.warn], [false, undefined]);
  w.repo.write('README.md', '# shop\n\n## Run locally\n\n    ./dev verify\n');
  assert.deepStrictEqual((await runLints(w.ctx)).readme, OK);
});

test('gate finish: lint retro is red without a retro of scope finish', async () => {
  const w = world({ retro: false });
  assert.deepStrictEqual((await runLints(w.ctx)).retro, { ok: false, lines: ['retro: no retrospective with scope finish. Run forgectl retro --scope finish'] });
});

test('gate finish: lint base is never red: no check and "behind" are warnings', async () => {
  const none = world({ base: false });
  const first = (await runLints(none.ctx)).base;
  assert.deepStrictEqual([first.ok, first.warn], [false, true]);
  const behind = world({ base: false });
  behind.ctx.append('base.checked', { ref: 'origin/develop', sha: 'abc1234', behind: 2, ahead: 3, fetchedAt: null, overlap: 0, conflicts: 0, published: false });
  const second = (await runLints(behind.ctx)).base;
  assert.deepStrictEqual(second, { ok: false, warn: true, lines: ['base: the branch is behind origin/develop by 2'] });

  const old = world({ base: false });
  old.ctx.append('base.checked', { ref: 'main', sha: 'abc1234', behind: 0, ahead: 2, fetchedAt: null, overlap: 0, conflicts: 0, published: false, tree: 'another-tree' });
  assert.deepStrictEqual((await runLints(old.ctx)).base, { ok: false, warn: true, lines: ['base: the base was not checked for this code (forgectl base)'] });
  assert.ok(report.summary(old.ctx).extra.includes('Base: main, behind 0 (checked for an older tree)'));
  old.ctx.append('base.checked', { ref: 'main', sha: 'abc1234', behind: 0, ahead: 2, fetchedAt: null, overlap: 0, conflicts: 0, published: false, tree: old.tree });
  assert.deepStrictEqual((await runLints(old.ctx)).base, OK);
});

test('gate finish: canApprove is false without a green final verify and after a code change', () => {
  const none = world({ verify: false });
  assert.match(gate.canApprove(none.ctx).reason, /^no green final verify for the current code\. Claude runs: forgectl verify --final/);

  const w = world();
  assert.strictEqual(gate.canApprove(w.ctx).ok, true);
  w.repo.write('src/refund.js', 'module.exports = () => true;\n');
  w.repo.commit('Change the code');
  const after = gate.canApprove(w.fresh());
  assert.strictEqual(after.ok, false);
  assert.match(after.reason, /^no green final verify for the current code/);
});

test('gate finish: a green final verify of another contract hash is no proof', async () => {
  const w = world();
  assert.strictEqual(report.finalEvidence(w.ctx), 'fresh');
  finalRecord(w.ctx, w.tree, { contract: 'sha256:' + 'a'.repeat(64) });
  assert.strictEqual(store.evidenceState(w.ctx, { final: true }), 'fresh');
  assert.strictEqual(report.finalEvidence(w.ctx), 'other-contract');
  const can = gate.canApprove(w.ctx);
  assert.strictEqual(can.ok, false);
  assert.strictEqual(can.reason, report.OTHER_CONTRACT);
  assert.deepStrictEqual((await runLints(w.ctx)).evidence, { ok: false, lines: ['evidence: the green final verify is for another approved plan or baseline. Run forgectl verify --final'] });
  const summary = report.summary(w.ctx);
  assert.strictEqual(summary.what[0], 'Ready for a pull request: no');
  assert.ok(summary.extra.includes('Final verify: stale: the approved plan or the baseline changed after the last green run'));

  finalRecord(w.ctx, w.tree);
  assert.strictEqual(report.finalEvidence(w.ctx), 'fresh');
  require('../scripts/lib/baseline').write(w.ctx, { tests: [] });
  assert.strictEqual(report.finalEvidence(w.ctx), 'other-contract', 'a baseline that is newer than the run');
});

test('gate finish: a feature with UI needs a parity record of all cells', async () => {
  const plain = world();
  assert.ok(!gate.lints(plain.ctx).some((lint) => lint.name === 'ui-compare'));
  const w = world();
  w.ctx.feature.control.ui = true;
  assert.ok(gate.lints(w.ctx).some((lint) => lint.name === 'ui-compare'));
  const none = (await runLints(w.ctx))['ui-compare'];
  assert.strictEqual(none.ok, false);
  assert.match(none.lines[0], /^UI compare: no record for this feature\. Run: .*--built --all --sabotage/);
  const file = path.join(w.ctx.feature.paths.evidence, 'parity-0001.json');
  const record = { v: 1, t: '2026-12-07T10:00:00.000Z', milestone: null, tree: w.tree, verdict: 'green', all: false, cells: 2, groups: [] };
  fs.writeFileSync(file, JSON.stringify(record));
  const part = (await runLints(w.ctx))['ui-compare'];
  assert.strictEqual(part.ok, false);
  assert.match(part.lines[0], /^UI compare: the last record does not cover all cells\./);
  fs.writeFileSync(file, JSON.stringify(Object.assign(record, { all: true })));
  assert.strictEqual((await runLints(w.ctx))['ui-compare'].ok, true);
});

test('gate finish: onApproved closes an open fix and shrinks the feature', () => {
  const w = world();
  w.ctx.append('fix.opened', { n: 2, kind: 'ci', ref: null, tree: w.tree });
  w.ctx.append('finding.added', finding('FD-001', { fix: 2, scope: 'fix', source: 'ci' }));
  w.ctx.append('finding.added', finding('FD-002', { fix: 2, scope: 'fix', source: 'ci' }));
  gate.onApproved(w.ctx, { gate: 'finish' });
  const closed = store.lastEvent(w.ctx, 'fix.closed');
  assert.deepStrictEqual([closed.data.n, closed.data.findings, closed.data.tree], [2, ['FD-001', 'FD-002'], w.tree]);
  assert.deepStrictEqual(w.state.shrunk, ['pay']);
  assert.strictEqual(report.openFix(w.ctx), null);
});

test('gate finish: onApproved without a fix appends no fix.closed', () => {
  const w = world();
  gate.onApproved(w.ctx, { gate: 'finish' });
  assert.strictEqual(store.lastEvent(w.ctx, 'fix.closed'), null);
  assert.deepStrictEqual(w.state.shrunk, ['pay']);
});

test('gate finish: an open fix asks for a review round and a retro of the fix', async () => {
  const w = world();
  w.ctx.append('fix.opened', { n: 1, kind: 'bug', ref: null, tree: w.tree });
  const result = await runLints(w.ctx);
  assert.deepStrictEqual(result.review.lines, ['review: no review round for scope fix. Run forgectl review-check pack --scope fix']);
  assert.deepStrictEqual(result.retro.lines, ['retro: no retrospective with scope fix. Run forgectl retro --scope fix']);
});

test('gate finish: tier S with the real modules: propose, typed approval, the control folder is shrunk', async () => {
  clearFakes();
  const w = world({ tier: 'S', real: true });
  const open = (await runLints(w.fresh())).done;
  assert.strictEqual(open.ok, false);
  assert.strictEqual(open.warn, undefined);
  assert.strictEqual(open.lines[0], 'done: open: ac-tests no trace.run');
  assert.ok(open.lines.every((line) => !/gates-approved|workspace-clean|forge stage/.test(line)), open.lines.join('\n'));
  proveDone(w.ctx, w.tree);
  assert.deepStrictEqual((await runLints(w.fresh())).done, OK);
  const lines = [];
  const cli = w.fresh({ origin: 'cli', command: 'propose', stream: { write(text) { lines.push(String(text)); return true; } } });
  const code = await propose.runWith(cli, ['finish'], null);
  cli.out.finish();
  assert.strictEqual(code, 0, lines.join(''));
  const text = lines.join('');
  assert.match(text, /PROPOSAL finish {2}feature pay/);
  assert.match(text, /What it is: Ready for a pull request: yes/);
  assert.doesNotMatch(text, /100\s*%/);

  const typed = w.fresh({ origin: 'typed', command: 'approve' });
  const result = await approve.run(typed, ['finish', /\/forge:approve finish ([0-9a-f]{6})/.exec(text)[1]], { ticket: { prompt_id: 'p-test' }, loadLib: () => null });
  assert.strictEqual(result.ok, true, JSON.stringify(result));
  const after = w.fresh();
  assert.strictEqual(after.feature.control.state, 'done');
  const left = fs.readdirSync(after.feature.dir).sort();
  assert.ok(left.includes('control.json') && left.includes('ledger.jsonl'), left.join(','));
  assert.ok(left.every((name) => ['acrows.json', 'approved', 'baseline.json', 'control.json', 'ledger.jsonl', 'lock', 'pr.md'].includes(name)), left.join(','));
  assert.ok(left.includes('approved'), 'a later /forge:fix still needs the approved copies');
  assert.ok(left.includes('acrows.json'), 'the requirement rows for the PR text survive the shrink');
  assert.ok(!left.includes('evidence'));
  const saved = JSON.parse(fs.readFileSync(path.join(after.feature.dir, 'acrows.json'), 'utf8'));
  assert.strictEqual(saved.tree, w.tree);
});

test('gate finish: tier M with the real modules: every lint is green; the cold start needs its record, not only the event', async () => {
  clearFakes();
  const w = world({ real: true });
  proveDone(w.ctx, w.tree, { coldRecord: false });
  const first = (await runLints(w.fresh())).done;
  assert.deepStrictEqual(first, { ok: false, lines: ['done: open: cold-start no cold start record for this code', 'Run forgectl done for the list.'] });
  assert.match(report.summary(w.fresh()).what[0], /: no$/);

  proveDone(w.ctx, w.tree);
  const ctx = w.fresh();
  const result = await runLints(ctx);
  for (const name of Object.keys(result)) assert.deepStrictEqual(result[name], OK, `${name}: ${JSON.stringify(result[name])}`);
  assert.deepStrictEqual(gate.canApprove(ctx), { ok: true, reason: '' });
  const summary = report.summary(ctx);
  assert.strictEqual(summary.what[0], 'Ready for a pull request: yes');
  assert.ok(summary.notVerified.every((line) => !/forge stage \d/.test(line)), summary.notVerified.join('\n'));
});

test('gate finish: tier M with the real modules: the attacker pass comes from review-check add --source attack', async () => {
  clearFakes();
  const w = world({ real: true });
  proveDone(w.ctx, w.tree, { attack: false });
  const before = (await runLints(w.fresh())).done;
  assert.deepStrictEqual(before.lines, ['done: open: attacker no attack.passed', 'Run forgectl done for the list.']);
  const file = path.join(w.repo.root, 'attack.json');
  fs.writeFileSync(file, JSON.stringify({ findings: [] }));
  const lines = [];
  const cli = w.fresh({ origin: 'cli', command: 'review-check', stream: { write(text) { lines.push(String(text)); return true; } } });
  const code = await require('../scripts/commands/review-check').run(cli, ['add', file, '--source', 'attack']);
  cli.out.finish();
  assert.strictEqual(code, 0, lines.join(''));
  assert.match(lines.join(''), /attack pass recorded: phase finish, round 1, 0 proposed, 0 open: green for this code/);
  const ctx = w.fresh();
  assert.deepStrictEqual((await runLints(ctx)).done, OK);
  assert.deepStrictEqual(gate.canApprove(ctx), { ok: true, reason: '' });
});

test('guide finish: the tier S path writes test-guide.md from the template, and the lint table names every red lint', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'guides', 'finish.md'), 'utf8');
  const small = text.split('<!-- forge:if tier=S -->').slice(1).map((part) => part.split('<!-- forge:end -->')[0]).find((part) => /^7\. /m.test(part));
  assert.ok(small, 'step 7 of tier S');
  assert.match(small, /^7\. Write `test-guide\.md` .*`templates\/test-guide\.md`.*`## Final`.*tree id/m);
  const w = world();
  w.ctx.feature.control.ui = true;
  for (const lint of gate.lints(w.ctx)) {
    if (!['change', 'base'].includes(lint.name)) assert.ok(text.includes(`| \`${lint.name}\` |`), `lint ${lint.name} is in the table`);
  }
});

test('gate finish: a leftover that the sandbox blocks is red and does not send Claude to forgectl clean', async () => {
  const w = world();
  w.state.leftovers.push({ id: 'prune', kind: 'worktree', ref: '1 worktree record(s)', reason: 'blocked', blocked: true });
  const result = (await runLints(w.ctx)).clean;
  const way = 'The sandbox blocks a removal. Run forgectl clean --check: it prints the commands for the user';
  assert.deepStrictEqual([result.ok, result.lines[1]], [false, way]);
  const can = gate.canApprove(w.ctx);
  assert.ok(!can.ok && can.reason.includes('1 leftover(s) of forge. ' + way), can.reason);
});
