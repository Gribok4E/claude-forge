'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, envFor, isolateGit, recordDecision } = require('./helpers/store');
const store = require('../scripts/lib/store');
const findings = require('../scripts/lib/findings');
const evidence = require('../scripts/lib/evidence');
const report = require('../scripts/lib/finalreport');
const command = require('../scripts/commands/review-check');
const briefCommand = require('../scripts/commands/brief');
const { makeToy } = require('./fixtures/05-build-verify/toy');
const { makeFinishWorld, clearFakes } = require('./fixtures/07-finish-review-git-cleanup/finish-world');

isolateGit();

const SPEC = '# Spec\n\n- AC-004.2 a refund above the paid amount is rejected\n- BR-012 total refund <= captured\n';
const CODE = 'line 1\nline 2\nline 3\nline 4\nline 5\n';
const DECISIONS = '## Log\n\n- D-031 rule decided 2026-12-01 round-1\n  Q: What now? A: accept FD-001\n  picked: other; by: user\n- D-032 rule decided 2026-12-01 round-1\n  Q: What now? A: about rounding\n  picked: other; by: user\n- D-033 rule decided 2026-12-01 round-1\n  Q: What now? A: one more round\n  picked: other; by: user\n';

function setup(t, options) {
  const opts = Object.assign({ tier: 'M', depth: 'standard' }, options);
  const repo = makeRepo({ files: { 'src/Refund.cs': CODE, 'docs/feat/spec.md': SPEC, 'docs/feat/decisions.md': DECISIONS, 'docs/domain.md': '- BR-099\n' } });
  const env = envFor(repo, { HOME: path.join(repo.root, 'home'), CLAUDE_CONFIG_DIR: path.join(repo.root, 'home', '.claude') });
  repo.git(['checkout', '-q', '-b', 'feature/x']);
  const ctx = armFixture(repo, { tier: opts.tier, depth: opts.depth, ctx: { env } });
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
  const runIn = async (mod, name, argv) => {
    const lines = [];
    const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter((line) => line !== '')); return true; } };
    const cli = ctxFor(repo, { env, stream, origin: 'cli', command: name, maxLines: mod.maxLines || 40 });
    try {
      const code = await mod.run(cli, argv);
      cli.out.finish();
      return { code, message: null, lines, text: lines.join('\n') };
    } catch (err) {
      if (!Number.isInteger(err.exit)) throw err;
      return { code: err.exit, message: err.message, lines, text: lines.join('\n') };
    }
  };
  api.call = (...argv) => runIn(command, 'review-check', argv);
  api.brief = (...argv) => runIn(briefCommand, 'brief', argv);
  api.file = (data) => {
    files += 1;
    const file = path.join(inbox, `answer ${files}.json`);
    fs.writeFileSync(file, JSON.stringify(data));
    return file;
  };
  api.events = (type) => store.events(ctx, { type });
  api.green = () => ctx.append('verify.recorded', { scope: 'final', verdict: 'green', ok: true, tree: ctx.live.tree() });
  api.practices = () => findings.practiceIds(ctx).map((id) => ({ id, status: 'na', reason: 'not touched' }));
  api.reviewer = (extra) => ctx.append('agent.stopped', Object.assign({ role: 'reviewer', task: null, status: 'ok', blocked: false }, extra));
  api.fix = (n) => {
    repo.write('src/Refund.cs', CODE + `line 6 fix ${n}\n`);
    return repo.commit(`fix: FD-001 try ${n}`);
  };
  api.lenses = () => store.lastEvent(ctx, 'review.started').data.lenses;
  api.refuteBrief = (ids) => ctx.append('brief.written', { id: 'reviewer-refute-1', role: 'reviewer', agent: 'forge:reviewer', lines: 1, hash: 'h', base: null, refute: ids });
  return api;
}

function good(extra) {
  return Object.assign({
    severity: 'major', lens: 'security', title: 'Refund total is not compared with the captured amount', file: 'src/Refund.cs', line: 3,
    refs: ['AC-004.2', 'BR-012'], evidence: 'Line 3 adds the amount and never reads the captured value.',
  }, extra);
}

