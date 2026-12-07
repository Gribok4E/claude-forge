'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const catalogue = require('../scripts/lib/catalogue');
const { REAL_ROOT, shipped, parseFile } = require('./fixtures/12/plugin');

const cat = catalogue.load(REAL_ROOT);
const LIMIT_CHARS = 920;
const LIMIT_TOKENS = 400;

function onPath(name) {
  const names = process.platform === 'win32' ? [name + '.cmd', name + '.exe', name] : [name];
  for (const dir of String(process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean)) {
    for (const file of names) {
      if (fs.existsSync(path.join(dir, file))) return path.join(dir, file);
    }
  }
  return null;
}

function entries() {
  const out = [];
  for (const name of fs.readdirSync(path.join(REAL_ROOT, 'skills')).filter((item) => !item.startsWith('.'))) {
    out.push({ kind: 'skill', name, head: parseFile(fs.readFileSync(path.join(REAL_ROOT, 'skills', name, 'SKILL.md'), 'utf8')).head });
  }
  for (const file of fs.readdirSync(path.join(REAL_ROOT, 'agents')).filter((item) => item.endsWith('.md'))) {
    out.push({ kind: 'agent', name: file.slice(0, -3), head: parseFile(fs.readFileSync(path.join(REAL_ROOT, 'agents', file), 'utf8')).head });
  }
  return out;
}

test('static bound: the names and descriptions of all skills and agents have at most 920 characters', () => {
  const list = entries();
  assert.strictEqual(list.filter((item) => item.kind === 'skill').length, 11);
  assert.strictEqual(list.filter((item) => item.kind === 'agent').length, 9);
  const total = list.reduce((sum, item) => sum + item.name.length + item.head.description.length, 0);
  assert.ok(total <= LIMIT_CHARS, `${total} characters`);
  assert.strictEqual(cat.budget.alwaysOnChars, LIMIT_CHARS);
  assert.strictEqual(cat.budget.alwaysOnTokens, LIMIT_TOKENS);
  for (const item of list) assert.ok(item.head.description.length <= 50, `${item.kind} ${item.name}: ${item.head.description.length}`);
});

test('every skill is user-only and every agent says that it is internal', () => {
  for (const item of entries()) {
    if (item.kind === 'skill') assert.strictEqual(item.head['disable-model-invocation'], 'true', item.name);
    else assert.ok(item.head.description.startsWith('Forge internal. '), item.name);
  }
});

test('sabotage: an agent with a 90-character description breaks the bound in the catalogue check', () => {
  const data = shipped();
  data.agents.find((row) => row.name === 'reviewer').desc = 'Forge internal. ' + 'r'.repeat(74);
  const faults = catalogue.validate(data);
  assert.ok(faults.includes('agent reviewer: the description has 90 characters (limit 50)'));
  assert.ok(faults.some((fault) => /^names and descriptions have 9\d\d characters \(limit 920\)$/.test(fault)), faults.join('\n'));
});

test('plugin details: the CLI reports at most 400 always-on tokens (runs only with FORGE_TEST_CLAUDE=1)', (t) => {
  if (process.env.FORGE_TEST_CLAUDE !== '1') return t.skip('set FORGE_TEST_CLAUDE=1 to run the claude CLI; the static bound covers the budget');
  const claude = onPath('claude');
  if (!claude) return t.skip('the claude CLI is not on PATH');
  if (!fs.existsSync(path.join(REAL_ROOT, '.claude-plugin', 'plugin.json'))) return t.skip('the plugin has no plugin.json yet');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-always-on-')));
  try {
    const env = Object.assign({}, process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: path.join(home, '.claude') });
    const run = spawnSync(claude, ['--plugin-dir', REAL_ROOT, 'plugin', 'details', 'forge'], { env, cwd: home, encoding: 'utf8', timeout: 60000, windowsHide: true, shell: process.platform === 'win32' });
    const found = /Always-on:\s*~?\s*(\d+)\s*tok/i.exec(String(run.stdout) + String(run.stderr));
    if (!found) return t.skip(`the CLI printed no "Always-on" line (exit ${run.status})`);
    assert.ok(Number(found[1]) <= LIMIT_TOKENS, `${found[1]} tokens`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  return undefined;
});
