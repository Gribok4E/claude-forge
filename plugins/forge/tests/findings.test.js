'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, envFor, isolateGit, recordDecision } = require('./helpers/store');
const store = require('../scripts/lib/store');
const findings = require('../scripts/lib/findings');

isolateGit();

const SPEC = '# Spec\n\n- R-001 refunds\n- AC-004.2 a refund above the paid amount is rejected\n- BR-012 total refund <= captured\n';
const CODE = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
const DECISIONS = `# Decisions

## Log

- D-031 rule decided 2026-12-01 round-1
  Q: Fix or accept? A: accept FD-001 FD-002 FD-003 FD-004 FD-005 FD-006.
  picked: other; by: user
- D-032 rule open 2026-12-01 round-1
  Q: How to round?
- D-033 rule decided 2026-12-01 round-1
  Q: Which colour?
  picked: default; by: forge
`;

function setup(t, options) {
  const opts = Object.assign({ tier: 'M', depth: 'standard' }, options);
  const repo = makeRepo({ files: { 'src/Refund.cs': CODE, 'docs/feat/spec.md': SPEC, 'docs/feat/decisions.md': DECISIONS, 'docs/domain.md': '- BR-099 shared rule\n' } });
  const env = envFor(repo, { HOME: path.join(repo.root, 'home') });
  const ctx = armFixture(repo, { tier: opts.tier, depth: opts.depth, ctx: { env } });
  const passed = new Set();
  findings.deps.quality = null;
  findings.deps.evidence = { testPassed: (c, name) => passed.has(name) };
  t.after(() => {
    for (const key of Object.keys(findings.deps)) delete findings.deps[key];
    repo.cleanup();
  });
  return { repo, ctx, passed };
}

function good(extra) {
  return Object.assign({
    severity: 'major', lens: 'security', title: 'Refund total is not compared with the captured amount', file: 'src/Refund.cs', line: 3,
    refs: ['AC-004.2', 'BR-012'], evidence: 'Line 3 adds the amount and never reads the captured value.', failing: 'refund 120 on a payment of 100 returns 200',
  }, extra);
}

function startRound(ctx, round, extra) {
  ctx.append('review.started', Object.assign({ round, scope: 'branch', milestone: null, fix: null, range: { from: 'a', to: 'b' }, tree: ctx.live.tree(), lenses: ['all'], max: 3 }, extra));
  ctx.append('agent.stopped', { role: 'reviewer', task: null, status: 'ok', blocked: false });
}

function green(ctx, scope) {
  ctx.append('verify.recorded', Object.assign({ scope: 'final', verdict: 'green', ok: true, tree: ctx.live.tree() }, scope));
}

let fixes = 0;

/** Commit a code change, then close the finding as fixed by that commit. */
function fixed(ctx, repo, id, test, passed) {
  fixes += 1;
  repo.write('src/Fix.cs', `fix ${fixes}\n`);
  const sha = repo.commit('fix ' + id);
  findings.close(ctx, id, { end: 'fixed', commit: sha, test });
  if (passed) passed.add(test);
}

