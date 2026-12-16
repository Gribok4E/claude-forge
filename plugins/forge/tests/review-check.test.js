'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, envFor, isolateGit, recordDecision } = require('./helpers/store');
const store = require('../scripts/lib/store');
const findings = require('../scripts/lib/findings');
const command = require('../scripts/commands/review-check');

isolateGit();

const ROOT = path.join(__dirname, '..');
const SPEC = '# Spec\n\n- AC-004.2 a refund above the paid amount is rejected\n- BR-012 total refund <= captured\n';
const CODE = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
const NO_FEATURE = 'review-check: this branch has no forge feature. Findings are not recorded.';
const NO_ROUND = 'review-check: no open round. Run forgectl review-check pack first.';

function setup(t, options) {
  const opts = Object.assign({ tier: 'M', depth: 'standard', arm: true }, options);
  const repo = makeRepo({ files: { 'src/Refund.cs': CODE, 'docs/feat/spec.md': SPEC, 'docs/feat/decisions.md': '## Log\n\n- D-031 rule decided 2026-12-01 round-1\n  Q: What now? A: one more round\n  picked: other; by: user\n- D-032 rule decided 2026-12-01 round-1\n  Q: What now? A: defer FD-001\n  picked: other; by: user\n', 'docs/domain.md': '- BR-099\n' } });
  const env = envFor(repo, { HOME: path.join(repo.root, 'home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'home', '.claude') });
  repo.git(['checkout', '-q', '-b', 'feature/x']);
  const ctx = opts.arm ? armFixture(repo, { tier: opts.tier, depth: opts.depth, ctx: { env } }) : ctxFor(repo, { env });
  repo.write('src/Refund.cs', CODE + 'line 6\n');
  repo.commit('feat: refund');
  const passed = new Set();
  findings.deps.quality = null;
  findings.deps.evidence = { testPassed: (c, name) => passed.has(name) };
  t.after(() => {
    for (const key of Object.keys(findings.deps)) delete findings.deps[key];
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
    repo.cleanup();
  });
  const inbox = path.join(repo.root, 'inbox');
  fs.mkdirSync(inbox);
  let files = 0;
  const api = { repo, ctx, env, passed };
  api.call = async (...argv) => {
    const lines = [];
    const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter((line) => line !== '')); return true; } };
    const cli = ctxFor(repo, { env, stream, origin: 'cli', command: 'review-check', maxLines: command.maxLines || 40 });
    try {
      const code = await command.run(cli, argv);
      cli.out.finish();
      return { code, message: null, lines, text: lines.join('\n') };
    } catch (err) {
      if (!Number.isInteger(err.exit)) throw err;
      return { code: err.exit, message: err.message, lines, text: lines.join('\n') };
    }
  };
  api.file = (data) => {
    files += 1;
    const file = path.join(inbox, `answer ${files}.json`);
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
    return file;
  };
  api.events = (type) => store.events(ctx, { type });
  api.green = () => ctx.append('verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: ctx.live.tree() });
  api.practices = () => findings.practiceIds(ctx).map((id) => ({ id, status: 'na', reason: 'not touched' }));
  return api;
}

function good(extra) {
  return Object.assign({
    severity: 'major', lens: 'security', title: 'Refund total is not compared with the captured amount', file: 'src/Refund.cs', line: 3,
    refs: ['AC-004.2', 'BR-012'], evidence: 'Line 3 adds the amount and never reads the captured value.', failing: 'refund 120 on a payment of 100 returns 200',
  }, extra);
}

/** Add an answer for every lens of the open round. */
async function reportRound(s, findingsOf) {
  const started = store.lastEvent(s.ctx, 'review.started');
  s.ctx.append('agent.stopped', { role: 'reviewer', task: null, status: 'ok', blocked: false });
  for (const lens of started.data.lenses) {
    const result = await s.call('add', s.file({ lens, findings: (findingsOf && findingsOf[lens]) || [], practices: s.practices() }));
    assert.strictEqual(result.code, 0, result.text);
  }
}

test('review-check: usage errors exit 2', async (t) => {
  const s = setup(t);
  assert.strictEqual((await s.call()).code, 2);
  assert.strictEqual((await s.call('explode')).code, 2);
  assert.strictEqual((await s.call('pack', '--scope', 'everything')).code, 2);
  assert.strictEqual((await s.call('pack', '--nosuch')).code, 2);
  assert.strictEqual((await s.call('add')).code, 2);
  assert.strictEqual((await s.call('close', 'FD-001')).code, 2);
  assert.strictEqual((await s.call('close', 'FD-001', '--fixed', 'abc', '--rejected', 'no')).code, 2);
  assert.strictEqual((await s.call('close', 'seven', '--rejected', 'no')).code, 2);
  assert.strictEqual((await s.call('list', '--round', 'two')).code, 2);
  assert.strictEqual(s.events(['review.started', 'finding.added']).length, 0);
});

test('review-check: pack prints the agents, their brief commands and paths outside the repo', async (t) => {
  const s = setup(t);
  const result = await s.call('pack', '--scope', 'branch');
  assert.strictEqual(result.code, 0);
  assert.match(result.lines[0], /^review round 1 \(max 3\), scope branch, range [0-9a-f]{7,}\.\.[0-9a-f]{7,} \(1 code lines, 1 files\)$/);
  assert.strictEqual(result.lines[1], 'you run each brief command; then start all agents in one message, each with its printed "brief: <path>" prompt:');
  assert.ok(!result.text.includes('runs its brief command'), 'a subagent may not run forgectl brief: the main session runs it');
  const guide = fs.readFileSync(path.join(ROOT, 'guides', 'review.md'), 'utf8');
  assert.ok(!guide.includes('Each one runs its brief command first'), 'the guide does not tell the agents to run forgectl brief');
  assert.ok(guide.includes('Run each printed `forgectl brief ...` command yourself'));
  const agents = result.lines.filter((line) => line.startsWith('  forge:reviewer  forgectl brief reviewer --part '));
  assert.strictEqual(agents.length, 3);
  for (const line of agents) assert.ok(line.includes('-> write the answer to ' + s.ctx.tempRoot + path.sep), line);
  assert.strictEqual(result.lines[result.lines.length - 1], 'next: write each JSON answer to its path; forgectl review-check add <path>');
  const again = await s.call('pack', '--scope', 'branch');
  assert.strictEqual(again.code, 1);
  assert.strictEqual(again.message, 'review-check: round 1 is open, lens correctness+tests has not reported.');
  assert.strictEqual(s.events('review.started').length, 1);
});

test('review-check: add records valid findings, refuses bad ones with the exact line and exits 1', async (t) => {
  const s = setup(t, { tier: 'S' });
  const none = await s.call('add', s.file({ lens: 'all', findings: [] }));
  assert.strictEqual(none.code, 1);
  assert.strictEqual(none.message, NO_ROUND);
  await s.call('pack', '--scope', 'branch');
  const mixed = await s.call('add', s.file({
    lens: 'all',
    findings: [good(), good({ title: 'No line', line: undefined }), good({ title: 'Thin', evidence: 'short' }), good({ title: 'Bad id', refs: ['AC-999.9'] }), good({ title: 'Loud', severity: 'critical' })],
    practices: s.practices(),
  }));
  assert.strictEqual(mixed.code, 1);
  assert.ok(mixed.lines.includes('finding 2: no file:line. Give "file" and "line" of a file that exists at HEAD.'));
  assert.ok(mixed.lines.includes('finding 3: "evidence" is empty or shorter than 20 characters.'));
  assert.ok(mixed.lines.includes('finding 4: AC-999.9 is not in the documents of this feature and is no practice ID.'));
  assert.ok(mixed.lines.includes('finding 5: severity must be blocker, major or minor.'));
  assert.ok(mixed.lines.includes('recorded 1 new findings, rejected 4 (source review)'));
  assert.ok(mixed.lines.some((line) => line.startsWith('  FD-001 major src/Refund.cs:3 AC-004.2,BR-012 ')));
  assert.ok(mixed.lines.includes('rejected items: send them back to the same reviewer once. Do not repair them yourself.'));
  assert.strictEqual(mixed.lines[mixed.lines.length - 1], 'next: send the rejected items back, then forgectl review-check add <path> with the repaired answer. The lens counts as reported only then.');
  assert.strictEqual(s.events('finding.added').length, 1);
  const reported = s.events('review.reported');
  assert.strictEqual(reported.length, 1);
  assert.deepStrictEqual([reported[0].data.lens, reported[0].data.count, reported[0].data.rejected], ['all', 1, 4]);
  const same = await s.call('add', '--from', s.file({ lens: 'all', findings: [good()], practices: s.practices() }));
  assert.strictEqual(same.code, 0);
  assert.ok(same.lines.includes('finding 1: same as FD-001 (still open). Not recorded again.'));
  assert.strictEqual(s.events('finding.added').length, 1);
});

test('review-check: add refuses a file that is no JSON, has no list or does not exist', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  const prose = await s.call('add', s.file('Here is my review:\n```json\n{}\n```\n'));
  assert.strictEqual(prose.code, 1);
  assert.match(prose.message, /is not a JSON object/);
  assert.match((await s.call('add', s.file({ lens: 'all' }))).message, /has no "findings" list/);
  assert.match((await s.call('add', path.join(s.repo.root, 'missing.json'))).message, /cannot read/);
  assert.strictEqual((await s.call('add', s.file({ findings: [] }), '--source', 'rumour')).code, 2);
  const bom = await s.call('add', s.file('﻿' + JSON.stringify({ lens: 'all', findings: [], practices: s.practices() })));
  assert.strictEqual(bom.code, 0, bom.text);
  assert.strictEqual(s.events('review.reported').length, 1);
});

