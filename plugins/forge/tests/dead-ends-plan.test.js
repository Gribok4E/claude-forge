'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { ctxFor, envFor, isolateGit, approveFixture } = require('./helpers/store');
const catalogue = require('../scripts/lib/catalogue');
const plandoc = require('../scripts/lib/plandoc');
const report = require('../scripts/lib/finalreport');
const milestone = require('../scripts/gates/milestone');
const propose = require('../scripts/commands/propose');
const baseline = require('../scripts/commands/baseline');
const docs = require('./fixtures/04-design-plan-tiers/docs');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');
const { makeFinishWorld, clearFakes } = require('./fixtures/07-finish-review-git-cleanup/finish-world');
const walk = require('./fixtures/05c-verify-gate-done/walk');
const typed = require('./fixtures/02/typed/world');

isolateGit();
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const BLOCK = 'task: ./dev test\nmilestone: ./dev verify\nfinal: ./dev verify\nresults: TestResults/**/*.trx trx';

const cleanups = [];
test.after(() => {
  clearFakes();
  cleanups.forEach((fn) => fn());
});

// #region Plan cards

function planProblems(edit) {
  const w = makeWorld();
  cleanups.push(w.repo.cleanup);
  if (edit) edit(w);
  return plandoc.lintPlan(w.ctx).map((item) => `${item.id} ${item.msg}`);
}

const later = (line) => (w) => w.edit('plan', '### T-003 Customer filter\n', `### T-003 Customer filter\n${line}\n`);

test('plan lint: a wrong value on a card of a later milestone is red before the approval', () => {
  for (const [line, text] of [
    ['- risk: medium', 'risk "medium" is not low or high'],
    ['- size: XL', 'size "XL" is not S, M or L'],
    ['- parallel-safe: maybe', 'parallel-safe is not yes or no'],
    ['- enabling: the next one', 'enabling needs one T-nnn'],
  ]) {
    assert.deepStrictEqual(planProblems(later(line)).filter((item) => item.startsWith('P12 ')), [
      `P12 T-003 (M2) has a key with a wrong value: ${text}. Task start refuses it. A card of a later milestone may leave the key out.`]);
  }
});

test('plan lint: a stub without those keys and a later card with right values stay green; M1 still needs a full card', () => {
  assert.deepStrictEqual(planProblems(), []);
  assert.deepStrictEqual(planProblems(later('- risk: high\n- size: S')), []);
  assert.ok(planProblems((w) => w.edit('plan', '- size: M\n', '')).some((item) => /^P12 T-001 \(M1\) must be a full card: /.test(item)));
});

// #endregion

// #region Baseline of a repo without tests

async function baselineRun(script, argv) {
  const w = makeWorld({
    texts: { plan: docs.swap(docs.PLAN, BLOCK, 'task: node run-tests.js\nmilestone: node run-tests.js\nfinal: node run-tests.js\nresults: TestResults/**/*.xml junit') },
    files: { 'run-tests.js': script },
  });
  cleanups.push(() => fs.rmSync(w.ctx.tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }), w.repo.cleanup);
  const lines = [];
  const stream = { write: (text) => lines.push(...String(text).split(/\r?\n/).filter(Boolean)) > 0 };
  const home = path.join(w.repo.root, 'home');
  const ctx = ctxFor(w.repo, { env: envFor(w.repo, { HOME: home, USERPROFILE: home }), stream, origin: 'cli', command: 'baseline' });
  let code;
  try {
    code = await baseline.run(ctx, argv || ['run', '--wait', '120']);
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    code = err.exit;
  }
  return { code, text: lines.join('\n') };
}

const NO_FOLDER = "require('node:fs').readdirSync('test');\n";

test('baseline: a runner that crashes on a missing test folder names --none and the moment to ask', async () => {
  const red = await baselineRun(NO_FOLDER);
  assert.strictEqual(red.code, 1, red.text);
  assert.match(red.text, /The baseline is red: the command crashed \(exit 1\) and no tests ran\./);
  assert.match(red.text, /Ask the user "no tests\?" now, before forgectl propose plan\. On yes run: forgectl baseline run --none$/m);
  const none = await baselineRun(NO_FOLDER, ['run', '--none', '--wait', '120']);
  assert.strictEqual(none.code, 0, none.text);
});

