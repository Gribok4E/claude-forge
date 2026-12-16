'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { isolateGit } = require('./helpers/store');
const report = require('../scripts/lib/finalreport');
const card = require('../scripts/lib/card');
const fixCard = require('../scripts/cards/fix');
const { makeFinishWorld, clearFakes, finding } = require('./fixtures/07-finish-review-git-cleanup/finish-world');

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

test('finalreport: the summary of a ready feature has the shape of a gate summary', () => {
  const w = world();
  const s = report.summary(w.ctx);
  assert.deepStrictEqual(Object.keys(s).sort(), ['extra', 'notVerified', 'sourcesNotChecked', 'veto', 'weakened', 'what']);
  assert.deepStrictEqual(s.what, ['Ready for a pull request: yes', 'Requirements: 2 of 2 IDs have a passed test']);
  assert.deepStrictEqual(s.extra, [
    `Final verify: green for tree ${w.tree.slice(0, 7)}`,
    'Review: round 1 of 3, READY; open 0 blocker, 0 major, 0 minor; 0 findings',
    'Reviewed by: forge:reviewer (1 run)',
    'Attack: no attack pass recorded',
    'Cleanup: clean',
    'Base: main, behind 0',
    'Size: 2 commits, 1 file, +1 -0 code lines',
  ]);
  assert.deepStrictEqual(s.notVerified, ['Server-side push rules were not checked.', 'CI was not run before this push.']);
  assert.deepStrictEqual([s.weakened, s.veto], [[], []]);
  assert.ok(s.extra.length <= 20);
});

test('finalreport: the verdict is "no" without fresh evidence, with a leftover, or with an open item', () => {
  const none = world({ verify: false });
  const s = report.summary(none.ctx);
  assert.strictEqual(s.what[0], 'Ready for a pull request: no');
  assert.strictEqual(s.extra[0], 'Final verify: missing');

  const left = world();
  left.state.leftovers.push({ id: 'c-1', kind: 'dir', ref: '/tmp/x', reason: 'can be removed' });
  const second = report.summary(left.ctx);
  assert.strictEqual(second.what[0], 'Ready for a pull request: no');
  assert.strictEqual(second.extra[4], 'Cleanup: 1 leftover (first: dir /tmp/x: can be removed)');

  const open = world();
  open.state.doneOpen.push({ id: 'ac-tests', text: 'x' });
  const third = report.summary(open.ctx);
  assert.strictEqual(third.what[0], 'Ready for a pull request: no');
  assert.strictEqual(third.extra[third.extra.length - 1], 'Open items: ac-tests. Run forgectl done');
});

test('finalreport: a fix without a test and an accepted finding are listed under Weakened', () => {
  const w = world();
  w.ctx.append('finding.added', finding('FD-001', { severity: 'major' }));
  w.ctx.append('finding.closed', { id: 'FD-001', end: 'fixed', commit: 'abc1234', noTest: 'only a log text changed' });
  w.ctx.append('finding.added', finding('FD-002', { title: 'Slow list' }));
  w.ctx.append('finding.closed', { id: 'FD-002', end: 'accepted', decision: 'D-031' });
  const s = report.summary(w.ctx);
  assert.deepStrictEqual(s.weakened, [
    'FD-001 (major) fixed without a test: only a log text changed',
    'FD-002 (minor) accepted by the user, D-031: Slow list',
  ]);
  assert.match(s.extra[1], /2 findings \(1 fixed, 1 accepted by the user\)$/);
});

test('finalreport: sections gives "Findings" with both tables and "Final report" with the fixed lines', () => {
  const w = world();
  w.ctx.append('finding.added', finding('FD-001', { severity: 'major', title: 'Covers 100% of | nothing' }));
  w.ctx.append('finding.judged', { id: 'FD-001', verdict: 'refuted', note: 'src/app.js:1 already checks it', by: 'verifier' });
  w.ctx.append('finding.closed', { id: 'FD-001', end: 'refuted', reason: 'refuted by the verifier' });
  w.ctx.append('finding.added', finding('FD-002'));
  const found = report.sections(w.ctx);
  assert.deepStrictEqual(found.map((section) => section.heading), ['Findings', 'Final report']);
  const lines = found[0].lines;
  assert.strictEqual(lines[0], '| ID | Severity | Source | Title | End | Proof or reason |');
  assert.strictEqual(lines[2], '| FD-001 | major | review | Covers all of / nothing | rejected by a verifier | src/app.js:1 already checks it |');
  assert.strictEqual(lines[3], '| FD-002 | minor | review | Problem FD-002 | open | - |');
  const at = lines.indexOf('| Practice | Status | Place or reason |');
  assert.ok(at > 3, 'the practice table follows the findings');
  assert.match(lines[at + 2], /^\| P-[a-z-]+ \| na \| not touched \|$/);
  const labels = found[1].lines.map((line) => /^- ([^:]+):/.exec(line)[1]);
  assert.deepStrictEqual(labels, ['Ready for a pull request', 'Requirements', 'Final verify', 'Review', 'Attack', 'Weakened', 'Not verified', 'Cleanup', 'Base', 'Size']);
  assert.strictEqual(found[1].lines[0], '- Ready for a pull request: no');
  assert.match(found[1].lines[6], /^- Not verified: 2 \(Server-side push rules were not checked\.; \+1 more\)$/);
  assert.doesNotMatch(JSON.stringify(found), /100\s*%/);
});

