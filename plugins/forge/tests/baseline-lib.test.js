'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const { isolateGit } = require('./helpers/store');
const baseline = require('../scripts/lib/baseline');
const plandoc = require('../scripts/lib/plandoc');
const hash = require('../scripts/lib/hash');
const docs = require('./fixtures/04-design-plan-tiers/docs');
const { makeWorld } = require('./fixtures/04-design-plan-tiers/world');

isolateGit();

const worlds = [];
test.after(() => worlds.forEach((world) => world.repo.cleanup()));

function world(options) {
  const made = makeWorld(options);
  worlds.push(made);
  return made;
}

function result(tests) {
  const list = tests.map(([className, name, outcome]) => ({ name, className, outcome, durationMs: 1, message: null }));
  const count = (outcome) => list.filter((item) => item.outcome === outcome).length;
  return { format: 'trx', total: list.length, passed: count('passed'), failed: count('failed'), skipped: count('skipped'), durationMs: 5, tests: list, warnings: [] };
}

const RUN = result([['OrderTests', 'Adds', 'passed'], ['OrderTests', 'Rounds_half_up', 'failed'], ['MailTests', 'Sends', 'skipped'], ['ClockTests', 'Ticks', 'passed']]);
const BLOCK = plandoc.verifyBlock(docs.PLAN);

test('baseline: read gives null without a record and for a broken file; write stores v, at and forge', () => {
  const w = world();
  assert.strictEqual(baseline.read(w.ctx), null);
  assert.ok(baseline.file(w.ctx).startsWith(w.ctx.feature.dir) && baseline.jobFile(w.ctx).endsWith('baseline.job.json'));
  const stored = baseline.write(w.ctx, { kind: 'run', status: 'ok', baseSha: 'abc' });
  assert.deepStrictEqual([stored.v, stored.kind, stored.forge, typeof stored.at], [1, 'run', w.ctx.version, 'string']);
  assert.deepStrictEqual(baseline.read(w.ctx), stored);
  fs.writeFileSync(baseline.file(w.ctx), '{ broken');
  assert.strictEqual(baseline.read(w.ctx), null);
  fs.writeFileSync(baseline.file(w.ctx), '[1]');
  assert.strictEqual(baseline.read(w.ctx), null);
  assert.throws(() => baseline.read({}), (err) => err.code === 'ENOFEATURE');
});

test('baseline: isFresh needs a record for this base commit and this verify block', () => {
  const w = world();
  const base = w.ctx.feature.control.base.sha;
  assert.deepStrictEqual(baseline.isFresh(w.ctx, BLOCK), { ok: false, reason: 'no baseline is recorded' });
  baseline.write(w.ctx, { kind: 'run', status: 'ok', baseSha: base, verifyHash: baseline.verifyHash(BLOCK) });
  assert.deepStrictEqual(baseline.isFresh(w.ctx, BLOCK), { ok: true, reason: null });
  assert.deepStrictEqual(baseline.isFresh(w.ctx, BLOCK.replace(/\n/g, '\r\n')), { ok: true, reason: null }, 'CRLF is the same block');
  assert.deepStrictEqual(baseline.isFresh(w.ctx, BLOCK.replace('./dev test', './dev test --fast')), { ok: false, reason: 'the verify block changed after the baseline run' });
  assert.deepStrictEqual(baseline.isFresh(w.ctx, null), { ok: false, reason: 'the verify block changed after the baseline run' });
  baseline.write(w.ctx, { kind: 'run', status: 'ok', baseSha: 'f'.repeat(40), verifyHash: baseline.verifyHash(BLOCK) });
  assert.deepStrictEqual(baseline.isFresh(w.ctx, BLOCK), { ok: false, reason: 'the base commit changed after the baseline run' });
  baseline.write(w.ctx, baseline.emptyRecord(base));
  assert.deepStrictEqual(baseline.isFresh(w.ctx, 'any block'), { ok: true, reason: null }, 'an empty baseline has no verify block');
  assert.strictEqual(baseline.verifyHash(BLOCK), hash.docHash(BLOCK));
});

test('baseline: outside names failed and skipped tests that the baseline does not explain', () => {
  const record = { kind: 'run', failed: ['OrderTests.Rounds_half_up'], skipped: [], flaky: ['MailTests.Sends'] };
  assert.deepStrictEqual(baseline.outside(RUN, record), { failed: [], skipped: [] });
  assert.deepStrictEqual(baseline.outside(RUN, { kind: 'run', failed: [], skipped: ['MailTests.Sends'], flaky: [] }), { failed: ['OrderTests.Rounds_half_up'], skipped: [] });
  assert.deepStrictEqual(baseline.outside(RUN, { kind: 'run' }), { failed: ['OrderTests.Rounds_half_up'], skipped: ['MailTests.Sends'] });
  const all = { failed: ['OrderTests.Rounds_half_up'], skipped: ['MailTests.Sends'] };
  assert.deepStrictEqual(baseline.outside(RUN, Object.assign({}, record, { kind: 'empty' })), all, 'kind empty: every failed and skipped test is outside');
  assert.deepStrictEqual(baseline.outside(RUN, null), all);
  assert.deepStrictEqual(baseline.outside({}, record), { failed: [], skipped: [] });
  assert.deepStrictEqual([baseline.testName({ name: 'Adds', className: 'OrderTests' }), baseline.testName({ name: 'plain', className: null }), baseline.testName({ name: 'A.B.Adds', className: 'A.B' })],
    ['OrderTests.Adds', 'plain', 'A.B.Adds']);
});