test('findings: validate', (t) => {
  const { ctx } = setup(t);
  const check = (extra, source) => findings.validate(good(extra), ctx, { source: source || 'review', n: 2 });
  assert.deepStrictEqual(check({}), []);
  assert.deepStrictEqual(check({ refs: ['P-timeout'] }), []);
  assert.deepStrictEqual(check({ refs: ['BR-099'] }), [], 'an ID of the domain file is known');
  const noPlace = ['finding 2: no file:line. Give "file" and "line" of a file that exists at HEAD.'];
  assert.deepStrictEqual(check({ line: undefined }), noPlace);
  assert.deepStrictEqual(check({ file: null }), noPlace);
  assert.deepStrictEqual(check({ file: 'src/Missing.cs' }), noPlace);
  assert.deepStrictEqual(check({ file: '../outside.cs' }), noPlace);
  assert.deepStrictEqual(check({ line: 0 }), noPlace);
  assert.deepStrictEqual(check({ line: 6 }), ['finding 2: src/Refund.cs has only 5 lines.']);
  assert.deepStrictEqual(check({ refs: [] }), ['finding 2: no ID in "refs". Give a document ID (R AC BR DS AB S FL SC) or a practice ID (P-...).']);
  assert.deepStrictEqual(check({ refs: undefined }).length, 1);
  assert.deepStrictEqual(check({ refs: ['AC-999.1', 'R-001'] }), ['finding 2: AC-999.1 is not in the documents of this feature and is no practice ID.']);
  assert.deepStrictEqual(check({ refs: ['P-nothing'] }), ['finding 2: P-nothing is not in the documents of this feature and is no practice ID.']);
  assert.deepStrictEqual(check({ severity: 'critical' }), ['finding 2: severity must be blocker, major or minor.']);
  assert.deepStrictEqual(check({ evidence: 'too short' }), ['finding 2: "evidence" is empty or shorter than 20 characters.']);
  assert.deepStrictEqual(check({ evidence: undefined }), ['finding 2: "evidence" is empty or shorter than 20 characters.']);
  assert.deepStrictEqual(check({ title: ' ' }), ['finding 2: "title" is empty.']);
  assert.strictEqual(check({ severity: 'x', line: 99, refs: [], evidence: '' }).length, 4);
  assert.match(findings.validate(good({ line: null }), ctx)[0], /^finding 1: /);

  assert.deepStrictEqual(check({ file: null, line: null, refs: [] }, 'human'), [], 'a human comment needs no place and no ID');
  assert.deepStrictEqual(check({ file: null, line: null, refs: [] }, 'ci'), []);
  assert.deepStrictEqual(check({ line: 77 }, 'bug'), ['finding 2: src/Refund.cs has only 5 lines.']);
  assert.throws(() => findings.add(ctx, good({ line: null })), (err) => err.code === 'EINVALID' && err.messages.length === 1);
  assert.deepStrictEqual(findings.list(ctx), [], 'an invalid finding is never recorded');
});

test('findings: validate practice rows', () => {
  const ids = ['P-input', 'P-errors', 'P-timeout', 'P-migrations'];
  const rows = [
    { id: 'P-input', status: 'ok', file: 'src/Refund.cs', line: 2 },
    { id: 'P-errors', status: 'finding' },
    { id: 'P-timeout', status: 'na', reason: 'no outgoing call' },
    { id: 'P-migrations', status: 'na', reason: 'no schema change' },
  ];
  assert.deepStrictEqual(findings.validatePractices(rows, { ids, findings: [good({ refs: ['P-errors'] })] }), []);
  const bad = [{ id: 'P-input', status: 'ok', file: 'src/Refund.cs' }, { id: 'P-errors', status: 'finding' }, { id: 'P-timeout', status: 'na' }, { id: 'P-x', status: 'fine' }];
  assert.deepStrictEqual(findings.validatePractices(bad, { ids, findings: [good()] }), [
    'practice P-input: "ok" needs file and line.',
    'practice P-errors: "finding" needs a finding that cites it.',
    'practice P-timeout: "na" needs a reason.',
    'practice P-x: status must be ok, finding or na.',
    'practice P-migrations is missing.',
  ]);
  assert.deepStrictEqual(findings.validatePractices([], { ids, required: false }), []);
});

test('findings: add gives FD ids, the record of the spec and cut text', (t) => {
  const { ctx } = setup(t);
  startRound(ctx, 1);
  const first = findings.add(ctx, good());
  const second = findings.add(ctx, good({ title: 'Another problem ' + 'x'.repeat(200), evidence: 'e'.repeat(900), severity: 'minor', failing: undefined }), { source: 'attack' });
  assert.deepStrictEqual(first, { id: 'FD-001', duplicateOf: null });
  assert.strictEqual(second.id, 'FD-002');
  const event = store.lastEvent(ctx, 'finding.added', (e) => e.data.id === 'FD-001');
  assert.deepStrictEqual(Object.keys(event.data), ['id', 'round', 'scope', 'milestone', 'fix', 'source', 'lens', 'severity', 'title', 'file', 'line', 'refs', 'evidence', 'failing', 'fingerprint', 'tree', 'head']);
  assert.strictEqual(event.data.head, ctx.repo && require('../scripts/lib/git').headSha(ctx.repo.top));
  assert.strictEqual(event.data.round, 1);
  assert.strictEqual(event.data.scope, 'branch');
  assert.strictEqual(event.data.source, 'review');
  assert.match(event.data.fingerprint, /^[0-9a-f]{12}$/);
  assert.strictEqual(event.data.tree, ctx.live.tree());
  const long = findings.list(ctx)[1];
  assert.strictEqual(long.title.length, 100);
  assert.strictEqual(long.evidence.length, 600);
  assert.strictEqual(long.source, 'attack');
  assert.deepStrictEqual(findings.list(ctx, { source: 'attack' }).map((f) => f.id), ['FD-002']);
  assert.deepStrictEqual(findings.list(ctx, { round: 2 }), []);
  assert.deepStrictEqual(findings.open(ctx).map((f) => f.id), ['FD-001']);
  assert.deepStrictEqual(findings.open(ctx, { severities: ['minor'] }).map((f) => f.id), ['FD-002']);
  assert.deepStrictEqual(findings.list(ctxFor(path.dirname(ctx.repo.top))), [], 'no feature: an empty list for the hooks');
});

