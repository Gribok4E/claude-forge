'use strict';
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const helper = require('./helpers/store');
const store = require('../scripts/lib/store');
const harness = require('./fixtures/02/harness');
const session = require('./fixtures/02/session-harness');

const made = [];
test.after(() => made.forEach((item) => item.cleanup()));

function armed(options) {
  const item = harness.armedRepo(options);
  made.push(item);
  return item;
}

function write(item, agent, rel) {
  return harness.runHook('pre-write', {
    session_id: helper.SESSION, prompt_id: 'p-' + rel, cwd: item.top, hook_event_name: 'PreToolUse', permission_mode: 'default',
    tool_name: 'Write', tool_input: { file_path: path.join(item.top, ...rel.split('/')), content: 'x' }, agent_id: 'a-1', agent_type: agent,
  }, { env: item.env });
}

function shell(item, agent, command) {
  const actor = agent ? { agent_id: 'a-1', agent_type: agent } : {};
  return harness.runHook('pre-shell', Object.assign({
    session_id: helper.SESSION, prompt_id: 'p-1', cwd: item.top, hook_event_name: 'PreToolUse', permission_mode: 'default',
    tool_name: 'Bash', tool_input: { command },
  }, actor), { env: item.env });
}

function denied(result, start, label) {
  assert.deepStrictEqual([result.status, result.stdout], [2, ''], label + ': ' + result.stderr);
  assert.ok(result.stderr.startsWith(start), label + ': ' + result.stderr);
  assert.strictEqual(result.stderr.trim().split('\n').length, 1, label);
}

function passed(result, label) {
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, '', ''], label);
}

test('the modules that the hooks load by name exist in this plugin with the called functions', () => {
  const calls = {
    done: ['stopLine'], taskloop: ['builderStop', 'commitCheck', 'testAuthorMayWrite'], attack: ['writeLimit', 'denyText'],
    'ui-role': ['cliCheck', 'writeCheck', 'promptCheck'], gitrules: ['checkCommitCommand'], created: ['list'], pathcheck: ['findForeign'],
    'lesson-deliver': ['subagentText', 'jit'], wtmark: ['readMark'], verifymd: ['write'], bg: ['startGateJobs'], diffcheck: ['weakenedOpen'],
    secretscan: ['scanStaged', 'denyText'], catalogue: ['roleText', 'load'],
  };
  for (const name of Object.keys(calls)) {
    const lib = require('../scripts/lib/' + name);
    for (const fn of calls[name]) assert.strictEqual(typeof lib[fn], 'function', `${name}.${fn}`);
  }
});

test('pre-write with the real limits of areas 05, 09b and 10', () => {
  const item = armed({ branch: 'feature/feat' });
  item.approveAll();
  denied(write(item, 'forge:attacker', 'src/a.cs'), 'forge: the attacker writes ', 'attacker');
  passed(write(item, 'forge:saboteur', 'docs/feat/.forge-in/faults.json'), 'the fault file');
  denied(write(item, 'forge:saboteur', 'src/a.cs'), 'forge: the saboteur writes only docs/feat/.forge-in/faults.json.', 'saboteur');
  denied(write(item, 'forge:test-author', 'src/a.cs'), 'forge: role test-author may not write src/a.cs.', 'test author');
  denied(write(item, 'forge:designer', 'docs/feat/ui/review/r.html'), 'forge: a designer does not write the review folder.', 'designer');
  passed(write(item, 'forge:designer', 'docs/feat/ui/kit/a.html'), 'the kit');
  denied(write(item, 'forge:ui-reviewer', 'docs/feat/ui/kit/a.html'), 'forge: the UI reviewer writes only ', 'reviewer');
  passed(write(item, 'forge:builder', 'src/a.cs'), 'builder');
  const rules = store.events(item.ctx, { type: 'gate.denied' }).map((event) => event.data.rule);
  assert.deepStrictEqual([...new Set(rules)], ['G-ROLE']);
});

