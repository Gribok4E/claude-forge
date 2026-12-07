'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const store = require('../scripts/lib/store');
const roles = require('../scripts/lib/roles');
const handler = require('../scripts/hooks/subagent-start');
const harness = require('./fixtures/02/harness');
const session = require('./fixtures/02/session-harness');

const made = [];
test.after(() => made.forEach((item) => item.cleanup()));

function armed(options) {
  const item = harness.armedRepo(options);
  made.push(item);
  return item;
}

function textOf(item, more, map) {
  const call = session.call(handler, 'subagent-start', session.sample('SubagentStart', item.top, more), item, { load: session.loader(map) });
  assert.strictEqual(call.name, 'context');
  const parsed = JSON.parse(call.stdout);
  assert.strictEqual(parsed.hookSpecificOutput.hookEventName, 'SubagentStart');
  return parsed.hookSpecificOutput.additionalContext;
}

test('builder while locked: role text, the lock fact with the missing gates, the task pointer', () => {
  const item = armed();
  const lines = textOf(item).split('\n');
  assert.strictEqual(lines.length, 3);
  assert.strictEqual(lines[0], roles.text('builder', harness.PLUGIN_ROOT));
  assert.ok(lines[0].startsWith('forge role builder. '));
  assert.strictEqual(lines[1], 'Gate: code is locked until the user approves: spec, design, plan.');
  assert.strictEqual(lines[2], 'Task card: read the file of the `brief:` line in your prompt. The main session made it with forgectl brief builder --task <T>; you may not run brief. Use single forgectl calls and git -C <dir>; never cd && command.');
  assert.ok(lines[2].includes('forgectl brief builder --task <T>'), 'the pointer text of contracts section 6');
  assert.ok(!roles.cliAllowed('builder').includes('brief'), 'contracts section 5: no role runs brief');
});

test('the lock fact follows the state: open, one gate left, changed document', () => {
  const item = armed();
  for (const gate of ['spec', 'design']) require('./helpers/store').approveFixture(item.ctx, gate, [`docs/feat/${gate}.md`]);
  assert.ok(textOf(item).includes('\nGate: code is locked until the user approves: plan.\n'));
  require('./helpers/store').approveFixture(item.ctx, 'plan', ['docs/feat/plan.md']);
  assert.ok(textOf(item).includes('\nGate: code is open. Frozen tests of your task must not change.\n'));
  assert.ok(textOf(item, { agent_type: 'forge:designer' }).includes('\nGate: code is open.\n'));
  item.repo.write('docs/feat/design.md', '# Design\n\nchanged\n');
  assert.ok(textOf(item).includes('\nGate: code is locked again: docs/feat/design.md changed after the user approved gate design.\n'));
});

test('lessons: from lesson-deliver when it exists, else up to 5 lines of lessons.match, else none', () => {
  const item = armed();
  const delivered = textOf(item, null, { 'lesson-deliver': 'lesson-deliver' }).split('\n');
  assert.strictEqual(delivered[2], 'Lessons: [build] when a test needs the clock, inject it. (builder)');
  assert.ok(delivered[3].startsWith('Task card: '));
  const matched = textOf(item, null, { lessons: 'lessons' }).split('\n');
  assert.strictEqual(matched[2], 'Lessons: [discover] when the role is builder, keep the task small. | [build] one more line | three | four | five');
  assert.ok(!textOf(item).includes('Lessons'));
});

test('at most 1,500 characters: long lessons are cut, the role text and the pointer stay', () => {
  const item = armed();
  const text = textOf(item, { agent_type: 'forge:reviewer' }, { 'lesson-deliver': 'lesson-deliver' });
  assert.ok(text.length <= handler.MAX_CHARS, String(text.length));
  assert.ok(text.length > 1400);
  const lines = text.split('\n');
  assert.strictEqual(lines[0], roles.text('reviewer', harness.PLUGIN_ROOT));
  assert.ok(lines[2].endsWith('...'));
  assert.strictEqual(lines[3], 'Use single forgectl calls and git -C <dir>; never cd && command.');
});

test('a role without the CLI gets no pointer; an unknown forge agent gets the lock fact only', () => {
  const item = armed();
  const scout = textOf(item, { agent_type: 'forge:scout' }).split('\n');
  assert.strictEqual(scout.length, 2);
  assert.ok(scout[0].startsWith('forge role scout. '));
  assert.deepStrictEqual(textOf(item, { agent_type: 'forge:nobody' }).split('\n'), ['Gate: code is locked until the user approves: spec, design, plan.']);
});

