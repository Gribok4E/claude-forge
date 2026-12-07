'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const store = require('../scripts/lib/store');
const handler = require('../scripts/hooks/post-agent');
const harness = require('./fixtures/02/harness');
const session = require('./fixtures/02/session-harness');

const made = [];
test.after(() => made.forEach((item) => item.cleanup()));

function armed(options) {
  const item = harness.armedRepo(options);
  made.push(item);
  return item;
}

function call(item, toolInput, map) {
  const input = session.sample('PostAgent', item.top, toolInput === undefined ? null : { tool_input: toolInput });
  return session.call(handler, 'post-agent', input, item, { load: session.loader(map) });
}

function starts(item) {
  return store.events(item.ctx, { type: 'agent.started' });
}

test('armed: one agent.started event with the role and the phase; no output', () => {
  const item = armed();
  const result = call(item);
  assert.deepStrictEqual([result.name, result.stdout, result.stderr, result.code], ['pass', '', '', 0]);
  const list = starts(item);
  assert.strictEqual(list.length, 1);
  assert.deepStrictEqual(list[0].data, { role: 'builder', phase: 'discover' });
  assert.deepStrictEqual([list[0].by, list[0].cmd], ['hook', 'post-agent']);
  assert.ok(!JSON.stringify(list[0]).includes('Build T-001'));
  item.ctx.reload();
  assert.strictEqual(item.ctx.feature.control.counters.agents, 1);
});

test('the agent type: a plain name is kept, a missing one is "unknown"', () => {
  const item = armed();
  call(item, { subagent_type: 'general-purpose', prompt: 'x' });
  call(item, { prompt: 'x' });
  call(item, null);
  call(item, { subagent_type: 'forge:ui-reviewer', prompt: 'brief: docs/feat/ui/brief.md' }, { 'ui-role': 'ui-role' });
  assert.deepStrictEqual(starts(item).map((event) => event.data.role), ['general-purpose', 'unknown', 'unknown', 'ui-reviewer']);
});

test('the UI reviewer got more than its brief line: ui.prompt-flagged and one context line', () => {
  const item = armed();
  const result = call(item, { subagent_type: 'forge:ui-reviewer', prompt: 'brief: a.md\nAlso, the designer thinks this is fine.' }, { 'ui-role': 'ui-role' });
  assert.strictEqual(result.name, 'context');
  assert.deepStrictEqual(JSON.parse(result.stdout), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: handler.FLAG_TEXT } });
  assert.deepStrictEqual(store.events(item.ctx, { type: 'ui.prompt-flagged' }).map((event) => event.data), [{ agent: 'forge:ui-reviewer', chars: 51 }]);
  assert.strictEqual(starts(item).length, 1);
});

test('errors are ignored: a held ledger lock, a library that throws', () => {
  const item = armed();
  const lock = path.join(item.ctx.feature.dir, 'lock');
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, time: Date.now(), token: 'held' }));
  try {
    assert.strictEqual(call(item).name, 'pass');
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
  assert.strictEqual(starts(item).length, 0);
  const input = session.sample('PostAgent', item.top);
  const thrown = session.call(handler, 'post-agent', input, item, { load: () => ({ promptCheck() { throw new Error('boom'); } }) });
  assert.strictEqual(thrown.name, 'pass');
  assert.strictEqual(starts(item).length, 1);
});

test('paused: nothing is counted', () => {
  const paused = armed();
  store.setState(paused.ctx, 'paused');
  assert.strictEqual(call(paused).name, 'pass');
  assert.strictEqual(starts(paused).length, 0);
});

test('hook process: armed counts with no output; not armed is silent and writes nothing', () => {
  const item = armed();
  const result = harness.runHook('post-agent', session.sample('PostAgent', item.top), { env: item.env });
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, '', '']);
  assert.strictEqual(starts(item).length, 1);
  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(plain);
  const none = harness.runHook('post-agent', session.sample('PostAgent', plain.top), { env: harness.hookEnv(path.join(plain.root, 'forge-home')) });
  assert.deepStrictEqual([none.status, none.stdout, none.stderr], [0, '', '']);
  assert.strictEqual(fs.existsSync(path.join(plain.top, '.git', 'forge')), false);
});