test('review-check: practice rows are checked in round 1 of scope branch', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  const rows = s.practices();
  rows[0] = { id: rows[0].id, status: 'ok' };
  rows[1] = { id: rows[1].id, status: 'na' };
  rows[2] = { id: rows[2].id, status: 'finding' };
  const missing = rows.pop();
  const result = await s.call('add', s.file({ lens: 'all', findings: [], practices: rows }));
  assert.strictEqual(result.code, 1);
  assert.ok(result.lines.includes(`practice ${rows[0].id}: "ok" needs file and line.`));
  assert.ok(result.lines.includes(`practice ${rows[1].id}: "na" needs a reason.`));
  assert.ok(result.lines.includes(`practice ${rows[2].id}: "finding" needs a finding that cites it.`));
  assert.ok(result.lines.includes(`practice ${missing.id} is missing.`));
  assert.ok(result.lines.some((line) => line.includes('4 practice rows to repair')));
  const fixedRows = s.practices();
  const ok = await s.call('add', s.file({ lens: 'all', findings: [], practices: fixedRows }));
  assert.strictEqual(ok.code, 0, ok.text);
  assert.strictEqual(findings.practices(s.ctx).length, fixedRows.length);
});

test('review-check: more than 10 findings in one lens file keeps the 10 most severe', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  const list = [];
  for (let n = 0; n < 12; n += 1) list.push(good({ title: `Finding number ${n}`, severity: n === 11 ? 'blocker' : n < 3 ? 'minor' : 'major' }));
  const result = await s.call('add', s.file({ lens: 'all', findings: list, practices: s.practices() }));
  assert.strictEqual(result.code, 0, result.text);
  assert.ok(result.lines.includes('dropped 2 findings above the limit of 10 per lens.'));
  const added = s.events('finding.added').map((event) => event.data);
  assert.strictEqual(added.length, 10);
  assert.strictEqual(added.filter((item) => item.severity === 'blocker').length, 1);
  assert.strictEqual(added.filter((item) => item.severity === 'minor').length, 1);
});