test('findings: fingerprint', (t) => {
  const { ctx } = setup(t);
  assert.strictEqual(findings.fingerprint(good()), findings.fingerprint(good({ title: 'REFUND total is NOT compared with the captured amount!', refs: ['BR-012', 'AC-004.2'], file: 'SRC/Refund.cs', line: 5 })));
  assert.notStrictEqual(findings.fingerprint(good()), findings.fingerprint(good({ file: 'src/Other.cs' })));
  assert.notStrictEqual(findings.fingerprint(good()), findings.fingerprint(good({ refs: ['R-001'] })));

  startRound(ctx, 1);
  findings.report(ctx, { lens: 'all', count: 1 });
  const first = findings.add(ctx, good());
  assert.deepStrictEqual(findings.add(ctx, good({ line: 4 })), { id: 'FD-001', duplicateOf: 'FD-001', known: true }, 'an open finding is not recorded twice');
  findings.verdict(ctx, { id: first.id, verdict: 'refuted', note: 'src/Refund.cs:2 already checks the amount' });
  findings.close(ctx, first.id, { end: 'refuted', reason: 'src/Refund.cs:2 checks it' });
  green(ctx);
  assert.strictEqual(findings.roundState(ctx).decision, 'READY');

  startRound(ctx, 2);
  findings.report(ctx, { lens: 'all', count: 1 });
  const again = findings.add(ctx, good({ evidence: 'The same claim in other words, reported once more.' }));
  assert.deepStrictEqual(again, { id: 'FD-002', duplicateOf: 'FD-001', end: 'refuted' });
  const all = findings.list(ctx);
  assert.deepStrictEqual(all.map((f) => [f.id, f.end, f.open]), [['FD-001', 'refuted', false], ['FD-002', 'duplicate', false]]);
  assert.strictEqual(all[1].closed.duplicateOf, 'FD-001');
  const state = findings.roundState(ctx);
  assert.deepStrictEqual(state.fresh, { blocker: 0, major: 0, minor: 0 }, 'a duplicate does not count as new');
  assert.deepStrictEqual(state.open, { blocker: 0, major: 0, minor: 0 });
  assert.strictEqual(state.decision, 'READY');
});

test('findings: verdict', (t) => {
  const { ctx } = setup(t);
  startRound(ctx, 1);
  const { id } = findings.add(ctx, good());
  assert.throws(() => findings.verdict(ctx, { id: 'FD-404', verdict: 'confirmed', proof: 'test', test: 'T' }), { code: 'ENOFINDING' });
  assert.throws(() => findings.verdict(ctx, { id, verdict: 'maybe' }), { code: 'EBADVERDICT' });
  assert.throws(() => findings.verdict(ctx, { id, verdict: 'confirmed' }), { code: 'EBADVERDICT', message: 'FD-001: confirmed needs "proof": "test" with "test", or "trace" with a second file:line in "note".' });
  assert.throws(() => findings.verdict(ctx, { id, verdict: 'confirmed', proof: 'trace', note: 'it is wrong' }), { code: 'EBADVERDICT' });
  assert.throws(() => findings.verdict(ctx, { id, verdict: 'refuted', note: 'not true' }), { code: 'EBADVERDICT', message: 'FD-001: refuted needs a file:line in "note".' });
  assert.strictEqual(findings.list(ctx)[0].verdict, null);
  findings.verdict(ctx, { id, verdict: 'unclear' });
  findings.verdict(ctx, { id, verdict: 'confirmed', proof: 'trace', note: 'see src/Refund.cs:4 too' });
  findings.verdict(ctx, { id, verdict: 'confirmed', proof: 'test', test: 'RefundTests.AC_004_2', note: 'expected 400, got 200' });
  const data = store.lastEvent(ctx, 'finding.judged').data;
  assert.deepStrictEqual(data, { id, verdict: 'confirmed', proof: 'test', test: 'RefundTests.AC_004_2', note: 'expected 400, got 200', by: 'verifier' });
  assert.strictEqual(findings.list(ctx)[0].verdict, 'confirmed');
});

