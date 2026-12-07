'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const hookio = require('../scripts/lib/hookio');

const LIB = path.resolve(__dirname, '../scripts/lib/hookio.js');

function child(body, stdin) {
  const code = `const hookio = require(${JSON.stringify(LIB)});\n${body}\nprocess.stdout.write('AFTER');`;
  const result = spawnSync(process.execPath, ['-e', code], { input: stdin === undefined ? '' : stdin, encoding: 'utf8', timeout: 20000 });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test('parseInput: an object, also with a BOM; anything else throws EHOOKINPUT', () => {
  assert.deepStrictEqual(hookio.parseInput('{"cwd":"/x"}'), { cwd: '/x' });
  assert.deepStrictEqual(hookio.parseInput('\uFEFF{"a":1}\r\n'), { a: 1 });
  for (const text of ['', '{', '[]', 'null', '"text"', '7']) {
    assert.throws(() => hookio.parseInput(text), { code: 'EHOOKINPUT' }, text);
  }
});

test('readInput reads stdin', () => {
  const ok = child('process.stdout.write(JSON.stringify(hookio.readInput()));process.exit(0);', '{"tool_name":"Edit"}');
  assert.deepStrictEqual([ok.status, ok.stdout], [0, '{"tool_name":"Edit"}']);
  const bad = child('try { hookio.readInput(); } catch (err) { process.stdout.write(err.code); process.exit(0); }', 'not json');
  assert.strictEqual(bad.stdout, 'EHOOKINPUT');
});

test('forms: pass and deny', () => {
  assert.deepStrictEqual(hookio.forms.pass(), { stdout: '', stderr: '', code: 0 });
  assert.deepStrictEqual(hookio.forms.deny('forge: no.\nSecond line.'), { stdout: '', stderr: 'forge: no. Second line.\n', code: 2 });
});

test('forms: an allow may carry a context text in the same object; an ask never does', () => {
  const form = hookio.forms.allow('forge: plain forgectl call', 'forge lesson L-1: text');
  assert.strictEqual(form.stdout.split('\n').length, 2);
  assert.deepStrictEqual(JSON.parse(form.stdout), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', permissionDecisionReason: 'forge: plain forgectl call', additionalContext: 'forge lesson L-1: text' },
  });
  for (const none of ['', undefined, null, 7]) {
    assert.deepStrictEqual(Object.keys(JSON.parse(hookio.forms.allow('a', none).stdout).hookSpecificOutput), ['hookEventName', 'permissionDecision', 'permissionDecisionReason']);
  }
  assert.strictEqual(JSON.parse(hookio.forms.ask('q', 'context').stdout).hookSpecificOutput.additionalContext, undefined);
});

test('forms: ask and allow are one PreToolUse JSON object on one line', () => {
  for (const kind of ['ask', 'allow']) {
    const form = hookio.forms[kind]('forge: why');
    assert.deepStrictEqual([form.code, form.stderr], [0, '']);
    assert.strictEqual(form.stdout.split('\n').length, 2);
    assert.deepStrictEqual(JSON.parse(form.stdout), {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: kind, permissionDecisionReason: 'forge: why' },
    });
  }
});

test('forms: block, context, text, system', () => {
  assert.deepStrictEqual(JSON.parse(hookio.forms.block('forge: files changed').stdout), { decision: 'block', reason: 'forge: files changed' });
  assert.deepStrictEqual(JSON.parse(hookio.forms.context('SubagentStart', 'line 1\nline 2').stdout), {
    hookSpecificOutput: { hookEventName: 'SubagentStart', additionalContext: 'line 1\nline 2' },
  });
  assert.strictEqual(hookio.forms.context('SubagentStart', 'a\nb').stdout.trim().split('\n').length, 1);
  assert.deepStrictEqual(hookio.forms.text('card line 1\ncard line 2\n'), { stdout: 'card line 1\ncard line 2\n', stderr: '', code: 0 });
  assert.deepStrictEqual(JSON.parse(hookio.forms.system('forge: done').stdout), { systemMessage: 'forge: done' });
  for (const name of ['block', 'context', 'text', 'system']) assert.strictEqual(hookio.forms[name]('x', 'y').code, 0);
});

test('every out function ends the process with its exit code', () => {
  const calls = { pass: "pass()", deny: "deny('forge: no')", ask: "ask('q')", allow: "allow('a')", block: "block('b')", context: "context('Stop', 'c')", text: "text('t')", system: "system('s')" };
  assert.deepStrictEqual(Object.keys(hookio.out).sort(), Object.keys(calls).sort());
  for (const name of Object.keys(calls)) {
    const result = child(`hookio.out.${calls[name]};`);
    assert.ok(!result.stdout.includes('AFTER'), name);
    assert.strictEqual(result.status, name === 'deny' ? 2 : 0, name);
  }
  const denied = child("hookio.out.deny('forge: no');");
  assert.deepStrictEqual([denied.stdout, denied.stderr], ['', 'forge: no\n']);
  assert.deepStrictEqual(child('hookio.out.pass();'), { status: 0, stdout: '', stderr: '' });
  assert.strictEqual(child("hookio.out.ask('why');").stdout, hookio.forms.ask('why').stdout);
});

test('a long text is written whole before the exit', () => {
  const result = child("hookio.out.text('x'.repeat(300000));");
  assert.strictEqual(result.stdout.length, 300001);
});

test('actor: main thread, modes and subagents', () => {
  assert.deepStrictEqual(hookio.actor({}), { isSubagent: false, agentType: null, mode: 'default', strict: false });
  assert.deepStrictEqual(hookio.actor(null), { isSubagent: false, agentType: null, mode: 'default', strict: false });
  for (const mode of ['default', 'acceptEdits', 'plan']) assert.strictEqual(hookio.actor({ permission_mode: mode }).strict, false, mode);
  for (const mode of ['auto', 'dontAsk', 'bypassPermissions']) assert.strictEqual(hookio.actor({ permission_mode: mode }).strict, true, mode);
  assert.deepStrictEqual(hookio.actor({ agent_id: 'a1', agent_type: 'forge:builder', permission_mode: 'acceptEdits' }), {
    isSubagent: true, agentType: 'forge:builder', mode: 'acceptEdits', strict: true,
  });
  assert.deepStrictEqual(hookio.actor({ agent_type: 'my-main-agent' }), { isSubagent: false, agentType: 'my-main-agent', mode: 'default', strict: false });
});
