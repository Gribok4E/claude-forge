'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const harness = require('./fixtures/02/harness');
const preSkill = require('../scripts/hooks/pre-skill');

const K_SKILL = 'forge: /forge:approve, /forge:pause and /forge:lessons work only when the user types them. Do not call them with the Skill tool. Show the summary and stop.';

let box;
let env;
test.before(() => {
  box = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge pre-skill ')));
  env = harness.hookEnv(path.join(box, 'forge-home'));
});
test.after(() => { fs.rmSync(box, { recursive: true, force: true }); });

function hook(skill, more) {
  const input = Object.assign({ session_id: 's-1', prompt_id: 'p-1', cwd: box, hook_event_name: 'PreToolUse', permission_mode: 'default', tool_name: 'Skill', tool_input: { skill } }, more);
  return harness.runHook('pre-skill', input, { env });
}

function unit(skill) {
  const calls = [];
  const out = { deny: (text) => calls.push(['deny', text]), pass: () => calls.push(['pass']) };
  preSkill.run({ input: { tool_input: skill === undefined ? null : { skill } }, out });
  return calls;
}

test('the handler contract: blocking, runs in every project', () => {
  assert.strictEqual(preSkill.blocking, true);
  assert.strictEqual(preSkill.scope, 'always');
  assert.strictEqual(preSkill.messages['K-SKILL'], K_SKILL);
});

test('hook: the three typed-only commands are denied with K-SKILL, outside any repo too', () => {
  for (const skill of ['forge:approve', 'forge:pause', 'forge:lessons']) {
    const r = hook(skill, { tool_input: { skill, args: 'spec' } });
    assert.deepStrictEqual([skill, r.status, r.stdout, r.stderr], [skill, 2, '', K_SKILL + '\n']);
  }
});

test('hook: a subagent and every permission mode get the same deny', () => {
  for (const more of [{ agent_id: 'a-1', agent_type: 'forge:builder' }, { permission_mode: 'bypassPermissions' }, { permission_mode: 'auto' }]) {
    const r = hook('forge:approve', more);
    assert.deepStrictEqual([r.status, r.stdout, r.stderr], [2, '', K_SKILL + '\n']);
  }
});

test('hook: other forge skills and skills of other plugins pass with no output', () => {
  for (const skill of ['forge:start', 'forge:status', 'forge:approve-all', 'other:approve', 'approve', 'pause', 'lessons', '']) {
    const r = hook(skill);
    assert.deepStrictEqual([skill, r.status, r.stdout, r.stderr], [skill, 0, '', '']);
  }
});

test('hook: the short names approve, pause and lessons are denied in a checkout that forge knows', () => {
  const item = harness.armedRepo();
  try {
    for (const skill of ['approve', 'pause', 'lessons', '/Approve', ' pause ']) {
      const r = harness.runHook('pre-skill', { session_id: 's-1', prompt_id: 'p-1', cwd: item.top, hook_event_name: 'PreToolUse', permission_mode: 'default', tool_name: 'Skill', tool_input: { skill, args: 'spec' } }, { env: item.env });
      assert.deepStrictEqual([skill, r.status, r.stdout, r.stderr], [skill, 2, '', K_SKILL + '\n']);
    }
    for (const skill of ['start', 'approve-all', 'other:approve', 'other:pause']) {
      const r = harness.runHook('pre-skill', { session_id: 's-1', prompt_id: 'p-1', cwd: item.top, hook_event_name: 'PreToolUse', permission_mode: 'default', tool_name: 'Skill', tool_input: { skill } }, { env: item.env });
      assert.deepStrictEqual([skill, r.status, r.stdout, r.stderr], [skill, 0, '', '']);
    }
  } finally {
    item.cleanup();
  }
});

test('isTypedOnly: the short name counts only when the checkout is known', () => {
  assert.strictEqual(preSkill.isTypedOnly('forge:approve', false), true);
  assert.strictEqual(preSkill.isTypedOnly('approve', false), false);
  assert.strictEqual(preSkill.isTypedOnly('approve', true), true);
  assert.strictEqual(preSkill.isTypedOnly('LESSONS', true), true);
  assert.strictEqual(preSkill.isTypedOnly('other:approve', true), false);
  assert.strictEqual(preSkill.isTypedOnly('status', true), false);
  assert.strictEqual(preSkill.isTypedOnly(null, true), false);
});

test('run: upper case, spaces and a leading slash name the same command; no skill name passes', () => {
  assert.deepStrictEqual(unit('forge:approve'), [['deny', K_SKILL]]);
  assert.deepStrictEqual(unit(' Forge:Pause '), [['deny', K_SKILL]]);
  assert.deepStrictEqual(unit('/forge:lessons'), [['deny', K_SKILL]]);
  assert.deepStrictEqual(unit('forge:next'), [['pass']]);
  assert.deepStrictEqual(unit(undefined), [['pass']]);
  assert.deepStrictEqual(unit(42), [['pass']]);
});