test('findings: close refusals', (t) => {
  const { repo, ctx } = setup(t);
  startRound(ctx, 1);
  const major = findings.add(ctx, good()).id;
  const minor = findings.add(ctx, good({ severity: 'minor', title: 'A small thing' })).id;
  const human = findings.add(ctx, good({ title: 'Reviewer comment', file: null, line: null, refs: [] }), { source: 'human' }).id;
  const head = repo.git(['rev-parse', 'HEAD']);
  repo.git(['checkout', '-q', '-b', 'side']);
  repo.write('side.txt', 'x');
  const side = repo.commit('side');
  repo.git(['checkout', '-q', 'main']);
  repo.write('src/Fix.cs', 'fix\n');
  const fix = repo.commit('fix');
  const refuse = (id, options, message) => assert.throws(() => findings.close(ctx, id, options), { code: 'ECLOSE', message });

  assert.throws(() => findings.close(ctx, 'FD-404', { end: 'fixed' }), { code: 'ENOFINDING' });
  refuse(major, { end: 'gone' }, 'FD-001: end must be fixed, refuted, accepted, deferred or duplicate.');
  refuse(major, { end: 'refuted', reason: 'no' }, 'FD-001: a major finding is closed as rejected only after a verifier refuted it, or with --accepted <D-nnn>.');
  refuse(major, { end: 'accepted', decision: 'D-999' }, 'D-999 is not an answered decision in decisions.md.');
  refuse(major, { end: 'deferred' }, 'D-nnn is not an answered decision in decisions.md.');
  refuse(major, { end: 'fixed', commit: side, test: 'T' }, `FD-001: commit ${side} is not on this branch.`);
  refuse(major, { end: 'fixed', commit: 'zzzz', test: 'T' }, 'FD-001: git knows no commit "zzzz" in this repository.');
  refuse(major, { end: 'fixed', commit: 'HEAD' }, 'FD-001: name the test that proves the fix (--test), or give --no-test "<reason>" (it is listed under Weakened).');
  refuse(major, { end: 'fixed', commit: 'HEAD~1', test: 'T' }, `FD-001: commit HEAD~1 is not a fix: it must come after ${head.slice(0, 7)} (the HEAD when FD-001 was added) and change code.`);
  refuse(major, { end: 'fixed', commit: head, test: 'T' }, `FD-001: commit ${head} is not a fix: it must come after ${head.slice(0, 7)} (the HEAD when FD-001 was added) and change code.`);
  refuse(major, { end: 'fixed', commit: fix }, 'FD-001: name the test that proves the fix (--test), or give --no-test "<reason>" (it is listed under Weakened).');
  refuse(human, { end: 'fixed', commit: fix, test: 'T' }, 'FD-003: name the check that missed it: --missed-by <check> --cause <code>.');
  refuse(minor, { end: 'duplicate', duplicateOf: 'FD-404' }, 'FD-002: FD-404 is not another finding of this feature.');
  refuse(minor, { end: 'refuted' }, 'FD-002: give the reason of the rejection.');
  assert.ok(findings.list(ctx).every((f) => f.end === null), 'a refused close records nothing');

  findings.close(ctx, minor, { end: 'refuted', reason: 'a wish, not a fault' });
  refuse(minor, { end: 'fixed', commit: head }, 'FD-002 is already closed (refuted).');
  findings.close(ctx, human, { end: 'fixed', commit: fix, test: 'T', missedBy: 'review', cause: 'human-review' });
  assert.throws(() => findings.close(ctx, major, { end: 'accepted', decision: 'D-031' }), { code: 'ECLOSE', message: /^D-031 is not recorded by the user\. .*: \/forge:approve D-031 [0-9a-f]{6}$/ });
  recordDecision(ctx, 'D-031');
  findings.close(ctx, major, { end: 'accepted', decision: 'D-031' });
  assert.deepStrictEqual(store.lastEvent(ctx, 'finding.closed').data, { id: major, end: 'accepted', decision: 'D-031' });
  assert.deepStrictEqual(findings.list(ctx).map((f) => f.end), ['accepted', 'refuted', 'fixed']);

  assert.strictEqual(findings.decisionAnswered(ctx, 'D-033'), false, 'a default pick is not an answer of the user');
  assert.strictEqual(findings.decisionAnswered(ctx, 'D-032'), false);
  assert.strictEqual(findings.decisionAnswered(ctx, 'D-031'), true);
  assert.throws(() => findings.extend(ctx, 'D-032'), { code: 'EDECISION', message: 'D-032 is not an answered decision in decisions.md.' });
});