async function addAll(s, findingsOf) {
  s.reviewer();
  for (const lens of s.lenses()) {
    const result = await s.call('add', s.file({ lens, findings: (findingsOf && findingsOf[lens]) || [], practices: s.practices() }));
    assert.strictEqual(result.code, 0, result.text);
  }
}

test('BK-034: a lens with a rejected item does not count as reported; round is not READY', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  const bad = await s.call('add', s.file({ lens: 'all', findings: [good({ severity: 'blocker', line: 99 })], practices: [] }));
  assert.strictEqual(bad.code, 1);
  assert.strictEqual(bad.lines[bad.lines.length - 1], 'next: send the rejected items back, then forgectl review-check add <path> with the repaired answer. The lens counts as reported only then.');
  s.green();
  const round = await s.call('round');
  assert.strictEqual(round.code, 1);
  assert.strictEqual(round.message, 'review-check: round 1 is open, lens all had rejected items. Send them back to the reviewer, then add the repaired answer.');
  const repaired = await s.call('add', s.file({ lens: 'all', findings: [good({ severity: 'blocker' })], practices: s.practices() }));
  assert.strictEqual(repaired.code, 0, repaired.text);
  const after = await s.call('round');
  assert.notStrictEqual(after.lines[2], 'decision: READY', after.text);
  assert.strictEqual(after.lines[2], 'decision: CONTINUE');
});

test('BK-035: an item with "error" is a failed run for --source review: add exits 1 and the lens is not reported', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  const result = await s.call('add', s.file({ lens: 'all', findings: [{ actor: 'reviewer', error: 'agent hit the turn limit before it finished' }], practices: s.practices() }));
  assert.strictEqual(result.code, 1, result.text);
  assert.ok(result.lines.includes('finding 1: the run gave no result: agent hit the turn limit before it finished'));
  assert.ok(result.lines.includes('recorded 0 new findings, rejected 1 (source review)'), result.text);
  assert.ok(result.lines.includes('rejected items: send them back to the same reviewer once. Do not repair them yourself.'));
  s.green();
  const round = await s.call('round');
  assert.strictEqual(round.code, 1);
  assert.match(round.message, /lens all had rejected items/);
});

test('BK-036: repeats are folded before the 10-per-lens limit; a distinct blocker is recorded and dropped items are named', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  const list = [];
  for (let n = 0; n < 10; n += 1) list.push(good({ severity: 'blocker', title: 'Total can go negative', line: 6, evidence: 'Line 6 subtracts the refund and never checks for a negative total.' }));
  list.push(good({ severity: 'blocker', title: 'SQL built from user text', line: 5, refs: ['BR-012'], evidence: 'Line 5 joins the name of the user into the SQL text.' }));
  for (let n = 0; n < 12; n += 1) list.push(good({ severity: 'minor', title: `Small thing ${n}`, line: 1 + (n % 6) }));
  const result = await s.call('add', s.file({ lens: 'all', findings: list, practices: s.practices() }));
  const titles = s.events('finding.added').map((event) => event.data.title);
  assert.ok(titles.includes('SQL built from user text'), result.text);
  assert.strictEqual(titles.filter((title) => title === 'Total can go negative').length, 1);
  assert.ok(result.lines.includes('dropped 4 findings above the limit of 10 per lens.'), result.text);
  assert.ok(result.lines.some((line) => /^ {2}dropped: finding \d+ minor Small thing/.test(line)), result.text);
});

test('BK-037: the same title, file and ref at another line with other evidence is a second finding', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  const result = await s.call('add', s.file({ lens: 'all', practices: s.practices(), findings: [
    good({ severity: 'blocker', title: 'Missing null check', line: 2, evidence: 'Line 2 reads order.Customer without a null check.' }),
    good({ severity: 'blocker', title: 'Missing null check', line: 5, evidence: 'Line 5 reads payment.Card without a null check, other object.' }),
  ] }));
  assert.strictEqual(result.code, 0, result.text);
  assert.deepStrictEqual(s.events('finding.added').map((event) => event.data.line), [2, 5]);
  const again = await s.call('add', s.file({ lens: 'all', practices: s.practices(), findings: [
    good({ severity: 'blocker', title: 'Missing null check', line: 5, evidence: 'Line 5 reads payment.Card without a null check, other object.' }),
  ] }));
  assert.ok(again.lines.includes('finding 1: same as FD-002 (still open). Not recorded again.'), again.text);
});

