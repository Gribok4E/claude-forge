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

const CHECKER_TEXT = [
  'blocker | contradiction | AC-001.1, BR-014.3 | A voided invoice is both in and out of the file. | Which one wins?',
  '- default | untestable | `AC-002.1` | The rounding is not named. | half up',
  '| note | blank | R-003 | No owner. | none |',
  'Questions: none',
].join('\n');

const CHECKER_ROWS = [
  { severity: 'blocker', kind: 'contradiction', ids: 'AC-001.1, BR-014.3', scenario: 'A voided invoice is both in and out of the file.', ask: 'Which one wins?' },
  { severity: 'default', kind: 'untestable', ids: 'AC-002.1', scenario: 'The rounding is not named.', ask: 'half up' },
  { severity: 'note', kind: 'blank', ids: 'R-003', scenario: 'No owner.', ask: 'none' },
];

test('BK-101: a spec-checker stores its output rows as the event checker.rows; other roles and a missing text store nothing', () => {
  const item = armed();
  assert.strictEqual(call(item, { agent_type: 'forge:spec-checker', last_assistant_message: CHECKER_TEXT }).name, 'pass');
  const stored = events(item, 'checker.rows');
  assert.strictEqual(stored.length, 1);
  assert.deepStrictEqual(stored[0].rows, CHECKER_ROWS);
  assert.deepStrictEqual([stored[0].role, stored[0].agentId, stored[0].gate], ['spec-checker', 'a-1', 'spec']);
  call(item, { agent_type: 'forge:reviewer', last_assistant_message: CHECKER_TEXT });
  call(item, { agent_type: 'forge:spec-checker' });
  assert.strictEqual(events(item, 'checker.rows').length, 1);
  call(item, { agent_type: 'forge:spec-checker', last_assistant_message: 'No finding.\nQuestions: none' });
  assert.deepStrictEqual(events(item, 'checker.rows')[1].rows, [], 'a run with no row clears the older rows');
});

test('BK-101: without last_assistant_message the rows come from the last assistant text of agent_transcript_path', () => {
  const item = armed();
  const file = path.join(item.repo.root, 'agent-transcript.jsonl');
  const lines = [
    { type: 'user', message: { content: [{ type: 'text', text: 'brief: x' }] } },
    { type: 'assistant', message: { content: [{ type: 'text', text: CHECKER_TEXT }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read' }] } },
  ];
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
  call(item, { agent_type: 'forge:spec-checker', agent_transcript_path: file });
  assert.deepStrictEqual(events(item, 'checker.rows')[0].rows, CHECKER_ROWS);
});