test('findings: close --fixed takes every commit name of git and records the full id', (t) => {
  const { repo, ctx } = setup(t);
  startRound(ctx, 1);
  const id = findings.add(ctx, good()).id;
  repo.git(['checkout', '-q', '-b', 'side']);
  repo.write('side.txt', 'x');
  repo.commit('side');
  repo.git(['checkout', '-q', 'main']);
  repo.write('src/Fix.cs', 'fix\n');
  const fix = repo.commit('fix');
  repo.git(['tag', 'the-fix']);
  repo.write('src/Other.cs', 'other\n');
  repo.commit('other');
  const refuse = (commit, message) => assert.throws(() => findings.close(ctx, id, { end: 'fixed', commit, test: 'T' }), { code: 'ECLOSE', message });
  refuse('side', 'FD-001: commit side is not on this branch.');
  refuse('--all', 'FD-001: git knows no commit "--all" in this repository.');
  refuse('HEAD~99', 'FD-001: git knows no commit "HEAD~99" in this repository.');
  refuse('0123456789abcdef0123456789abcdef01234567', 'FD-001: commit 0123456789abcdef0123456789abcdef01234567 is not on this branch.');
  refuse(undefined, 'FD-001: git knows no commit "(none)" in this repository.');
  for (const name of ['HEAD~1', 'the-fix', fix.slice(0, 8), fix]) {
    findings.close(ctx, id, { end: 'fixed', commit: name, test: 'T' });
    assert.strictEqual(store.lastEvent(ctx, 'finding.closed').data.commit, repo.git(['rev-parse', fix]).trim(), name);
  }
});

test('findings: fixed needs green', (t) => {
  const { repo, ctx, passed } = setup(t);
  startRound(ctx, 1);
  findings.report(ctx, { lens: 'all', count: 2 });
  const major = findings.add(ctx, good()).id;
  const other = findings.add(ctx, good({ title: 'Second fault', severity: 'blocker' })).id;
  const small = findings.add(ctx, good({ title: 'Small fault', severity: 'minor' })).id;
  fixed(ctx, repo, major, 'RefundTests.AC_004_2', null);
  findings.close(ctx, other, { end: 'fixed', commit: repo.git(['rev-parse', 'HEAD']), noTest: 'a config value, no code path' });
  findings.close(ctx, small, { end: 'fixed', commit: repo.git(['rev-parse', 'HEAD']) });
  green(ctx);
  assert.deepStrictEqual(findings.list(ctx).map((f) => [f.id, f.end, f.open]), [['FD-001', 'fixed', true], ['FD-002', 'fixed', false], ['FD-003', 'fixed', false]]);
  assert.deepStrictEqual(findings.open(ctx).map((f) => f.id), ['FD-001']);
  let state = findings.roundState(ctx);
  assert.deepStrictEqual(state.open, { blocker: 0, major: 1, minor: 0 });
  assert.strictEqual(state.decision, 'CONTINUE');
  passed.add('RefundTests.AC_004_2');
  state = findings.roundState(ctx);
  assert.deepStrictEqual(state.open, { blocker: 0, major: 0, minor: 0 });
  assert.deepStrictEqual([state.decision, state.next], ['CONTINUE', 'forgectl review-check pack --scope branch'], 'new valid majors: the next round reviews the fixes (C14)');
  startRound(ctx, 2);
  findings.report(ctx, { lens: 'all', count: 0 });
  assert.strictEqual(findings.roundState(ctx).decision, 'READY');

  delete findings.deps.evidence;
  findings.deps.evidence = null;
  assert.strictEqual(findings.list(ctx)[0].open, false, 'without the evidence module a fresh green run counts');
  repo.write('src/Refund.cs', CODE + 'changed\n');
  repo.commit('code moves');
  ctx.reload();
  assert.strictEqual(findings.list(ctx)[0].open, true, 'without the evidence module a stale run does not count');
});