test('BK-038: close --fixed refuses a commit that is not after the finding or changes nothing', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  await addAll(s, { all: [good()] });
  const base = s.repo.git(['rev-parse', '--short', 'main']);
  const head = s.repo.git(['rev-parse', 'HEAD']);
  const old = await s.call('close', 'FD-001', '--fixed', base, '--no-test', 'hard to test');
  assert.strictEqual(old.code, 1);
  assert.strictEqual(old.message, `FD-001: commit ${base} is not a fix: it must come after ${head.slice(0, 7)} (the HEAD when FD-001 was added) and change code.`);
  assert.strictEqual((await s.call('close', 'FD-001', '--fixed', head, '--no-test', 'hard to test')).code, 1);
  s.repo.write('src/Refund.cs', CODE + 'line 6 checked\n');
  const fix = s.repo.commit('fix: FD-001');
  const closed = await s.call('close', 'FD-001', '--fixed', fix, '--no-test', 'a trivial check');
  assert.strictEqual(closed.code, 0, closed.message);
});

test('BK-039: a plain reviewer answer cannot judge its own finding: the inline verdict is ignored', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'branch');
  const lens = s.lenses()[0];
  const result = await s.call('add', s.file({ lens, practices: s.practices(), findings: [good({ severity: 'blocker', title: 'Password is logged in clear text', verdict: 'refuted', note: 'a:1' })] }));
  assert.ok(result.lines.includes('finding 1: its "verdict" is ignored. Only the verifier judges a finding.'), result.text);
  assert.strictEqual(s.events('finding.judged').length, 0);
  assert.strictEqual(result.lines[result.lines.length - 1], 'next: run forgectl brief reviewer --mode refute --part FD-001, then start a fresh forge:reviewer with the printed "brief: <path>" prompt');
  const close = await s.call('close', 'FD-001', '--rejected', 'self refuted');
  assert.strictEqual(close.code, 1);
});

test('BK-040: a refute note must name a file:line at HEAD, and the finding must be in a refute brief', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'branch');
  await addAll(s, { [s.lenses()[0]]: [good({ severity: 'blocker' })] });
  const noBrief = await s.call('verdict', s.file({ verdicts: [{ id: 'FD-001', verdict: 'refuted', note: 'src/Refund.cs:2 checks it' }] }));
  assert.strictEqual(noBrief.code, 1);
  assert.ok(noBrief.lines.includes('FD-001: no refute brief names it. Run forgectl brief reviewer --mode refute --part FD-001 and start a fresh forge:reviewer.'), noBrief.text);
  const brief = await s.brief('reviewer', '--mode', 'refute', '--part', 'FD-001');
  assert.strictEqual(brief.code, 0, brief.text);
  assert.deepStrictEqual(store.lastEvent(s.ctx, 'brief.written').data.refute, ['FD-001'], 'the refute brief records its finding IDs');
  const fake = await s.call('verdict', s.file({ verdicts: [{ id: 'FD-001', verdict: 'refuted', note: 'no such place: nothere.cs:999' }] }));
  assert.strictEqual(fake.code, 1);
  assert.ok(fake.lines.includes('FD-001: refuted needs a file:line in "note" that exists at HEAD.'), fake.text);
  assert.strictEqual((await s.call('close', 'FD-001', '--rejected', 'verifier refuted')).code, 1);
  const real = await s.call('verdict', s.file({ verdicts: [{ id: 'FD-001', verdict: 'refuted', note: 'src/Refund.cs:2 already checks it' }] }));
  assert.strictEqual(real.code, 0, real.text);
});