test('baseline: judge: two equal runs are ok; failed and skipped tests are the known state', () => {
  const verdict = baseline.judge({ runs: [RUN, RUN], exits: [1, 1], mutates: [], cannotRun: [] });
  assert.deepStrictEqual(verdict, { status: 'ok', reason: null, runs: 2, total: 4, passed: 2, failed: ['OrderTests.Rounds_half_up'], skipped: ['MailTests.Sends'], flaky: [],
    seen: ['ClockTests.Ticks', 'MailTests.Sends', 'OrderTests.Adds', 'OrderTests.Rounds_half_up'], mutates: [], level: 'full', cannotRun: [] });
  assert.deepStrictEqual(baseline.judge({ runs: [RUN, RUN], exits: [0, 0], cannotRun: ['Legacy.Web.Tests'] }).level, 'partial');
});

test('baseline: judge: zero tests is red; a mutating command is red; a failed command without a failed test is red', () => {
  const none = result([]);
  assert.deepStrictEqual([baseline.judge({ runs: [none, none], exits: [0, 0] }).status, baseline.judge({ runs: [none, none], exits: [0, 0] }).reason], ['red', 'no tests ran']);
  assert.deepStrictEqual(baseline.judge({ runs: [], exits: [0] }).reason, 'no tests ran');
  assert.deepStrictEqual(baseline.judge({ runs: [RUN, none], exits: [0, 0] }).reason, 'no tests ran', 'one empty run is enough');
  assert.deepStrictEqual(baseline.judge({ runs: [none, none], exits: [7, 7] }).reason, 'the command crashed (exit 7) and no tests ran');
  assert.deepStrictEqual(baseline.judge({ runs: [none, none], exits: [0, 0], files: [1, 1] }).status, 'ok', 'a result file with 0 tests and exit 0 is an empty known state');
  assert.deepStrictEqual(baseline.judge({ runs: [none, none], exits: [0, 0], files: [1, 0] }).reason, 'no tests ran', 'every run needs its result file');
  assert.deepStrictEqual(baseline.judge({ runs: [RUN, none], exits: [0, 0], files: [1, 1] }).reason, 'no tests ran', 'one empty run beside a full run is red');
  assert.deepStrictEqual(baseline.judge({ runs: [none, none], exits: [0, 124], files: [1, 1] }).reason, 'no tests ran');
  const mutating = baseline.judge({ runs: [RUN, RUN], exits: [0, 0], mutates: ['src/b.cs', 'src/a.cs'] });
  assert.deepStrictEqual([mutating.status, mutating.reason, mutating.mutates], ['red', 'command changes tracked files: use its check form', ['src/a.cs', 'src/b.cs']]);
  const green = result([['OrderTests', 'Adds', 'passed']]);
  assert.deepStrictEqual(baseline.judge({ runs: [green, green], exits: [0, 2] }).reason, 'command failed without a test result');
  assert.strictEqual(baseline.judge({ runs: [green, green], exits: [0, 0] }).status, 'ok');
});

test('baseline: judge: a test with a different outcome in the two runs is flaky, not failed', () => {
  const second = result([['OrderTests', 'Adds', 'passed'], ['OrderTests', 'Rounds_half_up', 'failed'], ['MailTests', 'Sends', 'skipped'], ['ClockTests', 'Ticks', 'failed']]);
  const verdict = baseline.judge({ runs: [RUN, second], exits: [1, 1] });
  assert.deepStrictEqual([verdict.status, verdict.flaky, verdict.failed], ['ok', ['ClockTests.Ticks'], ['OrderTests.Rounds_half_up']]);
  assert.deepStrictEqual(baseline.flakyOf(RUN, result(RUN.tests.slice(0, 3).map((item) => [item.className, item.name, item.outcome]))), ['ClockTests.Ticks'], 'a test of one run only is flaky');
  assert.deepStrictEqual(baseline.outside(second, Object.assign({ kind: 'run' }, verdict)), { failed: [], skipped: [] });
});

test('baseline: emptyRecord and eventData', () => {
  const empty = baseline.emptyRecord('abc');
  assert.deepStrictEqual([empty.kind, empty.status, empty.level, empty.baseSha, empty.total], ['empty', 'ok', 'empty', 'abc', 0]);
  assert.deepStrictEqual(baseline.eventData(empty), { ok: true, status: 'ok', total: 0, failed: 0, skipped: 0, flaky: 0, level: 'empty', warnings: 0 });
  const red = Object.assign(baseline.judge({ runs: [RUN, RUN], exits: [0, 0], mutates: ['a'] }), { warnings: 3 });
  assert.deepStrictEqual(baseline.eventData(red), { ok: false, status: 'red', total: 4, failed: 1, skipped: 1, flaky: 0, level: 'full', warnings: 3 });
  assert.deepStrictEqual(baseline.LEVELS, ['full', 'partial', 'none', 'empty']);
});

test('baseline: the event data is accepted by the store as baseline.recorded', () => {
  const w = world();
  const seq = w.ctx.append('baseline.recorded', baseline.eventData(baseline.emptyRecord(w.ctx.feature.control.base.sha))).seq;
  assert.ok(seq > 0);
});