test('findings: stop rule', async (t) => {
  await t.test('rule 1: no round, or a planned lens has not reported: NONE', (t1) => {
    const { ctx } = setup(t1);
    let state = findings.roundState(ctx);
    assert.deepStrictEqual([state.decision, state.round, state.max], ['NONE', 0, 3]);
    startRound(ctx, 1, { lenses: ['correctness+tests', 'security+design', 'maintainability'] });
    green(ctx);
    findings.report(ctx, { lens: 'correctness+tests', count: 0 });
    findings.report(ctx, { lens: 'maintainability', count: 0, practices: [{ id: 'P-timeout', status: 'ok', file: 'src/Refund.cs', line: 3 }] });
    state = findings.roundState(ctx);
    assert.strictEqual(state.decision, 'NONE');
    assert.deepStrictEqual(state.lensesMissing, ['security+design']);
    findings.report(ctx, { lens: 'security+design', count: 0 });
    assert.strictEqual(findings.roundState(ctx).decision, 'READY');
  });

  await t.test('rule 2: nothing open and fresh evidence: READY', (t1) => {
    const { ctx } = setup(t1);
    startRound(ctx, 1);
    findings.report(ctx, { lens: 'all', count: 1 });
    findings.add(ctx, good({ severity: 'minor' }));
    green(ctx);
    const state = findings.roundState(ctx);
    assert.deepStrictEqual([state.decision, state.evidence, state.round], ['READY', 'fresh', 1]);
    assert.deepStrictEqual(state.open, { blocker: 0, major: 0, minor: 1 });
    assert.deepStrictEqual(state.fresh, { blocker: 0, major: 0, minor: 1 });
    const seq = findings.recordRound(ctx, state).seq;
    const data = store.lastEvent(ctx, 'review.checked').data;
    assert.ok(seq > 0);
    assert.deepStrictEqual([data.decision, data.status, data.ok, data.round, data.scope], ['READY', 'pass', true, 1, 'branch']);
  });

  await t.test('rule 3: nothing open, evidence none or stale: CONTINUE with verify', (t1) => {
    const { repo, ctx } = setup(t1);
    startRound(ctx, 1);
    findings.report(ctx, { lens: 'all', count: 0 });
    let state = findings.roundState(ctx);
    assert.deepStrictEqual([state.decision, state.evidence, state.next], ['CONTINUE', 'none', 'forgectl verify --final']);
    green(ctx);
    assert.strictEqual(findings.roundState(ctx).decision, 'READY');
    repo.write('src/Refund.cs', CODE + 'more\n');
    repo.commit('fix');
    ctx.reload();
    state = findings.roundState(ctx);
    assert.deepStrictEqual([state.decision, state.evidence, state.next], ['CONTINUE', 'stale', 'forgectl verify --final']);
    ctx.append('verify.recorded', { scope: 'final', verdict: 'red', ok: false, tree: ctx.live.tree() });
    ctx.reload();
    assert.deepStrictEqual([findings.roundState(ctx).decision, findings.roundState(ctx).evidence], ['CONTINUE', 'red'], 'red evidence is never READY');
  });

  await t.test('rule 4: the round limit: ASK; one more round with review.extended', (t1) => {
    const { ctx } = setup(t1);
    green(ctx);
    recordDecision(ctx, 'D-031');
    for (const round of [1, 2, 3]) {
      startRound(ctx, round);
      findings.report(ctx, { lens: 'all', count: 4 - round });
      for (let k = round; k <= 3; k += 1) findings.add(ctx, good({ title: `Fault ${k} of round ${round}` }));
      const state = findings.roundState(ctx);
      assert.strictEqual(state.decision, round === 3 ? 'ASK' : 'CONTINUE', 'round ' + round);
      findings.recordRound(ctx, state);
      for (const f of findings.list(ctx, { open: true })) {
        if (round < 3) findings.close(ctx, f.id, { end: 'accepted', decision: 'D-031' });
      }
    }
    assert.deepStrictEqual([findings.roundState(ctx).round, findings.roundState(ctx).max], [3, 3]);
    findings.extend(ctx, 'D-031');
    const state = findings.roundState(ctx);
    assert.deepStrictEqual([state.max, state.decision], [4, 'CONTINUE']);
  });

  await t.test('rule 2a: a new valid major keeps the branch loop open below the limit; milestone scope and the last round do not wait', (t1) => {
    const { repo, ctx, passed } = setup(t1, { tier: 'S' });
    startRound(ctx, 1);
    findings.report(ctx, { lens: 'all', count: 1 });
    fixed(ctx, repo, findings.add(ctx, good()).id, 'RefundTests.AC_004_2', passed);
    green(ctx);
    assert.deepStrictEqual([findings.roundState(ctx).decision, findings.roundState(ctx).max], ['CONTINUE', 2]);
    startRound(ctx, 2);
    findings.report(ctx, { lens: 'all', count: 1 });
    fixed(ctx, repo, findings.add(ctx, good({ title: 'Other fault', line: 4 })).id, 'RefundTests.Other', passed);
    green(ctx);
    assert.strictEqual(findings.roundState(ctx).decision, 'READY', 'round 2 of 2: no third round');
    startRound(ctx, 1, { scope: 'milestone', milestone: 1 });
    findings.report(ctx, { lens: 'all', count: 1 });
    fixed(ctx, repo, findings.add(ctx, good({ title: 'Milestone fault', line: 5 })).id, 'RefundTests.M1', passed);
    green(ctx, { scope: 'milestone', milestone: 1 });
    assert.strictEqual(findings.roundState(ctx, { scope: 'milestone', milestone: 1 }).decision, 'READY', 'milestone review: one reviewer, no second round');
  });

  await t.test('rule 5: round 2 or later without progress: ASK', (t1) => {
    const { ctx } = setup(t1, { depth: 'deep' });
    green(ctx);
    startRound(ctx, 1);
    findings.report(ctx, { lens: 'all', count: 1 });
    findings.add(ctx, good());
    findings.recordRound(ctx, findings.roundState(ctx));
    startRound(ctx, 2);
    findings.report(ctx, { lens: 'all', count: 0 });
    const state = findings.roundState(ctx);
    assert.deepStrictEqual([state.round, state.max, state.decision], [2, 5, 'ASK']);
  });

  await t.test('rule 6: progress below the limit: CONTINUE', (t1) => {
    const { ctx } = setup(t1, { depth: 'deep' });
    green(ctx);
    startRound(ctx, 1);
    findings.report(ctx, { lens: 'all', count: 2 });
    findings.add(ctx, good());
    const second = findings.add(ctx, good({ title: 'Second fault' })).id;
    findings.recordRound(ctx, findings.roundState(ctx));
    recordDecision(ctx, 'D-031');
    findings.close(ctx, second, { end: 'accepted', decision: 'D-031' });
    startRound(ctx, 2);
    findings.report(ctx, { lens: 'all', count: 0 });
    const state = findings.roundState(ctx);
    assert.deepStrictEqual([state.round, state.decision, state.next], [2, 'CONTINUE', null]);
    assert.deepStrictEqual(state.open, { blocker: 0, major: 1, minor: 0 });
  });
});