test('review-check: the whole loop: verdict, close, round CONTINUE, then READY', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'branch');
  const lensFile = { 'security+design': [good(), good({ title: 'Second claim', line: 4 }), good({ title: 'Small thing', severity: 'minor', line: 5 })] };
  const early = await s.call('round');
  assert.strictEqual(early.code, 1);
  assert.strictEqual(early.message, 'review-check: round 1 is open, lens correctness+tests has not reported.');
  await reportRound(s, lensFile);
  const listed = await s.call('list', '--open');
  assert.strictEqual(listed.lines[0], 'findings: 3 open');
  assert.ok(listed.lines[1].startsWith('  FD-001 major src/Refund.cs:3 '));

  const noProof = await s.call('verdict', s.file({ verdicts: [{ id: 'FD-001', verdict: 'confirmed' }, { id: 'FD-002', verdict: 'refuted', note: 'it is fine' }, { id: 'FD-077', verdict: 'unclear' }] }));
  assert.strictEqual(noProof.code, 1);
  assert.ok(noProof.lines.includes('FD-001: confirmed needs "proof": "test" with "test", or "trace" with a second file:line in "note".'));
  assert.ok(noProof.lines.includes('FD-002: refuted needs a file:line in "note".'));
  assert.ok(noProof.lines.includes('FD-077 is not a finding of this feature.'));
  assert.strictEqual(s.events('finding.judged').length, 0);

  const early2 = await s.call('close', 'FD-002', '--rejected', 'not a real problem');
  assert.strictEqual(early2.code, 1);
  assert.strictEqual(early2.message, 'FD-002: a major finding is closed as rejected only after a verifier refuted it, or with --accepted <D-nnn>.');

  s.ctx.append('brief.written', { id: 'reviewer-refute-1', role: 'reviewer', agent: 'forge:reviewer', lines: 1, hash: 'h', base: null, refute: ['FD-001', 'FD-002'] });
  const verdicts = await s.call('verdict', s.file({ verdicts: [
    { id: 'FD-001', verdict: 'confirmed', proof: 'test', test: 'RefundTests.AC_004_2', note: 'expected 400, got 200' },
    { id: 'FD-002', verdict: 'refuted', note: 'src/Refund.cs:2 already checks it' },
  ] }));
  assert.strictEqual(verdicts.code, 0, verdicts.text);
  assert.strictEqual(verdicts.lines[0], 'verdicts: 1 confirmed, 1 refuted, 0 unclear, 0 rejected');

  assert.strictEqual((await s.call('close', 'FD-002', '--rejected', 'src/Refund.cs:2', 'already', 'checks', 'it')).code, 0);
  assert.strictEqual(s.events('finding.closed')[0].data.reason, 'src/Refund.cs:2 already checks it');
  assert.strictEqual((await s.call('close', 'FD-003', '--rejected', 'style only')).code, 0, 'the main thread may close a minor');

  const open = await s.call('round');
  assert.strictEqual(open.code, 1);
  assert.strictEqual(open.lines[0], 'round 1 of 3: new 0 blocker, 2 major, 1 minor; open 0 blocker, 1 major');
  assert.strictEqual(open.lines[1], 'final verify for this tree: missing');
  assert.strictEqual(open.lines[2], 'decision: CONTINUE');
  assert.strictEqual(open.lines[3], 'next: fix FD-001 with a task card (forgectl task start <T>), then forgectl verify --final, then forgectl review-check pack --scope branch');

  s.repo.write('src/Refund.cs', CODE + 'line 6 fixed\n');
  const sha = s.repo.commit('fix: FD-001');
  const noTest = await s.call('close', 'FD-001', '--fixed', sha);
  assert.strictEqual(noTest.message, 'FD-001: name the test that proves the fix (--test), or give --no-test "<reason>" (it is listed under Weakened).');
  const offBranch = await s.call('close', 'FD-001', '--fixed', '0123456789abcdef0123456789abcdef01234567', '--test', 'RefundTests.AC_004_2');
  assert.strictEqual(offBranch.message, 'FD-001: commit 0123456789abcdef0123456789abcdef01234567 is not on this branch.');
  const closed = await s.call('close', 'FD-001', '--fixed', sha, '--test', 'RefundTests.AC_004_2');
  assert.strictEqual(closed.code, 0);
  assert.ok(closed.lines[0].includes('counts as open until its test is passed'));

  s.green();
  const notProven = await s.call('round');
  assert.strictEqual(notProven.code, 1, 'a fixed major whose test is not green keeps the loop open');
  assert.strictEqual(notProven.lines[2], 'decision: CONTINUE');
  assert.strictEqual(notProven.lines[3], 'next: FD-001: test "RefundTests.AC_004_2" was not green in this verify. Wrong name: close again with the exact name or --no-test "<reason>". Red test: fix it, then forgectl verify --final');

  s.passed.add('RefundTests.AC_004_2');
  const again = await s.call('round');
  assert.strictEqual(again.code, 1, 'a round with a new valid major is not READY: its fix is reviewed in the next round (C14)');
  assert.strictEqual(again.lines[0], 'round 1 of 3: new 0 blocker, 2 major, 1 minor; open 0 blocker, 0 major');
  assert.strictEqual(again.lines[1], 'final verify for this tree: fresh');
  assert.strictEqual(again.lines[2], 'decision: CONTINUE');
  assert.strictEqual(again.lines[3], 'next: the fixes of this round need one more round on the new diff: forgectl review-check pack --scope branch');

  assert.strictEqual((await s.call('pack', '--scope', 'branch')).code, 0);
  await reportRound(s, {});
  const ready = await s.call('round');
  assert.strictEqual(ready.code, 0, ready.text);
  assert.strictEqual(ready.lines[0], 'round 2 of 3: new 0 blocker, 0 major, 0 minor; open 0 blocker, 0 major');
  assert.strictEqual(ready.lines[1], 'final verify for this tree: fresh');
  assert.strictEqual(ready.lines[2], 'decision: READY');
  const checked = s.events('review.checked');
  assert.deepStrictEqual(checked.map((event) => event.data.decision), ['CONTINUE', 'CONTINUE', 'CONTINUE', 'READY']);
  assert.strictEqual(checked[3].data.status, 'pass');
  assert.strictEqual(checked[3].data.ok, true);
  assert.strictEqual((await s.call('list')).lines[0], 'findings: 3');
});

