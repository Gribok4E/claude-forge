'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const loop = require('./fixtures/05b-task-loop/loop');
const walk = require('./fixtures/05c-verify-gate-done/walk');
const { ctxFor } = require('./helpers/store');
const verify = require('../scripts/commands/verify');
const verifymd = require('../scripts/lib/verifymd');

const home = loop.isolateHome();
const toys = [];
test.after(() => {
  for (const toy of toys) toy.cleanup();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

const HEADINGS = ['Run facts', 'Approvals', 'Evidence', 'Coverage', 'Signals', 'Cold start', 'Planted faults', 'Weakened', 'Findings', 'Not verified', 'Final report'];

function make() {
  const toy = walk.makeWalk();
  toys.push(toy);
  return toy;
}

test('verifymd: fixed headings, and "not run" before any verify run', () => {
  const toy = make();
  const text = verifymd.render(ctxFor(toy.repo));
  assert.match(text, /^# Verification: toy\n/);
  assert.deepStrictEqual(text.split('\n').filter((line) => line.startsWith('## ')).map((line) => line.slice(3)), HEADINGS);
  assert.match(text, /## Evidence\n\nnot run\n/);
  assert.match(text, /## Signals\n\nnot run\n/);
  assert.match(text, /## Cold start\n\nnot run\n/);
  assert.match(text, /- plan: approved by the user \(ledger \d+, \d{4}-\d\d-\d\d \d\d:\d\d UTC\); docs\/toy\/plan\.md=sha256:[0-9a-f]{64}\n/);
  assert.match(text, /- m1: not approved\n/);
  assert.match(text, /## Run facts\n\n- tier: M\n- depth: standard\n- base: [0-9a-f]{40}\n- forge: \d+\.\d+\.\d+\n- ui: no\n- milestones: 2\n/);
  assert.match(text, /## Findings\n\nNo findings were recorded\.\n/);
  assert.match(text, /## Final report\n\n- Ready for a pull request: no\n- Requirements: /);
  assert.match(text, /- Final verify: missing\n/);
  assert.match(text, /- The CI run: forge does not push\./);
  assert.ok(text.endsWith('\n'));
  assert.ok(!text.includes('\r'));
});

test('verifymd: same input, same bytes; every result comes from the records', async () => {
  const toy = make();
  walk.tasksDone(toy, ['T-001', 'T-002', 'T-003'], 1);
  const run = await walk.runCommand(toy, 'verify', (ctx) => verify.runWith(ctx, ['--milestone', 'M1'], { modules: walk.NO_MODULES, stage: 1 }));
  assert.strictEqual(run.code, 0);
  const file = path.join(toy.top, 'docs', 'toy', 'verify.md');
  const written = fs.readFileSync(file, 'utf8');
  const first = verifymd.render(ctxFor(toy.repo));
  const later = verifymd.render(ctxFor(toy.repo, { now: () => new Date('2031-05-06T07:08:09Z') }));
  assert.strictEqual(first, later);
  assert.strictEqual(first, written);
  assert.match(first, /- M1: green, run r-0001, tree [0-9a-f]{40}, for the current code\n {2}- state: green\n/);
  assert.match(first, / {2}- check: green 5 tests, 0 failed, 0 skipped\n/);
  assert.match(first, / {2}- diffcheck: skipped\n/);
  assert.match(first, /\| AC-001\.2 \| M1 \| unit \| green \| toy :: AC_001_2 refuses an empty text \(r-0001\) \|/);
  assert.match(first, /\| AC-002\.1 \| M1 \| manual \| manual \|  \|/);
  assert.match(first, /\| AC-003\.1 \| M2 \| e2e \| green \| toy :: AC-003\.1 exports the value \(r-0001\) \|/);
  assert.match(first, /- M1 observe: skipped \(r-0001\)/);
  assert.match(first, /- Ready for a pull request: no\n/);

  assert.deepStrictEqual(verifymd.write(ctxFor(toy.repo)), { path: file, changed: false });
  fs.writeFileSync(file, written + 'typed by hand\n');
  assert.deepStrictEqual(verifymd.write(ctxFor(toy.repo)), { path: file, changed: true });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), written);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp')), []);
  assert.throws(() => verifymd.render({}), (err) => err.code === 'ENOFEATURE');
});

test('verifymd: the adoption of another clone reads the run facts and the full hashes back', () => {
  const toy = make();
  const ctx = ctxFor(toy.repo);
  const read = require('../scripts/lib/adopt').readVerify(verifymd.render(ctx));
  const control = ctx.feature.control;
  assert.deepStrictEqual(read.facts, { tier: 'M', depth: 'standard', base: control.base.sha, forgeVersion: ctx.version, ui: false, milestones: 2 });
  assert.deepStrictEqual(read.approvals.map((row) => row.gate), ['spec', 'design', 'plan']);
  for (const row of read.approvals) {
    assert.deepStrictEqual(row.hashes, control.gates[row.gate].approved.hashes, row.gate);
    assert.match(row.date, /^\d{4}-\d\d-\d\d$/);
  }
});

test('verifymd: a weakened item that an approval covered stays in the record after the approval', () => {
  const toy = make();
  const ctx = ctxFor(toy.repo);
  assert.match(verifymd.render(ctx), /## Weakened\n\nWeakened checks: none\.\n/);
  ctx.append('weakened.explained', { key: 'w:d282ec', text: 'the import path | moved' });
  require('./helpers/store').approveFixture(ctx, 'm1', { tree: 'fixture' }, { weakenedKeys: ['w:d282ec', 'w:aa11bb'] });
  const text = verifymd.render(ctxFor(toy.repo));
  assert.match(text, /## Weakened\n\n\| key \| kind \| where \| reason \| state \|\n\|---\|---\|---\|---\|---\|\n\| w:d282ec \| [^|]+ \| [^|]+ \| the import path \/ moved \| approved at m1 \|\n\| w:aa11bb \| [^|]+ \| [^|]+ \| \(no reason\) \| approved at m1 \|\n/);
  assert.ok(!text.includes('Weakened checks: none.'));
});

test('verifymd: "Weakened checks: none." stands alone, never above an item', () => {
  const toy = make();
  toy.ctx = ctxFor(toy.repo);
  toy.ctx.append('test.reopened', { task: 'T-002', file: 'test/a.test.js', reason: 'the helper throws', decision: null });
  const part = verifymd.render(ctxFor(toy.repo)).split('## Weakened\n\n')[1].split('\n\n## ')[0];
  assert.match(part, /^- reopened test test\/a\.test\.js \(T-002\): the helper throws$/m);
  assert.ok(!part.includes('Weakened checks: none.'), part);
});

test('verifymd: without the report module of area 07 it writes its own short sections', () => {
  const toy = make();
  const finalreport = require('../scripts/lib/finalreport');
  const sections = finalreport.sections;
  finalreport.sections = () => { throw new Error('boom'); };
  try {
    const text = verifymd.render(ctxFor(toy.repo));
    assert.match(text, /## Findings\n\nNo finding is recorded\.\n/);
    toy.ctx = ctxFor(toy.repo);
    for (const [id, verdict] of [['FD-001', null], ['FD-002', 'refuted']]) {
      toy.ctx.append('finding.added', { id, source: 'review', round: 1, agent: 'reviewer', severity: 'minor', title: 'Problem', file: 'src/a.js', line: 1, proof: 'p', fp: id });
      if (verdict) toy.ctx.append('finding.judged', { id, verdict, note: 'n', by: 'verifier' });
      toy.ctx.append('finding.closed', { id, end: 'refuted', reason: 'no' });
    }
    assert.match(verifymd.render(ctxFor(toy.repo)), /- FD-001 minor rejected by Claude: Problem\n- FD-002 minor rejected by a verifier: Problem\n/);
    assert.match(text, /## Final report\n\n- final verify: not run\n- verdict: NOT DONE: \d+ of \d+ items open, \d+ not verified\n/);
  } finally {
    finalreport.sections = sections;
  }
});