test('a worktree that is not registered: the text names forgectl wt sync', () => {
  const item = armed();
  const agentTop = path.join(item.top, '.claude', 'worktrees', 'agent-a1');
  item.repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-a1', agentTop]);
  const lines = textOf(item, { cwd: agentTop }).split('\n');
  assert.strictEqual(lines[1], 'Worktree: not registered. First run: forgectl wt sync <sha from your prompt>');
  assert.ok(!lines.some((line) => line.startsWith('Gate:')), 'no lock fact before wt sync: the documents of this checkout are not the ones of the feature');
  assert.ok(lines[2].startsWith('Task card: '));
});

test('a worktree at an older commit that is not registered: no "locked again" line', () => {
  const item = armed();
  for (const gate of ['spec', 'design', 'plan']) require('./helpers/store').approveFixture(item.ctx, gate, [`docs/feat/${gate}.md`]);
  const base = item.repo.git(['rev-list', '--max-parents=0', 'HEAD']).split('\n')[0].trim();
  const agentTop = path.join(item.top, '.claude', 'worktrees', 'agent-a2');
  item.repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-a2', agentTop, base]);
  const text = textOf(item, { cwd: agentTop, agent_type: 'forge:test-author' });
  assert.ok(text.includes('Worktree: not registered. First run: forgectl wt sync <sha from your prompt>'), text);
  assert.ok(!text.includes('locked again') && !text.includes('Gate:'), text);
});

test('a changed document while a change is open: the lock fact names the change', () => {
  const item = armed();
  for (const gate of ['spec', 'design', 'plan']) require('./helpers/store').approveFixture(item.ctx, gate, [`docs/feat/${gate}.md`]);
  item.repo.write('docs/feat/spec.md', '# Spec\n\nchanged\n');
  const change = { current: () => ({ id: 'D-005', state: 'open' }) };
  const closed = { current: () => ({ id: 'D-005', state: 'closed' }) };
  const line = (lib) => handler.gateLine(require('../scripts/lib/resume').ctxOf(session.hOf('subagent-start', session.sample('SubagentStart', item.top), item), 'subagent-start'), 'builder', (name) => (name === 'changeimpact' ? lib : null));
  assert.strictEqual(line(change), 'Gate: code is locked: change D-005 is open (docs/feat/spec.md of gate spec). It opens when the user approves gate spec again.');
  assert.strictEqual(line(closed), 'Gate: code is locked again: docs/feat/spec.md changed after the user approved gate spec.');
  assert.strictEqual(line(null), 'Gate: code is locked again: docs/feat/spec.md changed after the user approved gate spec.');
  assert.strictEqual(line({ current: () => { throw new Error('x'); } }), 'Gate: code is locked again: docs/feat/spec.md changed after the user approved gate spec.');
});

test('hook process: exactly one JSON object; no output when not armed or paused', () => {
  const item = armed();
  const result = harness.runHook('subagent-start', session.sample('SubagentStart', item.top), { env: item.env });
  assert.deepStrictEqual([result.status, result.stderr], [0, '']);
  assert.strictEqual(result.stdout.trim().split('\n').length, 1);
  const parsed = JSON.parse(result.stdout);
  assert.deepStrictEqual(Object.keys(parsed), ['hookSpecificOutput']);
  assert.ok(parsed.hookSpecificOutput.additionalContext.startsWith('forge role builder. '));
  assert.ok(parsed.hookSpecificOutput.additionalContext.length <= 1500);

  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(plain);
  const none = harness.runHook('subagent-start', session.sample('SubagentStart', plain.top), { env: harness.hookEnv(path.join(plain.root, 'forge-home')) });
  assert.deepStrictEqual([none.status, none.stdout, none.stderr], [0, '', '']);
  const paused = armed();
  store.setState(paused.ctx, 'paused');
  const off = harness.runHook('subagent-start', session.sample('SubagentStart', paused.top), { env: paused.env });
  assert.deepStrictEqual([off.status, off.stdout, off.stderr], [0, '', '']);
});

test('a lessons library that throws adds nothing and does not stop the text', () => {
  const item = armed();
  const input = session.sample('SubagentStart', item.top);
  const load = (name) => (name === 'lesson-deliver' ? { subagentText() { throw new Error('boom'); } } : null);
  const call = session.call(handler, 'subagent-start', input, item, { load });
  assert.strictEqual(JSON.parse(call.stdout).hookSpecificOutput.additionalContext.split('\n').length, 3);
});