test('review-check: no open blocker or major but no fresh verify is CONTINUE, never READY', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  await reportRound(s);
  const result = await s.call('round');
  assert.strictEqual(result.code, 1);
  assert.strictEqual(result.lines[2], 'decision: CONTINUE');
  assert.strictEqual(result.lines[3], 'next: forgectl verify --final, then forgectl review-check round');
});

test('review-check: rounds: the 4th pack at standard depth is refused; --more D-nnn allows one', async (t) => {
  const s = setup(t);
  for (let n = 1; n <= 3; n += 1) {
    const packed = await s.call('pack', '--scope', 'branch');
    assert.strictEqual(packed.code, 0, packed.text);
    assert.ok(packed.lines[0].startsWith(`review round ${n} (max 3)`));
    await reportRound(s, n === 1 ? { 'security+design': [good()] } : null);
    if (n > 1) assert.ok(packed.lines.includes('open findings to re-check: FD-001'));
  }
  const fourth = await s.call('pack', '--scope', 'branch');
  assert.strictEqual(fourth.code, 1);
  assert.strictEqual(fourth.message, 'review-check: round limit 3 reached. Run forgectl review-check round.');
  const ask = await s.call('round');
  assert.strictEqual(ask.code, 1);
  assert.strictEqual(ask.lines[2], 'decision: ASK');
  assert.ok(ask.lines[3].startsWith('next: stop and ask the user about FD-001'));
  const bad = await s.call('round', '--more', 'D-999');
  assert.strictEqual(bad.code, 1);
  assert.strictEqual(bad.message, 'D-999 is not an answered decision in decisions.md.');
  assert.match((await s.call('round', '--more', 'D-031')).message, /^D-031 is not recorded by the user\. .*: \/forge:approve D-031 [0-9a-f]{6}$/);
  recordDecision(s.ctx, 'D-031');
  const more = await s.call('round', '--more', 'D-031');
  assert.strictEqual(more.lines[0], 'one more round granted by D-031');
  assert.ok(more.lines[1].startsWith('round 3 of 4:'));
  assert.deepStrictEqual(s.events('review.extended').map((event) => event.data), [{ decision: 'D-031' }]);
  const allowed = await s.call('pack', '--scope', 'branch');
  assert.strictEqual(allowed.code, 0, allowed.message);
  assert.ok(allowed.lines[0].startsWith('review round 4 (max 4)'));
  await reportRound(s);
  assert.strictEqual((await s.call('pack', '--scope', 'branch')).message, 'review-check: round limit 4 reached. Run forgectl review-check round.');
});

