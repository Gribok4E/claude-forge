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

const HEADINGS = ['Approvals', 'Evidence', 'Coverage', 'Signals', 'Cold start', 'Planted faults', 'Weakened', 'Findings', 'Not verified', 'Final report'];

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
  assert.match(text, /- plan: approved by the user \(ledger \d+, \d{4}-\d\d-\d\d \d\d:\d\d UTC\)/);
  assert.match(text, /- m1: not approved/);
  assert.match(text, /- final verify: not run/);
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
  assert.match(first, /- verdict: NOT DONE: \d+ of \d+ items open, \d+ not verified/);

  assert.deepStrictEqual(verifymd.write(ctxFor(toy.repo)), { path: file, changed: false });
  fs.writeFileSync(file, written + 'typed by hand\n');
  assert.deepStrictEqual(verifymd.write(ctxFor(toy.repo)), { path: file, changed: true });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), written);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith('.tmp')), []);
  assert.throws(() => verifymd.render({}), (err) => err.code === 'ENOFEATURE');
});