test('BK-041: a blocker is a duplicate only of a live finding with the same file, a shared ID and the same or higher severity', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  await addAll(s, { all: [
    good({ severity: 'minor', title: 'Rounding of VAT is wrong', refs: ['AC-004.2'] }),
    good({ severity: 'blocker', title: 'Card number written to log', line: 5, refs: ['BR-099'], evidence: 'Line 5 writes the full card number into the log.' }),
    good({ severity: 'blocker', title: 'Card number in the log file', line: 5, refs: ['BR-099'], evidence: 'Line 5 logs the card number in clear text.' }),
  ] });
  assert.strictEqual((await s.call('close', 'FD-001', '--rejected', 'not a fault')).code, 0);
  const refused = await s.call('close', 'FD-002', '--duplicate', 'FD-001');
  assert.strictEqual(refused.code, 1);
  assert.strictEqual(refused.message, 'FD-002: a blocker finding is a duplicate only of an open or fixed finding with the same file, a shared ID and the same or a higher severity. FD-001 is not. Else only the user closes it (--accepted <D-nnn>).');
  assert.strictEqual((await s.call('close', 'FD-003', '--duplicate', 'FD-002')).code, 0);
});

test('BK-042: a decision grants one extra round only once, and --accepted needs a decision that names the finding', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  await addAll(s, { all: [good({ severity: 'blocker', line: 2 }), good({ title: 'Other fault', line: 4 })] });
  await s.call('round');
  recordDecision(s.ctx, 'D-033');
  assert.strictEqual((await s.call('round', '--more', 'D-033')).code, 1, 'CONTINUE');
  const twice = await s.call('round', '--more', 'D-033');
  assert.strictEqual(twice.code, 1);
  assert.strictEqual(twice.message, 'D-033 already granted one more round. Each extra round needs a new answer of the user (a new D-nnn).');
  const other = await s.call('close', 'FD-002', '--accepted', 'D-032');
  assert.strictEqual(other.code, 1);
  assert.strictEqual(other.message, 'D-032: its entry does not name FD-002. The user decides about each finding: write FD-002 into the entry of that decision, then close again.');
  recordDecision(s.ctx, 'D-031');
  assert.strictEqual((await s.call('close', 'FD-001', '--accepted', 'D-031')).code, 0);
});

test('BK-092: an open blocker with the verdict unclear sends the main thread to the user, not to a task card', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'branch');
  await addAll(s, { [s.lenses()[0]]: [good({ severity: 'blocker' })] });
  const verdict = await s.call('verdict', s.file({ verdicts: [{ id: 'FD-001', verdict: 'unclear', note: 'spec does not say how to round' }] }));
  assert.strictEqual(verdict.code, 0, verdict.text);
  const round = await s.call('round');
  assert.strictEqual(round.lines[3], 'next: stop and ask the user about FD-001 (verdict unclear: the documents do not decide it). Close each with --accepted <D-nnn> or --deferred <D-nnn>, or fix it after the user answered');
});

test('BK-093: two verdicts for one finding in one file are refused, and a confirmed or unclear finding is never refuted later', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'branch');
  await addAll(s, { [s.lenses()[0]]: [good({ severity: 'blocker' })] });
  s.refuteBrief(['FD-001']);
  const flip = await s.call('verdict', s.file({ verdicts: [
    { id: 'FD-001', verdict: 'confirmed', proof: 'test', test: 'VatTests.Rounds' },
    { id: 'FD-001', verdict: 'refuted', note: 'src/Refund.cs:1' },
  ] }));
  assert.strictEqual(flip.code, 1);
  assert.ok(flip.lines.includes('verdicts: 0 confirmed, 0 refuted, 0 unclear, 2 rejected'), flip.text);
  assert.strictEqual(s.events('finding.judged').length, 0);
  assert.strictEqual((await s.call('verdict', s.file({ verdicts: [{ id: 'FD-001', verdict: 'unclear', note: 'the spec is silent' }] }))).code, 0);
  const later = await s.call('verdict', s.file({ verdicts: [{ id: 'FD-001', verdict: 'refuted', note: 'src/Refund.cs:1' }] }));
  assert.strictEqual(later.code, 1);
  assert.ok(later.lines.includes('FD-001: it was judged unclear before. A later "refuted" does not count: only the user closes it now (--accepted <D-nnn>).'), later.text);
  s.ctx.append('finding.judged', { id: 'FD-001', verdict: 'refuted', note: 'src/Refund.cs:1', by: 'verifier' });
  assert.strictEqual((await s.call('close', 'FD-001', '--rejected', 'refuted')).code, 1, 'close checks every verdict of the finding');
});