test('review-check: a finding reported again after it was closed is a duplicate and is not reopened', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  await reportRound(s, { all: [good({ severity: 'minor' })] });
  await s.call('close', 'FD-001', '--rejected', 'not true');
  await s.call('pack', '--scope', 'branch');
  const again = await s.call('add', s.file({ lens: 'all', findings: [good({ severity: 'minor' })] }));
  assert.strictEqual(again.code, 0, again.text);
  assert.ok(again.lines.includes('finding 1: same as FD-001 (closed: refuted). Not reopened.'));
  assert.strictEqual(findings.list(s.ctx, { open: true }).length, 0);
});

test('review-check: depth deep: pack names the workflow and add takes its result file', async (t) => {
  const s = setup(t, { depth: 'deep' });
  const packed = await s.call('pack', '--scope', 'branch');
  assert.strictEqual(packed.code, 0);
  assert.ok(packed.lines[0].startsWith('review round 1 (max 5)'));
  assert.ok(packed.lines[2].startsWith('  forgectl deep start review   -> write its result file to '));
  const result = await s.call('add', s.file({
    round: 1,
    findings: [
      { lens: 'security', severity: 'major', file: 'src/Refund.cs', line: 3, ids: ['BR-012'], claim: 'Refund total is not compared', evidence: 'Line 3 adds the amount and never reads the captured value.', verdict: 'confirmed', note: 'src/Refund.cs:4 uses the wrong total' },
      { lens: 'tests', severity: 'minor', file: 'src/Refund.cs', line: 2, ids: ['AC-004.2'], claim: 'No test for the edge', evidence: 'There is no test that sends an amount above the paid one.', verdict: 'unverified' },
    ],
    counts: { major: 1, minor: 1 },
  }));
  assert.strictEqual(result.code, 0, result.text);
  const added = s.events('finding.added').map((event) => event.data);
  assert.deepStrictEqual(added.map((item) => [item.title, item.refs, item.lens]), [['Refund total is not compared', ['BR-012'], 'security'], ['No test for the edge', ['AC-004.2'], 'tests']]);
  const judged = s.events('finding.judged').map((event) => event.data);
  assert.deepStrictEqual(judged.map((item) => [item.id, item.verdict, item.proof]), [['FD-001', 'confirmed', 'trace']]);
  assert.strictEqual(s.events('review.reported')[0].data.lens, 'deep');
  assert.strictEqual((await s.call('round')).lines[2], 'decision: CONTINUE');
});