test('baseline: a command that does not exist gets no "no tests" way out and stays red', async () => {
  const red = await baselineRun('process.exit(127);\n');
  assert.strictEqual(red.code, 1, red.text);
  assert.match(red.text, /exit 127\) and no tests ran\. Fix the verify block and run it again\./);
  assert.doesNotMatch(red.text, /--none/);
});

test('guides plan and small: the question "no tests?" comes before the proposal', () => {
  const read = (name) => fs.readFileSync(path.join(PLUGIN_ROOT, 'guides', name + '.md'), 'utf8');
  for (const [name, gate] of [['plan', 'plan'], ['small', 'spec']]) {
    const text = read(name);
    const ask = text.indexOf('Ask the user "no tests?" now');
    assert.ok(ask > 0 && text.includes('no test folder or an empty one'), name);
    assert.ok(text.lastIndexOf('forgectl propose ' + gate) > ask, name);
  }
});

// #endregion

// #region IDs accepted with --unchanged after an approval

function milestoneCtx(repo, n) {
  const ctx = ctxFor(repo);
  ctx.gate = { name: 'm' + n, kind: 'milestone', n, args: [] };
  return ctx;
}

const redEvent = (task, n, ids, decision) => ({ task, milestone: n, tests: {}, run: 'r-0000', failed: [], acs: [], unchanged: ids, decision });

test('milestone gate: what a task of M1 recorded after the M1 approval is listed at the gate m2, once', () => {
  const toy = walk.makeWalk();
  cleanups.push(() => toy.cleanup());
  const weakened = (n) => milestone.summary(milestoneCtx(toy.repo, n)).weakened.filter((line) => /unchanged by decision|reopened test/.test(line));
  const add = ctxFor(toy.repo);
  add.append('task.started', { task: 'T-001', milestone: 1, checkout: '.' });
  add.append('task.red', redEvent('T-001', 1, ['AC-001.2'], 'D-001'));
  approveFixture(ctxFor(toy.repo), 'm1', {}, { tree: 'x' });
  assert.deepStrictEqual(weakened(2), [], 'the user saw this line at the gate m1');
  const next = ctxFor(toy.repo);
  next.append('task.red', redEvent('T-001', 1, ['AC-002.1', 'AC-002.2'], 'D-058'));
  next.append('test.reopened', { task: 'T-001', file: 'tests/a.test.js', reason: 'the rule changed', kind: 'task', decision: 'D-058' });
  const line = 'IDs without a new failing test, unchanged by decision D-058 (T-001, M1): AC-002.1, AC-002.2';
  assert.deepStrictEqual(weakened(2), [line, 'reopened test tests/a.test.js (T-001, M1): the rule changed [D-058]']);
  approveFixture(ctxFor(toy.repo), 'm2', {}, { tree: 'y' });
  assert.ok(!weakened(3).includes(line), 'the gate m2 covered it');
});

test('finish gate: --unchanged after the last milestone approval is listed under weakened', () => {
  const w = makeFinishWorld();
  cleanups.push(w.repo.cleanup);
  const mine = () => report.summary(w.fresh()).weakened.filter((line) => line.includes('unchanged by decision'));
  assert.deepStrictEqual(mine(), []);
  w.fresh().append('task.red', redEvent('T-001', 1, ['AC-001.1'], 'D-060'));
  assert.deepStrictEqual(mine(), ['IDs without a new failing test, unchanged by decision D-060 (T-001, M1): AC-001.1']);
  approveFixture(w.fresh(), 'm1', {}, { tree: 'z' });
  assert.deepStrictEqual(mine(), ['IDs without a new failing test, unchanged by decision D-060 (T-001, M1): AC-001.1'], 'BK-025: the gate finish lists every unchanged ID, also those of an approved milestone');
});

