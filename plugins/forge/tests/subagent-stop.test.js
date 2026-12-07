'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const store = require('../scripts/lib/store');
const hookstate = require('../scripts/lib/hookstate');
const handler = require('../scripts/hooks/subagent-stop');
const harness = require('./fixtures/02/harness');
const session = require('./fixtures/02/session-harness');

const made = [];
test.after(() => made.forEach((item) => item.cleanup()));

function armed(options) {
  const item = harness.armedRepo(options);
  made.push(item);
  return item;
}

function call(item, more, map) {
  return session.call(handler, 'subagent-stop', session.sample('SubagentStop', item.top, more), item, { load: session.loader(map) });
}

function events(item, type) {
  return store.events(item.ctx, { type }).map((event) => event.data);
}

const NO_GREEN = 'forge: T-012 has no green record. Run forgectl task green T-012 and commit, or report why you stop.';

test('builder without a green record: one block with the text of area 05, then a pass with stop_hook_active', () => {
  const item = armed();
  item.approveAll();
  const first = call(item, null, { taskloop: 'taskloop' });
  assert.strictEqual(first.name, 'block');
  assert.deepStrictEqual(JSON.parse(first.stdout), { decision: 'block', reason: NO_GREEN });
  const second = call(item, { stop_hook_active: true }, { taskloop: 'taskloop' });
  assert.deepStrictEqual([second.name, second.stdout, second.code], ['pass', '', 0]);
  assert.deepStrictEqual(events(item, 'agent.stopped'), [
    { role: 'builder', task: 'T-012', status: 'no-green', blocked: true },
    { role: 'builder', task: 'T-012', status: 'no-green', blocked: false },
  ]);
});

test('builderCheck of scripts/lib/task.js: the text B-NOGREEN with the task id', () => {
  const item = armed();
  item.approveAll();
  const blocked = call(item, null, { task: 'task' });
  assert.strictEqual(JSON.parse(blocked.stdout).reason, 'forge: task T-007 has no green record. Run: forgectl task green T-007 . If it cannot go green, say why in your final message and stop.');
  fs.writeFileSync(path.join(item.ctx.feature.dir, 'fixture-green'), '');
  assert.strictEqual(call(item, null, { task: 'task' }).name, 'pass');
  assert.deepStrictEqual(events(item, 'agent.stopped').map((data) => [data.status, data.blocked]), [['no-green', true], ['ok', false]]);
});

test('builder with a green record, a missing module, a module that throws, another role: pass', () => {
  const item = armed();
  item.approveAll();
  assert.strictEqual(call(item, null, {}).name, 'pass');
  assert.strictEqual(call(item, { agent_type: 'forge:reviewer' }, { taskloop: 'taskloop' }).name, 'pass');
  assert.strictEqual(call(item, { agent_type: 'general-purpose' }, { taskloop: 'taskloop' }).name, 'pass');
  fs.writeFileSync(path.join(item.ctx.feature.dir, 'fixture-throw'), '');
  assert.strictEqual(call(item, null, { taskloop: 'taskloop' }).name, 'pass');
  fs.rmSync(path.join(item.ctx.feature.dir, 'fixture-throw'));
  fs.writeFileSync(path.join(item.ctx.feature.dir, 'fixture-green'), '');
  assert.strictEqual(call(item, null, { taskloop: 'taskloop' }).name, 'pass');
  assert.deepStrictEqual(events(item, 'agent.stopped').map((data) => data.role), ['builder', 'reviewer', 'builder', 'builder']);
});

test('any agent before code unlocks: changed files block once, are marked and written to the ledger', () => {
  const item = armed();
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  const first = call(item, { agent_type: 'general-purpose' });
  assert.strictEqual(first.name, 'block');
  const reason = JSON.parse(first.stdout).reason;
  assert.ok(reason.startsWith('forge: these files outside docs/feat/ changed while code is locked (before the first approval that unlocks code): src/Routes.cs. Report them to the user'), reason);
  assert.deepStrictEqual(events(item, 'changed.reported'), [{ where: 'subagent-stop', files: ['src/Routes.cs'], blocked: true }]);
  assert.deepStrictEqual(Object.keys(hookstate.read(item.ctx.feature.dir).reported), ['src/Routes.cs']);
  assert.strictEqual(call(item, { agent_type: 'general-purpose', stop_hook_active: true }).name, 'pass');
  assert.strictEqual(call(item, { agent_type: 'general-purpose', agent_id: 'a-2' }).name, 'pass');
  assert.strictEqual(events(item, 'changed.reported').length, 1);
  assert.deepStrictEqual(events(item, 'agent.stopped'), []);
});

test('stop_hook_active never blocks, also with changed files and no green record', () => {
  const item = armed();
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  const result = call(item, { stop_hook_active: true }, { taskloop: 'taskloop' });
  assert.strictEqual(result.name, 'pass');
  assert.deepStrictEqual(events(item, 'changed.reported'), []);
});

test('after code was open the changed-files check does not run', () => {
  const item = armed();
  item.approveAll();
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  assert.strictEqual(call(item, { agent_type: 'forge:reviewer' }).name, 'pass');
});

test('hook process: one JSON object for a block; silence when not armed, paused, or while a merge runs', () => {
  const item = armed();
  item.repo.write('src/Routes.cs', 'class Routes {}\n');
  fs.writeFileSync(path.join(item.top, '.git', 'MERGE_HEAD'), '0'.repeat(40) + '\n');
  const busy = harness.runHook('subagent-stop', session.sample('SubagentStop', item.top), { env: item.env });
  assert.deepStrictEqual([busy.status, busy.stdout, busy.stderr], [0, '', '']);
  fs.rmSync(path.join(item.top, '.git', 'MERGE_HEAD'));
  const result = harness.runHook('subagent-stop', session.sample('SubagentStop', item.top), { env: item.env });
  assert.deepStrictEqual([result.status, result.stderr], [0, '']);
  assert.strictEqual(result.stdout.trim().split('\n').length, 1);
  assert.deepStrictEqual(Object.keys(JSON.parse(result.stdout)), ['decision', 'reason']);

  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(plain);
  plain.write('b.txt', 'b\n');
  const none = harness.runHook('subagent-stop', session.sample('SubagentStop', plain.top), { env: harness.hookEnv(path.join(plain.root, 'forge-home')) });
  assert.deepStrictEqual([none.status, none.stdout, none.stderr], [0, '', '']);
  const paused = armed();
  paused.repo.write('src/Routes.cs', 'x\n');
  store.setState(paused.ctx, 'paused');
  const off = harness.runHook('subagent-stop', session.sample('SubagentStop', paused.top), { env: paused.env });
  assert.deepStrictEqual([off.status, off.stdout, off.stderr], [0, '', '']);
});

test('hook process with the library of area 05 in the plugin: the builder is blocked', () => {
  const item = armed();
  item.approveAll();
  const copy = session.copyWith({ taskloop: 'taskloop' });
  try {
    const result = harness.runHook('subagent-stop', session.sample('SubagentStop', item.top), { env: item.env, entry: copy.entry });
    assert.deepStrictEqual(JSON.parse(result.stdout), { decision: 'block', reason: NO_GREEN });
  } finally {
    copy.cleanup();
  }
});