test('review-check: add takes the result file of the deep attack run (actor, ab, steps)', async (t) => {
  const s = setup(t, { depth: 'deep' });
  s.repo.write('tests/attack/a1-refund.test.js', 'test\n');
  s.repo.write('docs/feat/spec.md', SPEC + '- AB-003 a customer replays a refund\n');
  s.repo.commit('test: attack test');
  const data = {
    mode: 'final',
    findings: [
      { actor: 'a1', ab: 'AB-003', title: 'A refund can be replayed', steps: ['POST /refunds with the same key', 'send it again'], test: 'tests/attack/a1-refund.test.js', severity: 'blocker', verdict: 'confirmed' },
      { actor: 'a2', ab: 'rate limit', title: 'No limit on refund calls', steps: ['call POST /refunds 500 times in one minute'], severity: 'major', verdict: 'refuted' },
      { actor: 'a2', ab: 'AB-003', title: 'A test that is not committed', steps: ['open the page', 'send the form twice'], test: 'tests/attack/a2-new.test.js', severity: 'minor', verdict: 'unverified' },
    ],
    incomplete: false,
  };
  const checked = require('../scripts/lib/deep').checkResult('attack', data);
  assert.deepStrictEqual(checked.errors || [], [], 'the input has the shape that the deep run stores');
  data.findings.push({ error: 'no answer of the attacker for actor a3' });
  const result = await s.call('add', s.file(data), '--source', 'attack');
  assert.strictEqual(result.code, 1, 'a run without a result is a rejected item: ' + result.text);
  assert.ok(result.lines.includes('finding 4: the run gave no result: no answer of the attacker for actor a3'), result.text);
  assert.ok(result.lines.includes('recorded 3 new findings, rejected 1 (source attack)'), result.text);
  assert.ok(result.lines.includes('attack pass not recorded: 0 rejected, 1 without a result. Repair the file and add it again.'), result.text);
  const added = s.events('finding.added').map((event) => event.data);
  assert.deepStrictEqual(added.map((item) => [item.source, item.severity, item.file, item.line, item.refs]), [
    ['attack', 'blocker', 'tests/attack/a1-refund.test.js', 1, ['AB-003']],
    ['attack', 'major', null, null, []],
    ['attack', 'minor', null, null, ['AB-003']],
  ]);
  assert.strictEqual(added[0].evidence, 'actor a1; steps: POST /refunds with the same key | send it again');
  assert.strictEqual(added[1].evidence, 'actor a2; category rate limit; steps: call POST /refunds 500 times in one minute');
  assert.strictEqual(added[2].failing, 'attack test, not committed: tests/attack/a2-new.test.js');
  const judged = s.events('finding.judged').map((event) => event.data);
  assert.deepStrictEqual(judged.map((item) => [item.id, item.verdict, item.proof, item.test]), [['FD-001', 'confirmed', 'test', 'tests/attack/a1-refund.test.js']]);
  assert.strictEqual(s.events('review.reported').length, 0);

  const bad = await s.call('add', s.file({ mode: 'final', findings: [{ actor: 'a1', ab: 'AB-777', title: 'Unknown row', steps: [], severity: 'major', verdict: 'unverified' }] }), '--source', 'attack');
  assert.strictEqual(bad.code, 1);
  assert.ok(bad.lines.includes('finding 1: AB-777 is not in the documents of this feature and is no practice ID.'), bad.text);
  assert.ok(bad.lines.includes('finding 1: "evidence" is empty or shorter than 20 characters.'), bad.text);

  const strict = await s.call('add', s.file({ findings: [{ severity: 'major', title: 'A plain attack finding', evidence: 'It has no place and no ID at all, written by hand.' }] }), '--source', 'attack');
  assert.strictEqual(strict.code, 1);
  assert.ok(strict.lines.includes('finding 1: no file:line. Give "file" and "line" of a file that exists at HEAD.'), strict.text);
});

test('review-check: add --source attack records the attacker pass as attack.passed', async (t) => {
  const s = setup(t);
  const none = await s.call('add', s.file({ findings: [] }), '--source', 'attack');
  assert.strictEqual(none.code, 0, none.text);
  assert.ok(none.lines.includes('attack pass recorded: phase spec, round 1, 0 proposed, 0 open: green for this code'), none.text);
  assert.strictEqual(none.lines[none.lines.length - 1], 'next: forgectl done');
  const tree = s.ctx.live.tree();
  assert.deepStrictEqual(s.events('attack.passed').map((event) => event.data), [{ phase: 'spec', round: 1, proposed: 0, confirmed: 0, rejected: 0, ok: true, tree }]);

  const file = s.file({ findings: [good({ severity: 'minor' })] });
  const found = await s.call('add', file, '--source', 'attack');
  assert.strictEqual(found.code, 0, found.text);
  assert.ok(found.lines.includes('attack pass recorded: phase spec, round 1, 1 proposed, 1 open: not green. Close each finding, then add the file again for the fixed code.'), found.text);
  assert.strictEqual(s.events('attack.passed')[1].data.ok, false);

  const again = await s.call('add', file, '--source', 'attack');
  assert.strictEqual(s.events('attack.passed')[2].data.ok, false, again.text + ': a finding that is still open keeps the pass red');
  assert.strictEqual((await s.call('close', 'FD-001', '--rejected', 'the test is green now')).code, 0);
  const green = await s.call('add', file, '--source', 'attack');
  assert.deepStrictEqual(s.events('attack.passed')[3].data, { phase: 'spec', round: 2, proposed: 1, confirmed: 0, rejected: 1, ok: true, tree }, green.text);

  const bad = await s.call('add', s.file({ findings: [{ severity: 'major', title: 'No place', evidence: 'short' }] }), '--source', 'attack');
  assert.strictEqual(bad.code, 1);
  assert.ok(bad.lines.includes('attack pass not recorded: 1 rejected, 0 without a result. Repair the file and add it again.'), bad.text);
  assert.strictEqual(s.events('attack.passed').length, 4);

  const review = await s.call('add', s.file({ findings: [] }), '--source', 'human');
  assert.strictEqual(review.code, 0);
  assert.strictEqual(s.events('attack.passed').length, 4, 'only the source attack records a pass');
});