test('pre-shell with the real role checks: the role list, the UI check of area 10, no shell for the attacker', () => {
  const item = armed({ branch: 'feature/feat' });
  item.approveAll();
  denied(shell(item, 'forge:attacker', 'ls'), 'forge: role attacker runs no shell command here.', 'attacker');
  denied(shell(item, 'forge:saboteur', 'ls'), 'forge: role saboteur runs no shell command here.', 'saboteur');
  denied(shell(item, 'forge:designer', 'forgectl ui feedback'), 'forge: a designer runs only ', 'designer');
  passed(shell(item, 'forge:ui-reviewer', 'forgectl ui packet 1'), 'ui packet');
  for (const role of ['builder', 'test-author', 'reviewer', 'designer', 'ui-reviewer']) {
    denied(shell(item, 'forge:' + role, 'forgectl deep start final'), `forge: role ${role} may not run "forgectl deep".`, role);
  }
  denied(shell(item, 'forge:builder', 'forgectl brief builder --task T-001'), 'forge: role builder may not run "forgectl brief".', 'brief');
});

test('an open task with the real task loop: the commit is refused and the builder is blocked at its stop', () => {
  const item = armed({ branch: 'feature/feat' });
  item.approveAll();
  store.append(item.ctx, 'task.started', { task: 'T-001', milestone: 1 });
  item.repo.write('src/new.cs', 'class New {}\n');
  item.repo.git(['add', 'src/new.cs']);
  denied(shell(item, null, 'git commit -m "T-001 add"'), 'forge: T-001 ', 'commit');
  const stop = harness.runHook('subagent-stop', session.sample('SubagentStop', item.top), { env: item.env });
  assert.deepStrictEqual([stop.status, stop.stderr], [0, '']);
  const said = JSON.parse(stop.stdout);
  assert.deepStrictEqual(Object.keys(said), ['decision', 'reason']);
  assert.strictEqual(said.decision, 'block');
  assert.match(said.reason, /^forge: T-001 has no green record\./);
  assert.deepStrictEqual(store.events(item.ctx, { type: 'agent.stopped' }).map((event) => event.data.task), ['T-001']);
});

test('Stop in the finish phase with the real done list: one systemMessage with the verdict', () => {
  const item = armed({ tier: 'S' });
  helper.approveFixture(item.ctx, 'spec', ['docs/feat/spec.md']);
  const early = harness.runHook('stop', session.sample('Stop', item.top), { env: item.env });
  assert.deepStrictEqual([early.status, early.stdout, early.stderr], [0, '', ''], 'phase build: no done line');
  store.append(item.ctx, 'verify.recorded', { scope: 'final', verdict: 'green', tree: 'tree-1' });
  const result = harness.runHook('stop', session.sample('Stop', item.top), { env: item.env });
  assert.deepStrictEqual([result.status, result.stderr], [0, '']);
  const said = JSON.parse(result.stdout);
  assert.deepStrictEqual(Object.keys(said), ['systemMessage']);
  assert.match(said.systemMessage, /^forge: (NOT DONE|DONE[A-Z ]*): .+\. forgectl done$/);
  assert.strictEqual(said.systemMessage.split('\n').length, 1);
});

test('SubagentStart with the real lessons and catalogue: one context of at most 1,500 characters', () => {
  const item = armed({ branch: 'feature/feat' });
  const result = harness.runHook('subagent-start', session.sample('SubagentStart', item.top), { env: item.env });
  assert.deepStrictEqual([result.status, result.stderr], [0, '']);
  const text = JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  assert.ok(text.length <= 1500, String(text.length));
  assert.match(text, /^forge role builder\. /);
  assert.match(text, /\nGate: code is locked until the user approves: spec, design, plan\.\n/);
  assert.match(text, /you may not run brief\. Use single forgectl calls and git -C <dir>; never cd && command\.$/);
});

test('PostToolUse Agent with the real prompt check of area 10: the flag event and the context line', () => {
  const item = armed();
  const input = session.sample('PostAgent', item.top, { tool_input: { subagent_type: 'forge:ui-reviewer', prompt: 'brief: a.md\nAlso, the designer thinks this is fine.' } });
  const result = harness.runHook('post-agent', input, { env: item.env });
  assert.deepStrictEqual([result.status, result.stderr], [0, '']);
  assert.match(JSON.parse(result.stdout).hookSpecificOutput.additionalContext, /^forge: the UI reviewer got more than its brief line\./);
  assert.deepStrictEqual(store.events(item.ctx, { type: 'ui.prompt-flagged' }).map((event) => event.data), [{ agent: 'forge:ui-reviewer', chars: 51 }]);
  const plain = harness.runHook('post-agent', session.sample('PostAgent', item.top, { tool_input: { subagent_type: 'forge:ui-reviewer', prompt: 'brief: a.md' } }), { env: item.env });
  assert.deepStrictEqual([plain.status, plain.stdout, plain.stderr], [0, '', '']);
});