test('BK-094: a review item with "steps" keeps its file, line and refs', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'branch');
  const lens = s.lenses()[0];
  const result = await s.call('add', s.file({ lens, practices: s.practices(), findings: [good({ severity: 'blocker', title: 'Card number written to log', line: 6, refs: ['BR-012'], steps: ['pay with card 4111', 'open app.log'] })] }));
  assert.strictEqual(result.code, 0, result.text);
  const added = s.events('finding.added')[0].data;
  assert.deepStrictEqual([added.file, added.line, added.refs, added.source], ['src/Refund.cs', 6, ['BR-012'], 'review']);
});

test('BK-121: a theory test matches by its name without the argument list, and the round hint shows the full name', async (t) => {
  const toy = makeToy({ plan: false });
  t.after(() => toy.cleanup());
  const ctx = toy.ctx;
  const row = (args, outcome, n) => `<UnitTestResult testId="id-${n}" testName="AC-001.2 BR-001.2 BR-001.3 wraps on overflow(${args})" outcome="${outcome}" />`;
  const trx = (outcome) => `<?xml version="1.0" encoding="utf-8"?>
<TestRun xmlns="http://microsoft.com/schemas/VisualStudio/TeamTest/2010"><Results>${row('a: 2147483647, b: 2, expected: -2', 'Passed', 1)}${row('a: 1, b: 2, expected: 2', 'Passed', 2)}${row('a: 0, b: 2, expected: 0', outcome, 3)}</Results>
<TestDefinitions>${[1, 2, 3].map((n) => `<UnitTest name="x" id="id-${n}"><TestMethod className="Calc.Tests.CalculatorTests" name="Multiply_Wraps" /></UnitTest>`).join('')}</TestDefinitions></TestRun>`;
  const write = (outcome) => {
    const run = evidence.newRun(ctx, { kind: 'milestone', scope: 'milestone', milestone: 'M1', contract: 'sha256:c1', baseline: 'sha256:b1' });
    const dir = path.join(run.dir, 'check');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'theory.trx'), trx(outcome));
    run.record.status = 'green';
    run.finish();
  };
  write('Passed');
  assert.strictEqual(evidence.testPassed(ctx, 'AC-001.2 BR-001.2 BR-001.3 wraps on overflow'), true);
  assert.strictEqual(evidence.testPassed(ctx, 'Calc.Tests.CalculatorTests.AC-001.2 BR-001.2 BR-001.3 wraps on overflow'), true);
  assert.strictEqual(evidence.testPassed(ctx, 'AC-001.2 BR-001.2 BR-001.3 wraps on overflow(a: 1, b: 2, expected: 2)'), true);
  write('Failed');
  assert.strictEqual(evidence.testPassed(ctx, 'AC-001.2 BR-001.2 BR-001.3 wraps on overflow'), false, 'every row of the theory must pass');
  assert.deepStrictEqual(findings.withoutArgs('Adds(a: f(1), b: 2)'), 'Adds');

  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  await addAll(s, { all: [good()] });
  s.repo.write('src/Refund.cs', CODE + 'line 6 fixed\n');
  const sha = s.repo.commit('fix: FD-001');
  const name = 'AC-001.2 BR-001.2 BR-001.3 wraps on overflow';
  assert.strictEqual((await s.call('close', 'FD-001', '--fixed', sha, '--test', name)).code, 0);
  s.green();
  const round = await s.call('round');
  assert.ok(round.lines[3].includes(`test "${name}" was not green`), round.lines[3]);
});