test('review-check: close names the verify of the open round, and only when its evidence is not fresh', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'milestone', '--milestone', 'M1');
  await reportRound(s, { all: [good({ severity: 'minor' }), good({ severity: 'minor', title: 'Second small thing', line: 4 })] });
  const stale = await s.call('close', 'FD-001', '--rejected', 'style only');
  assert.strictEqual(stale.lines[stale.lines.length - 1], 'next: forgectl verify --milestone M1, then forgectl review-check round');
  s.ctx.append('verify.recorded', { scope: 'milestone', milestone: 1, verdict: 'green', ok: true, tree: s.ctx.live.tree() });
  const fresh = await s.call('close', 'FD-002', '--rejected', 'style only');
  assert.strictEqual(fresh.lines[fresh.lines.length - 1], 'next: forgectl review-check round');
});

test('review-check: close in a final round names forgectl verify --final until the final evidence is fresh', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'branch');
  const lens = store.lastEvent(s.ctx, 'review.started').data.lenses[0];
  await reportRound(s, { [lens]: [good({ severity: 'minor' }), good({ severity: 'minor', title: 'Second small thing', line: 4 })] });
  const stale = await s.call('close', 'FD-001', '--rejected', 'style only');
  assert.strictEqual(stale.lines[stale.lines.length - 1], 'next: forgectl verify --final, then forgectl review-check round');
  s.green();
  const fresh = await s.call('close', 'FD-002', '--rejected', 'style only');
  assert.strictEqual(fresh.lines[fresh.lines.length - 1], 'next: forgectl review-check round');
});

test('review-check: close refuses a --cause that is not in rules/causes.json', async (t) => {
  const s = setup(t);
  await s.call('add', s.file({ findings: [{ severity: 'minor', title: 'Please rename the endpoint', evidence: 'The reviewer says the name does not fit the API guide.' }] }), '--source', 'human');
  s.repo.write('src/Refund.cs', CODE + 'line 6 renamed\n');
  const sha = s.repo.commit('fix: rename').slice(0, 7);
  const refused = await s.call('close', 'FD-001', '--fixed', sha, '--missed-by', 'review', '--cause', 'human-review');
  assert.strictEqual(refused.code, 2);
  assert.strictEqual(refused.message, 'forgectl review-check: --cause "human-review" is not a cause code of rules/causes.json. For a defect that reached a person or CI: review.missed.');
  assert.strictEqual(s.events('finding.closed').length, 0);
  const closed = await s.call('close', 'FD-001', '--fixed', sha, '--missed-by', 'review', '--cause', 'review.missed');
  assert.strictEqual(closed.code, 0, closed.message);
  assert.strictEqual(s.events('finding.closed')[0].data.cause, 'review.missed');
});

test('review-check: sources human, ci and bug need no round and no file:line', async (t) => {
  const s = setup(t);
  const result = await s.call('add', s.file({ findings: [{ severity: 'major', title: 'Please rename the endpoint', evidence: 'The reviewer says the name does not fit the API guide.' }] }), '--source', 'human');
  assert.strictEqual(result.code, 0, result.text);
  assert.ok(result.lines.includes('recorded 1 new findings, rejected 0 (source human)'));
  assert.strictEqual(s.events('finding.added')[0].data.source, 'human');
  assert.strictEqual(s.events('review.reported').length, 0);
  assert.strictEqual((await s.call('round')).message, NO_ROUND);
});

test('review-check: scope plain records nothing; verdict, close and round refuse', async (t) => {
  const s = setup(t, { arm: false });
  const packed = await s.call('pack', '--scope', 'plain');
  assert.strictEqual(packed.code, 0);
  assert.ok(packed.lines[0].startsWith('review round 1 (max 1), scope plain, range '));
  assert.ok(packed.lines.includes('no forge feature on this branch: nothing is recorded'));
  const added = await s.call('add', s.file({ lens: 'all', findings: [good({ refs: [] }), good({ title: 'Beyond', line: 99 })] }));
  assert.strictEqual(added.code, 1);
  assert.ok(added.lines.includes('finding 2: src/Refund.cs has only 6 lines.'));
  assert.ok(added.lines.includes('checked 1 findings, rejected 1. Nothing is recorded: this branch has no forge feature.'));
  assert.ok(added.lines.some((line) => line.startsWith('  #1 major src/Refund.cs:3 ')));
  for (const argv of [['verdict', s.file({ verdicts: [] })], ['close', 'FD-001', '--rejected', 'x'], ['round']]) {
    const refused = await s.call(...argv);
    assert.strictEqual(refused.code, 1);
    assert.strictEqual(refused.message, NO_FEATURE);
  }
  assert.strictEqual((await s.call('list')).lines[0], 'no forge feature on this branch: no findings are recorded');
  assert.ok(!fs.existsSync(path.join(s.ctx.controlRoot, 'features')) || fs.readdirSync(path.join(s.ctx.controlRoot, 'features')).length === 0);
});