test('finalreport: no finding and no practice row give one plain line each', () => {
  const w = world({ review: false });
  const lines = report.sections(w.ctx)[0].lines;
  assert.deepStrictEqual(lines, ['No findings were recorded.', '', 'No practice table was reported.']);
});

test('finalreport: the built-in headings are used when the template file is missing', () => {
  const w = world();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-report-'));
  const real = w.ctx.pluginRoot;
  try {
    w.ctx.pluginRoot = empty;
    assert.deepStrictEqual(report.sections(w.ctx).map((section) => [section.heading, section.lines.length > 0]), [['Findings', true], ['Final report', true]]);
  } finally {
    w.ctx.pluginRoot = real;
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('finalreport: the template has the two headings and never says "100%"', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'templates', 'final-report.md'), 'utf8');
  assert.match(text, /^## Findings$/m);
  assert.match(text, /^## Final report$/m);
  assert.match(text, /Ready for a pull request: \{\{verdict\}\}/);
  assert.doesNotMatch(text, /100\s*%/);
});

test('finalreport: an open fix shows only the findings of the fix', () => {
  const w = world();
  w.ctx.append('finding.added', finding('FD-001'));
  w.ctx.append('finding.closed', { id: 'FD-001', end: 'accepted', decision: 'D-002' });
  w.ctx.append('fix.opened', { n: 1, kind: 'comments', ref: 'PR 9', tree: w.tree });
  w.ctx.append('finding.added', finding('FD-002', { fix: 1, scope: 'fix', source: 'human' }));
  w.ctx.append('finding.closed', { id: 'FD-002', end: 'fixed', commit: 'abc1234', missedBy: 'review', cause: 'human-review' });
  const s = report.summary(w.ctx);
  assert.deepStrictEqual(s.what, ['Ready for a pull request: no', 'Fix F1 (comments): 1 finding, 1 fixed', 'Requirements: 2 of 2 IDs have a passed test']);
  assert.deepStrictEqual(s.weakened, []);
  assert.deepStrictEqual(report.openFix(w.ctx).n, 1);
  assert.strictEqual(report.sections(w.ctx)[0].lines.filter((line) => /^\| FD-/.test(line)).length, 2);
});

test('finalreport: a feature of a program gets the fixed "not verified together" line', () => {
  const w = world();
  w.ctx.feature.control.program = 'shop';
  assert.ok(report.summary(w.ctx).notVerified.includes('not verified together with the other features of the program'));
});

test('finalreport: the real modules of this plugin copy give a summary without a throw', () => {
  clearFakes();
  const w = world({ real: true });
  const s = report.summary(w.ctx);
  assert.match(s.what[0], /^Ready for a pull request: (yes|no)$/);
  assert.strictEqual(s.notVerified.filter((line) => /\bCI\b/.test(line)).length, 1, s.notVerified.join('\n'));
  const real = require('../scripts/lib/notverified').list(w.ctx).length;
  assert.strictEqual(s.notVerified.length, real, 'the report counts the same lines as forgectl done and verify.md');
  assert.ok(report.sections(w.ctx).length === 2);
});

test('finalreport: doneOpen is null without the module and drops the approval of finish itself', () => {
  const w = world();
  assert.deepStrictEqual(report.doneOpen(w.ctx), []);
  report.deps.done = { verdict: () => ({ open: [{ id: 27 }, { id: 30 }, { key: 'ac-tests', title: 'Every AC' }] }) };
  assert.deepStrictEqual(report.doneOpen(w.ctx), [{ id: 'ac-tests', text: 'Every AC' }]);
  report.deps.done = null;
  assert.strictEqual(report.doneOpen(w.ctx), null);
});

test('finalreport: doneOpen leaves a weakened key to the finish approval, but not a missing diffcheck', () => {
  const w = world();
  report.deps.done = { verdict: () => ({ open: [{ id: 18, key: 'nothing-weakened', text: 'weakened without an approval: w:abc' }] }) };
  assert.deepStrictEqual(report.doneOpen(w.ctx), []);
  report.deps.done = { verdict: () => ({ open: [{ id: 18, key: 'nothing-weakened', text: 'no diffcheck.run' }] }) };
  assert.deepStrictEqual(report.doneOpen(w.ctx), [{ id: 'nothing-weakened', text: 'no diffcheck.run' }]);
  report.deps.done = null;
});

test('finalreport: doneOpen adds the cold start when the done list calls it proven and the record is not good', () => {
  const w = world();
  const row = { id: 6, key: 'cold-start', mode: 'yes', state: 'proven' };
  report.deps.done = { verdict: () => ({ open: [] }), items: () => [row] };
  report.deps.coldstart = { coldstartVerdict: (ctx, tree) => (tree === w.tree ? { ok: false, reason: 'level dropped from 2 to 1' } : { ok: true }) };
  assert.deepStrictEqual(report.doneOpen(w.ctx), [{ id: 'cold-start', text: 'level dropped from 2 to 1' }]);
  report.deps.coldstart = { coldstartVerdict: () => ({ ok: true, reason: 'cold start is green' }) };
  assert.deepStrictEqual(report.doneOpen(w.ctx), []);
  report.deps.coldstart = { coldstartVerdict: () => ({ ok: false, reason: 'cold start is red: up' }) };
  row.state = 'not-verified';
  assert.deepStrictEqual(report.doneOpen(w.ctx), [], 'an item that is not asked for here is not checked');
  report.deps.done = { verdict: () => ({ open: [] }), items: () => [] };
  assert.deepStrictEqual(report.doneOpen(w.ctx), [], 'tier S without the item');
});

test('finalreport: no feature throws ENOFEATURE', () => {
  assert.throws(() => report.summary({ feature: null }), { code: 'ENOFEATURE' });
});

test('card fix: the line shows only for a finished feature and reaches the resume card', () => {
  const w = world();
  assert.deepStrictEqual([fixCard.name, typeof fixCard.order], ['fix', 'number']);
  assert.deepStrictEqual(fixCard.resume(w.ctx), []);
  assert.deepStrictEqual(fixCard.resume({ feature: null }), []);
  w.ctx.feature.control.state = 'done';
  const line = 'Finished and waiting for the pull request. CI failed, people commented, or a bug came back: type /forge:fix ci, /forge:fix comments or /forge:fix bug.';
  assert.deepStrictEqual(fixCard.resume(w.ctx), [line]);
  assert.ok(card.extraLines(w.ctx, 'resume').includes(line));
});

test('finalreport: with the sandbox off, "sandbox off" is the first Weakened item of the report; with it on it is not there', () => {
  const w = world();
  const off = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-claude-off-'));
  try {
    const ctx = w.fresh({ env: require('./helpers/store').envFor(w.repo, { CLAUDE_CONFIG_DIR: off }) });
    assert.strictEqual(report.summary(ctx).weakened[0], 'sandbox off, approvals are not protected against a model');
    assert.ok(!report.summary(w.ctx).weakened.some((line) => /sandbox/.test(line)));
  } finally {
    fs.rmSync(off, { recursive: true, force: true });
  }
});

test('finalreport: --rejected says who decided: Claude alone or a verifier, and the reason is in the row', () => {
  const w = world();
  w.ctx.append('finding.added', finding('FD-001', { severity: 'major' }));
  w.ctx.append('finding.judged', { id: 'FD-001', verdict: 'refuted', note: 'src/app.js:1 already checks it', by: 'verifier' });
  w.ctx.append('finding.closed', { id: 'FD-001', end: 'refuted', reason: 'refuted by the verifier' });
  w.ctx.append('finding.added', finding('FD-002'));
  w.ctx.append('finding.closed', { id: 'FD-002', end: 'refuted', reason: 'the code follows D-012' });
  const line = report.summary(w.ctx).extra.find((item) => item.startsWith('Review: '));
  assert.match(line, /2 findings \(1 rejected by a verifier, 1 rejected by Claude; reasons: verify\.md, "Findings"\)$/);
  const rows = report.sections(w.ctx)[0].lines;
  assert.strictEqual(rows[2], '| FD-001 | major | review | Problem FD-001 | rejected by a verifier | src/app.js:1 already checks it |');
  assert.strictEqual(rows[3], '| FD-002 | minor | review | Problem FD-002 | rejected by Claude | the code follows D-012 |');
});