test('findings: milestone and fix scopes have their own rounds and evidence', (t) => {
  const { ctx } = setup(t);
  startRound(ctx, 1, { scope: 'milestone', milestone: 2 });
  findings.report(ctx, { lens: 'all', count: 1, practices: [{ id: 'P-input', status: 'na', reason: 'no input' }] });
  findings.add(ctx, good());
  assert.deepStrictEqual(findings.open(ctx, { scope: 'milestone', milestone: 2 }).map((f) => f.id), ['FD-001']);
  assert.deepStrictEqual(findings.open(ctx, { scope: 'milestone', milestone: 1 }), []);
  let state = findings.roundState(ctx, { scope: 'milestone', milestone: 2 });
  assert.deepStrictEqual([state.round, state.max, state.decision], [1, 2, 'CONTINUE']);
  assert.strictEqual(findings.roundState(ctx, { scope: 'milestone', milestone: 1 }).decision, 'NONE');
  assert.strictEqual(findings.roundState(ctx).decision, 'NONE', 'the branch scope has no round yet');
  recordDecision(ctx, 'D-031');
  findings.close(ctx, 'FD-001', { end: 'accepted', decision: 'D-031' });
  state = findings.roundState(ctx, { scope: 'milestone', milestone: 2 });
  assert.deepStrictEqual([state.decision, state.next], ['CONTINUE', 'forgectl verify --milestone M2']);
  green(ctx, { scope: 'milestone', milestone: 2 });
  assert.strictEqual(findings.roundState(ctx, { scope: 'milestone', milestone: 2 }).decision, 'READY');
  assert.deepStrictEqual(findings.practices(ctx, { scope: 'milestone', milestone: 2 }), [{ id: 'P-input', status: 'na', file: null, line: null, reason: 'no input' }]);
  assert.deepStrictEqual(findings.practices(ctx, { scope: 'branch' }), []);

  ctx.append('fix.opened', { n: 1, kind: 'comments', ref: 'PR 1', tree: ctx.live.tree() });
  const human = findings.add(ctx, good({ title: 'Please rename', file: null, line: null, refs: [] }), { source: 'human' });
  assert.deepStrictEqual(findings.list(ctx, { fix: 1 }).map((f) => [f.id, f.scope]), [[human.id, 'fix']]);
  assert.deepStrictEqual([findings.roundState(ctx, { scope: 'fix' }).decision, findings.roundState(ctx, { scope: 'fix' }).max], ['NONE', 2]);
});