test('BK-081: the finish summary says who reviewed: reviewer runs or none', () => {
  const none = makeFinishWorld({ reviewer: false });
  const later = makeFinishWorld({ reviewer: false });
  try {
    assert.ok(report.summary(none.ctx).extra.includes('Reviewed by: no reviewer run is recorded'));
    later.ctx.append('agent.stopped', { role: 'reviewer', task: null, status: 'ok', blocked: false });
    later.ctx.append('agent.stopped', { role: 'spec-checker', task: null, status: 'ok', blocked: false });
    assert.ok(report.summary(later.ctx).extra.includes('Reviewed by: forge:reviewer (1 run)'));
  } finally {
    clearFakes();
    none.repo.cleanup();
    later.repo.cleanup();
  }
});

test('BK-038: a finding reported again after a fixed close is reopened, keeps its ID and needs a fix that comes later', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  await addAll(s, { all: [good()] });
  const first = s.fix(1);
  assert.strictEqual((await s.call('close', 'FD-001', '--fixed', first, '--no-test', 'a trivial check')).code, 0);
  const stale = await s.call('add', s.file({ lens: 'all', practices: s.practices(), findings: [good()] }));
  assert.ok(stale.lines.includes('finding 1: same as FD-001 (closed: fixed). Not reopened: the reviewer of this round read the code before the fix.'), stale.text);
  s.green();
  assert.strictEqual((await s.call('round')).lines[2], 'decision: CONTINUE');

  await s.call('pack', '--scope', 'branch');
  s.reviewer();
  const again = await s.call('add', s.file({ lens: 'all', practices: s.practices(), findings: [good({ severity: 'minor', evidence: 'Line 3 still adds the amount and reads no captured value.' })] }));
  assert.strictEqual(again.code, 0, again.text);
  assert.ok(again.lines.includes('finding 1: same as FD-001 (closed: fixed). Reopened: the fix did not hold.'), again.text);
  assert.ok(again.lines.includes('recorded 0 new findings, 1 reopened, rejected 0 (source review)'), again.text);
  const found = findings.list(s.ctx).find((f) => f.id === 'FD-001');
  assert.deepStrictEqual([found.open, found.end, found.round, found.reopened, found.severity], [true, null, 2, 1, 'major'], 'a lower severity does not make a reopened finding lighter');
  s.green();
  const round = await s.call('round');
  assert.strictEqual(round.code, 1);
  assert.strictEqual(round.lines[2], 'decision: ASK', 'round 2 of 2 with an open major goes to the user');
  const old = await s.call('close', 'FD-001', '--fixed', first, '--no-test', 'a trivial check');
  assert.strictEqual(old.code, 1, 'the first fix does not close it again');
  assert.match(old.message, /is not a fix: it must come after/);
  assert.ok((await s.call('list')).text.includes('reopened 1 time'));
});

test('BK-038: the loop ends: a reviewer that reports the same finding for ever is stopped by the round limit', async (t) => {
  for (const [tier, max] of [['S', 2], ['M', 3]]) {
    const s = setup(t, { tier });
    let rounds = 0;
    let decision = null;
    for (let n = 1; n <= 10; n += 1) {
      const packed = await s.call('pack', '--scope', 'branch');
      if (packed.code !== 0) break;
      rounds += 1;
      await addAll(s, { [s.lenses()[0]]: [good()] });
      assert.strictEqual(findings.open(s.ctx).length, 1, `tier ${tier} round ${n}: the repeat is open`);
      assert.strictEqual((await s.call('close', 'FD-001', '--fixed', s.fix(n), '--no-test', 'a trivial check')).code, 0);
      s.green();
      decision = (await s.call('round')).lines[2];
    }
    assert.strictEqual(rounds, max, `tier ${tier}`);
    assert.strictEqual(decision, 'decision: READY');
    assert.strictEqual((await s.call('pack', '--scope', 'branch')).message, `review-check: round limit ${max} reached. Run forgectl review-check round.`);
    assert.strictEqual(findings.list(s.ctx).length, 1, 'one finding, not one per round');
  }
});

