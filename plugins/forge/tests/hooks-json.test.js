'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const gate = require('../scripts/lib/gate');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const hooksFile = () => JSON.parse(read('hooks/hooks.json'));
const ENTRY_ARG = '${CLAUDE_PLUGIN_ROOT}/scripts/hook-entry.js';

const EXPECTED = {
  PreToolUse: [
    ['Edit|Write|MultiEdit|NotebookEdit', 'pre-write', 10, true],
    ['<mcp>', 'pre-write', 10, true],
    ['Bash|PowerShell|Monitor', 'pre-shell', 10, true],
    ['Skill', 'pre-skill', 10, true],
  ],
  PreSkillShellCommand: [['Bash|PowerShell', 'pre-skill-shell', 60, true]],
  SessionStart: [['startup|resume|clear|compact|fork', 'session-start', 10, false]],
  PreCompact: [[undefined, 'pre-compact', 10, false]],
  SubagentStart: [['^forge:', 'subagent-start', 10, false]],
  SubagentStop: [[undefined, 'subagent-stop', 20, false]],
  Stop: [[undefined, 'stop', 20, false]],
  PostToolUse: [['Agent', 'post-agent', 5, false]],
};

function entries() {
  const list = [];
  const hooks = hooksFile().hooks;
  for (const event of Object.keys(hooks)) {
    for (const group of hooks[event]) {
      for (const hook of group.hooks) list.push({ event, group, hook });
    }
  }
  return list;
}

test('strict schema: only known keys, exec form, no "if", onFailure is "block" or absent', () => {
  const file = hooksFile();
  assert.deepStrictEqual(Object.keys(file), ['hooks']);
  assert.ok(entries().length > 0);
  for (const { event, group, hook } of entries()) {
    assert.ok(Array.isArray(group.hooks) && group.hooks.length === 1, event);
    for (const key of Object.keys(group)) assert.ok(['matcher', 'hooks'].includes(key), `${event}: group key ${key}`);
    for (const key of Object.keys(hook)) assert.ok(['type', 'command', 'args', 'timeout', 'onFailure'].includes(key), `${event}: hook key ${key}`);
    assert.strictEqual(hook.type, 'command');
    assert.strictEqual(hook.command, 'node');
    assert.ok(Array.isArray(hook.args) && hook.args.length === 2, event);
    assert.strictEqual(hook.args[0], ENTRY_ARG);
    assert.ok(Number.isInteger(hook.timeout) && hook.timeout > 0 && hook.timeout <= (hook.args[1] === 'pre-skill-shell' ? 60 : 20), event);
    if ('onFailure' in hook) assert.strictEqual(hook.onFailure, 'block');
    if ('matcher' in group) {
      assert.strictEqual(typeof group.matcher, 'string');
      assert.doesNotThrow(() => new RegExp(group.matcher));
    }
  }
  assert.ok(!read('hooks/hooks.json').includes('"if"'));
});

test('the file registers exactly the hooks of the spec', () => {
  const rules = gate.loadRules(ROOT);
  const hooks = hooksFile().hooks;
  assert.deepStrictEqual(Object.keys(hooks), Object.keys(EXPECTED));
  for (const event of Object.keys(EXPECTED)) {
    const got = hooks[event].map((group) => [group.matcher, group.hooks[0].args[1], group.hooks[0].timeout, group.hooks[0].onFailure === 'block']);
    const want = EXPECTED[event].map((row) => (row[0] === '<mcp>' ? [gate.mcpMatcher(rules)].concat(row.slice(1)) : row));
    assert.deepStrictEqual(got, want, event);
  }
});

test('the MCP matcher equals the one built from write-tools.json and matches every suffix', () => {
  const rules = JSON.parse(read('rules/write-tools.json'));
  const matcher = hooksFile().hooks.PreToolUse[1].matcher;
  assert.strictEqual(matcher, 'mcp__.*__(' + rules.mcp.map((entry) => entry.suffix).join('|') + ')');
  assert.strictEqual(hooksFile().hooks.PreToolUse[0].matcher, rules.builtin.join('|'));
  const re = new RegExp('^(?:' + matcher + ')$');
  for (const entry of rules.mcp) {
    assert.ok(re.test('mcp__some-server__' + entry.suffix), entry.suffix);
    assert.ok(['write', 'remote', 'shell'].includes(entry.class), entry.suffix);
    assert.match(entry.suffix, /^[a-z_]+$/);
  }
  assert.ok(!re.test('mcp__files__read_file'));
  for (const tool of ['mcp__rider__rename_refactoring', 'mcp__rider__reformat_file', 'mcp__serena__replace_lines', 'mcp__serena__delete_lines',
    'mcp__serena__insert_at_line', 'mcp__serena__rename_symbol', 'mcp__serena__replace_content']) {
    assert.ok(re.test(tool), tool);
  }
  assert.strictEqual(new Set(rules.mcp.map((entry) => entry.suffix)).size, rules.mcp.length);
  assert.deepStrictEqual([rules.v, rules.builtin], [1, ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']]);
  for (const field of ['file_path', 'notebook_path', 'path']) assert.ok(rules.pathFields.includes(field), field);
});

test('every hook that hook-entry.js treats as blocking fails closed in hooks.json, and no other does', () => {
  const source = read('scripts/hook-entry.js');
  for (const { event, hook } of entries()) {
    const name = hook.args[1];
    const found = new RegExp(`(?:'${name}'|\\b${name}): (true|false)`).exec(source);
    assert.ok(found, `hook-entry.js does not know the event "${name}"`);
    const blocking = found[1] === 'true';
    assert.strictEqual(hook.onFailure === 'block', blocking, `${event} ${name}`);
    if (blocking) assert.strictEqual(hook.timeout, name === 'pre-skill-shell' ? 60 : 10, name);
  }
});

test('no prompt hook, no permission hook, no session end hook', () => {
  const events = Object.keys(hooksFile().hooks);
  for (const name of ['UserPromptSubmit', 'UserPromptExpansion', 'PermissionRequest', 'SessionEnd', 'WorktreeCreate', 'FileChanged']) {
    assert.ok(!events.includes(name), name);
  }
});

test('the denied guide has the three header lines and the seven steps', () => {
  const lines = read('guides/denied.md').split('\n');
  assert.deepStrictEqual(lines.slice(0, 3).map((line) => line.split(':')[0]), ['Used by', 'Reads', 'Exit']);
  assert.ok(lines.length <= 150);
  for (let step = 1; step <= 7; step += 1) assert.ok(lines.some((line) => line.startsWith(step + '. ')), 'step ' + step);
  assert.ok(lines.some((line) => line.includes('Do not reach the same effect with another tool, the shell, an MCP tool or a subagent.')));
});
