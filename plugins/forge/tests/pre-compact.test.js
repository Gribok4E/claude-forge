'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const store = require('../scripts/lib/store');
const handler = require('../scripts/hooks/pre-compact');
const harness = require('./fixtures/02/harness');
const session = require('./fixtures/02/session-harness');

const made = [];
test.after(() => made.forEach((item) => item.cleanup()));

function armed(options) {
  const item = harness.armedRepo(options);
  made.push(item);
  return item;
}

function hook(item) {
  return harness.runHook('pre-compact', session.sample('PreCompact', item.top), { env: item.env });
}

test('armed: three lines of plain text, no JSON', () => {
  const item = armed();
  const result = hook(item);
  assert.deepStrictEqual([result.status, result.stderr], [0, '']);
  const lines = result.stdout.replace(/\n$/, '').split('\n');
  assert.strictEqual(lines.length, 3, result.stdout);
  assert.strictEqual(lines[0], 'forge is active: feature feat, phase discover.');
  assert.ok(lines[1].startsWith('Keep in the summary, word for word: every answer and decision of the user since '));
  assert.ok(lines[1].includes(' that is not yet in docs/feat/decisions.md; the current task id and its step; '));
  assert.strictEqual(lines[2], 'Do not write that a gate is approved or that work is done. Only forgectl status says that.');
  assert.throws(() => JSON.parse(result.stdout));
});

test('tier S: the decisions place is the part "Decisions" of spec.md, not decisions.md', () => {
  const item = armed({ tier: 'S' });
  const result = hook(item);
  assert.strictEqual(result.status, 0, result.stderr);
  const line = result.stdout.split('\n')[1];
  assert.ok(line.includes(' that is not yet in the part "Decisions" of docs/feat/spec.md; '), line);
  assert.ok(!line.includes('decisions.md'), line);
});

test('the task and the milestone are named in the build phase', () => {
  const item = armed();
  item.approveAll();
  store.append(item.ctx, 'gate.approved', { gate: 'plan', hashes: { 'docs/feat/plan.md': store.hashKey(item.top, 'docs/feat/plan.md') }, tree: null, lintSet: '1', milestones: 2 });
  store.append(item.ctx, 'task.started', { task: 'T-012', milestone: 1 });
  const call = session.call(handler, 'pre-compact', session.sample('PreCompact', item.top), item);
  assert.strictEqual(call.name, 'text');
  assert.strictEqual(call.stdout.split('\n')[0], 'forge is active: feature feat, phase build M1, task T-012.');
});

test('not armed, paused and quick: no output', () => {
  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(plain);
  const none = harness.runHook('pre-compact', session.sample('PreCompact', plain.top), { env: harness.hookEnv(path.join(plain.root, 'forge-home')) });
  assert.deepStrictEqual([none.status, none.stdout, none.stderr], [0, '', '']);
  const paused = armed();
  store.setState(paused.ctx, 'paused');
  const quick = armed({ kind: 'quick' });
  for (const item of [paused, quick]) {
    const result = hook(item);
    assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, '', '']);
    assert.strictEqual(session.call(handler, 'pre-compact', session.sample('PreCompact', item.top), item).name, 'pass');
  }
});