// #endregion

// #region Attack pass

test('finish gate: the attack line says which attacker run stands behind the pass', () => {
  const w = makeFinishWorld();
  cleanups.push(w.repo.cleanup);
  const add = (type, data) => w.fresh().append(type, data);
  const line = () => report.summary(w.fresh()).extra.find((item) => item.startsWith('Attack: '));
  const pass = (tree, ok) => add('attack.passed', { phase: 'final', round: 1, proposed: 0, confirmed: 0, rejected: 0, ok: ok !== false, tree });
  add('task.started', { task: 'T-001', milestone: 1, checkout: '.' });
  pass(w.tree);
  assert.strictEqual(line(), 'Attack: passed for this tree (no forge:attacker run is recorded: Claude added the findings file)');
  add('agent.stopped', { role: 'attacker', task: null, status: 'done', blocked: false });
  pass(w.tree);
  assert.strictEqual(line(), 'Attack: passed for this tree (forge:attacker, 1 run since the last recorded code change)');
  add('task.committed', { task: 'T-001', commit: 'fixture', tree: w.tree });
  pass(w.tree);
  assert.strictEqual(line(), 'Attack: passed for this tree (no new forge:attacker run after the last code change: Claude added the findings file again)');
  pass(w.tree, false);
  assert.strictEqual(line(), 'Attack: the last attack pass was not green');
});

// #endregion

test('reviewer: the agent runs the plain git commands and reports a diff it could not read', () => {
  const text = catalogue.renderAgent(catalogue.load(PLUGIN_ROOT), 'reviewer');
  assert.ok(text.includes('Run plain `git diff` and `git log` as in the brief (no `git -C`, no `cd`).'));
  assert.ok(text.includes('- Diff not readable: answer `NO DIFF: <command> | <error>` and stop.'));
  assert.ok(fs.readFileSync(path.join(PLUGIN_ROOT, 'guides', 'review.md'), 'utf8').includes('An answer `NO DIFF` or `NO BRIEF` is no review'));
});

test('propose: the log path of a refusal is whole, also behind a long list of red lints; nothing is proposed', async () => {
  const w = typed.build();
  cleanups.push(w.cleanup);
  const mods = typed.modules();
  mods.spec.lints = () => Array.from({ length: 30 }, (_, i) => ({ name: `lint-number-${i}`, run: () => ({ ok: false, lines: ['bad'] }) }));
  const { ctx, lines } = w.cli();
  assert.strictEqual(await propose.runWith(ctx, ['spec'], { load: (kind) => mods[kind] || null }), 1);
  ctx.out.finish();
  const found = / Log: (.+\.log)$/.exec(lines[0]);
  assert.ok(found && fs.existsSync(found[1]), lines.join('\n'));
  assert.deepStrictEqual(w.events('gate.proposed'), []);
});

test('propose: the path of the full diff is whole, also when many IDs changed', async () => {
  const w = typed.build();
  cleanups.push(w.cleanup);
  const approve = require('../scripts/typed/approve');
  const mods = typed.modules();
  const load = (kind) => mods[kind] || null;
  const run = async () => {
    const { ctx, lines } = w.cli();
    assert.strictEqual(await propose.runWith(ctx, ['spec'], { load }), 0, lines.join('\n'));
    ctx.out.finish();
    return lines;
  };
  const id = /\/forge:approve spec ([0-9a-f]{6})$/m.exec((await run()).join('\n'))[1];
  w.typed.reload();
  assert.strictEqual((await approve.run(w.typed, ['spec', id], { ticket: { prompt_id: 'p-test' }, load, loadLib: () => null })).ok, true);
  w.repo.write('docs/feat/spec.md', Array.from({ length: 60 }, (_, i) => `## R-${100 + i} rule\nNew.\n`).join('\n'));
  const line = (await run()).find((item) => item.startsWith('Changed since last approval: '));
  const found = /\(full diff: (.+\.log)\)$/.exec(line);
  assert.ok(found && fs.existsSync(found[1]), line);
});