test('findings: practices keeps the newest row per practice', (t) => {
  const { ctx } = setup(t);
  startRound(ctx, 1);
  findings.report(ctx, { lens: 'maintainability', count: 0, practices: [{ id: 'P-input', status: 'finding' }, { id: 'P-timeout', status: 'ok', file: 'src/Refund.cs', line: 3 }] });
  startRound(ctx, 2);
  findings.report(ctx, { lens: 'all', count: 0, practices: [{ id: 'P-input', status: 'ok', file: 'src/Refund.cs', line: 1 }] });
  assert.deepStrictEqual(findings.practices(ctx), [
    { id: 'P-input', status: 'ok', file: 'src/Refund.cs', line: 1, reason: null },
    { id: 'P-timeout', status: 'ok', file: 'src/Refund.cs', line: 3, reason: null },
  ]);
  const reported = store.lastEvent(ctx, 'review.reported').data;
  assert.deepStrictEqual(Object.keys(reported), ['round', 'scope', 'milestone', 'lens', 'count', 'rejected', 'practices']);
});

test('findings: maxRounds and practice ids', (t) => {
  const { ctx } = setup(t);
  const max = (tier, depth, scope) => findings.maxRounds({ tier, depth, scope });
  assert.deepStrictEqual([max('S', 'standard', 'branch'), max('M', 'standard', 'branch'), max('L', 'standard', 'branch'), max('M', 'deep', 'branch'), max('L', 'deep', 'branch')], [2, 3, 3, 5, 5]);
  assert.deepStrictEqual([max('L', 'deep', 'milestone'), max('M', 'standard', 'fix')], [2, 2]);
  assert.strictEqual(findings.practiceIds(ctx).length, 9);
  findings.deps.quality = { practices: () => [{ id: 'P-one', text: 'x' }] };
  assert.deepStrictEqual(findings.practiceIds(ctx), ['P-one']);
  assert.deepStrictEqual(findings.validate(good({ refs: ['P-timeout'] }), ctx), ['finding 1: P-timeout is not in the documents of this feature and is no practice ID.']);
  assert.ok(fs.existsSync(ctx.feature.dir));
});

test('guide review: a missing-test finding gets an enabling card; tier S decisions go to spec.md', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'guides', 'review.md'), 'utf8');
  assert.match(text, /A card with `covers: FD-nnn` needs one failing test\. A finding "missing test" on code that works: a card with `enabling: T-nnn` \(the task that built the code\) and no `covers`\./);
  assert.match(text, /a decision `D-nnn`: tiers M and L in `decisions\.md`, tier S in the part "Decisions" of `spec\.md`/);
});