test('BK-038: an attack file added again after the fix does not reopen; a new attacker run does. Rejected and accepted findings stay closed', async (t) => {
  const s = setup(t, { tier: 'S' });
  await s.call('pack', '--scope', 'branch');
  const file = s.file({ findings: [good({ lens: 'security' })] });
  s.ctx.append('agent.stopped', { role: 'attacker', task: null, status: 'ok', blocked: false });
  await s.call('add', file, '--source', 'attack');
  assert.strictEqual((await s.call('close', 'FD-001', '--fixed', s.fix(1), '--no-test', 'a trivial check')).code, 0);
  const same = await s.call('add', file, '--source', 'attack');
  assert.ok(same.text.includes('Not reopened: no attacker ran after the fix.'), same.text);
  assert.ok(same.text.includes('green for this code'), same.text);
  s.ctx.append('agent.stopped', { role: 'attacker', task: null, status: 'ok', blocked: false });
  const fresh = await s.call('add', file, '--source', 'attack');
  assert.ok(fresh.text.includes('Reopened: the fix did not hold.'), fresh.text);
  assert.ok(fresh.text.includes('1 open: not green.'), fresh.text);
  recordDecision(s.ctx, 'D-031');
  assert.strictEqual((await s.call('close', 'FD-001', '--accepted', 'D-031')).code, 0);
  s.ctx.append('agent.stopped', { role: 'attacker', task: null, status: 'ok', blocked: false });
  const accepted = await s.call('add', file, '--source', 'attack');
  assert.ok(accepted.lines.includes('finding 1: same as FD-001 (closed: accepted). Not reopened.'), accepted.text);
});

test('BK-081: tier M: a round without a recorded run of forge:reviewer is never judged; the run before the answer file opens it', async (t) => {
  const s = setup(t);
  await s.call('pack', '--scope', 'branch');
  const answers = () => Promise.all(s.lenses().map((lens) => s.call('add', s.file({ lens, findings: [], practices: s.practices() }))));
  await answers();
  s.green();
  const text = 'review-check: round 1 has no recorded run of forge:reviewer. Start the reviewers with the briefs of the round, write their answers to the printed paths and add them again.';
  const none = await s.call('round');
  assert.strictEqual(none.code, 1);
  assert.strictEqual(none.message, text);
  assert.strictEqual(s.events('review.checked').length, 0);
  assert.match((await s.call('pack', '--scope', 'branch')).message, /round 1 is open, no run of forge:reviewer is recorded/);
  s.reviewer({ role: 'spec-checker' });
  s.reviewer({ blocked: true });
  assert.strictEqual((await s.call('round')).message, text, 'another role or a blocked stop is no review');
  s.reviewer();
  assert.strictEqual((await s.call('round')).message, text, 'the answer file was there before the reviewer');
  await answers();
  const ready = await s.call('round');
  assert.strictEqual(ready.lines[2], 'decision: READY', ready.text);
});

test('BK-081: tier S and depth deep do not refuse; deep warns at the finish gate', async (t) => {
  for (const options of [{ tier: 'S' }, { tier: 'M', depth: 'deep' }]) {
    const s = setup(t, options);
    await s.call('pack', '--scope', 'branch');
    for (const lens of s.lenses()) await s.call('add', s.file({ lens, findings: [], practices: s.practices() }));
    s.green();
    assert.strictEqual((await s.call('round')).lines[2], 'decision: READY');
    const gate = require('../scripts/gates/finish');
    const lint = gate.lints(s.ctx).find((item) => item.name === 'reviewer').run();
    if (options.tier === 'S') assert.deepStrictEqual(lint, { ok: true, lines: [] });
    else {
      assert.strictEqual(lint.warn, true);
      assert.strictEqual(lint.lines[0], 'reviewer: no run of forge:reviewer is recorded for review round 1. Depth deep: forge cannot prove that a workflow started the reviewers. Check it before you approve.');
      s.reviewer();
      assert.strictEqual(gate.lints(s.ctx).find((item) => item.name === 'reviewer').run().ok, true);
    }
  }
});