test('review-check: close with a decision of the user, and as a duplicate', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  await reportRound(s, { all: [good(), good({ title: 'Second claim', line: 4 })] });
  assert.strictEqual((await s.call('close', 'FD-001', '--accepted', 'D-404')).message, 'D-404 is not an answered decision in the part "Decisions" of spec.md.');
  assert.strictEqual((await s.call('close', 'FD-002', '--duplicate', 'FD-001')).code, 0);
  assert.match((await s.call('close', 'FD-001', '--deferred', 'D-032')).message, /is not recorded by the user/);
  recordDecision(s.ctx, 'D-032');
  assert.strictEqual((await s.call('close', 'FD-001', '--deferred', 'D-032')).code, 0);
  assert.deepStrictEqual(s.events('finding.closed').map((event) => [event.data.id, event.data.end]), [['FD-002', 'duplicate'], ['FD-001', 'deferred']]);
  assert.strictEqual((await s.call('close', 'FD-009', '--rejected', 'x')).message, 'FD-009 is not a finding of this feature.');
});

test('review-check: the module fits the CLI and runs in a repository without a feature', (t) => {
  assert.strictEqual(command.name, 'review-check');
  assert.deepStrictEqual(command.needs, { repo: true, feature: false, alive: 'armed' });
  const s = setup(t, { arm: false });
  const env = Object.assign({}, process.env, s.env, { USERPROFILE: s.env.HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL });
  const run = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'cli.js'), 'review-check', 'list'], { cwd: s.repo.top, env, encoding: 'utf8', timeout: 30000 });
  assert.strictEqual(run.status, 0, run.stderr);
  assert.ok(run.stdout.includes('no forge feature on this branch: no findings are recorded'));
});

test('no-push scan: the scripts of this group never run a push or the host CLI', () => {
  for (const rel of ['lib/reviewpack.js', 'briefs/reviewer.js', 'commands/review-check.js', 'commands/fix.js']) {
    const text = fs.readFileSync(path.join(ROOT, 'scripts', rel), 'utf8');
    assert.ok(!/['"`]push['"`]/.test(text), rel + ' names git push as an argument');
    assert.ok(!/['"`]gh['"`]/.test(text), rel + ' calls gh');
    assert.ok(!/child_process/.test(text), rel + ' starts processes by itself');
  }
});

test('review-check: close warns when the test name is not in the last test run of this code', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'milestone', '--milestone', 'M1');
  await reportRound(s, { all: [good({ severity: 'blocker' })] });
  s.repo.write('src/Refund.cs', CODE + 'line 6 fixed\n');
  const sha = s.repo.commit('fix: FD-001');
  const run = path.join(s.ctx.feature.paths.evidence, 'r-0001');
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(run, 'results.xml'), 'x');
  const records = [{ run: 'r-0001', finished: true }];
  findings.deps.evidence = { testPassed: () => false, list: () => records };
  findings.deps.verdict = { readRun: () => ({ result: { tests: [{ name: 'AC_004_2_refund_above_paid', className: 'RefundTests', outcome: 'passed' }] } }) };
  assert.strictEqual(findings.testSeen(s.ctx, 'RefundTests.AC_004_2_refund_above_paid'), true);
  assert.strictEqual(findings.testSeen(s.ctx, 'RefundTests :: AC_004_2_refund_above_paid'), true);
  const typo = await s.call('close', 'FD-001', '--fixed', sha, '--test', 'node check.js');
  assert.strictEqual(typo.code, 0);
  assert.strictEqual(typo.lines[1], 'warning: test "node check.js" is not in the last test run of this code. Check the name, then close again with the exact name, or with --no-test "<reason>".');
  const exact = await s.call('close', 'FD-001', '--fixed', sha, '--test', 'AC_004_2_refund_above_paid');
  assert.ok(!exact.text.includes('warning:'), exact.text);
  records.length = 0;
  assert.strictEqual(findings.testSeen(s.ctx, 'node check.js'), null, 'no run of this tree: nothing to tell, no warning');
  const unknown = await s.call('close', 'FD-001', '--fixed', sha, '--test', 'node check.js');
  assert.ok(!unknown.text.includes('warning:'), unknown.text);
  s.ctx.append('verify.recorded', { scope: 'milestone', milestone: 1, verdict: 'green', ok: true, tree: s.ctx.live.tree() });
  const round = await s.call('round');
  assert.match(round.lines[3], /^next: FD-001: test "node check\.js" was not green in this verify\. .*then forgectl verify --milestone M1$/);
});

test('review-check: add names the refute brief that the main session runs for a fresh reviewer', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'branch');
  const started = store.lastEvent(s.ctx, 'review.started');
  let last = null;
  for (const lens of started.data.lenses) {
    last = await s.call('add', s.file({ lens, findings: lens === started.data.lenses[0] ? [good()] : [], practices: s.practices() }));
    if (lens === started.data.lenses[0]) assert.strictEqual(last.lines[last.lines.length - 1], 'next: run forgectl brief reviewer --mode refute --part FD-001, then start a fresh forge:reviewer with the printed "brief: <path>" prompt');
  }
});
