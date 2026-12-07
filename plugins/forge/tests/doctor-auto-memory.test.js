'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const check = require('../scripts/doctor/auto-memory');

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge auto memory ')));
test.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

function world() {
  const dir = fs.mkdtempSync(path.join(root, 'case '));
  const config = path.join(dir, 'home', '.claude');
  const top = path.join(dir, 'my repo');
  fs.mkdirSync(config, { recursive: true });
  fs.mkdirSync(top, { recursive: true });
  const env = { HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), CLAUDE_CONFIG_DIR: config };
  return { dir, config, top, env };
}

function put(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function tree(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tree(full));
    else out.push(full + ':' + fs.readFileSync(full, 'utf8'));
  }
  return out.sort();
}

test('doctor-auto-memory: nothing found is "state unknown", a warning with the advice', () => {
  const w = world();
  const found = check.inspect({ top: w.top, env: w.env });
  assert.strictEqual(found.status, 'warn');
  assert.strictEqual(found.line, 'auto memory: state unknown');
  assert.strictEqual(found.fix, check.ADVICE);
  assert.match(found.fix, /second learning channel/);
  assert.match(found.fix, /Forge changes nothing/);
});

test('doctor-auto-memory: the switch in the environment wins', () => {
  const w = world();
  put(path.join(w.config, 'settings.json'), { autoMemoryEnabled: true });
  const off = check.inspect({ top: w.top, env: Object.assign({}, w.env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' }) });
  assert.strictEqual(off.status, 'ok');
  assert.match(off.line, /^auto memory: off \(CLAUDE_CODE_DISABLE_AUTO_MEMORY is set\)/);
  assert.strictEqual(off.fix, '');
  put(path.join(w.config, 'settings.json'), { autoMemoryEnabled: false });
  const on = check.inspect({ top: w.top, env: Object.assign({}, w.env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '0' }) });
  assert.strictEqual(on.status, 'warn');
  assert.match(on.line, /^auto memory: on /);
  const empty = check.inspect({ top: w.top, env: Object.assign({}, w.env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '' }) });
  assert.match(empty.line, /^auto memory: off \(user settings\)/);
});

test('doctor-auto-memory: the setting is read from local, then project, then user settings', () => {
  const w = world();
  put(path.join(w.config, 'settings.json'), '﻿' + JSON.stringify({ autoMemoryEnabled: false }));
  assert.match(check.inspect({ top: w.top, env: w.env }).line, /^auto memory: off \(user settings\)/);
  put(path.join(w.top, '.claude', 'settings.json'), { autoMemoryEnabled: true });
  const project = check.inspect({ top: w.top, env: w.env });
  assert.strictEqual(project.status, 'warn');
  assert.match(project.line, /^auto memory: on \(project settings\)/);
  assert.strictEqual(project.fix, check.ADVICE);
  put(path.join(w.top, '.claude', 'settings.local.json'), { autoMemoryEnabled: false });
  assert.match(check.inspect({ top: w.top, env: w.env }).line, /^auto memory: off \(local settings\)/);
  assert.match(check.inspect({ top: null, env: w.env }).line, /^auto memory: off \(user settings\)/);
});

test('doctor-auto-memory: a damaged settings file and a wrong value type count as not found', () => {
  const w = world();
  put(path.join(w.config, 'settings.json'), '{ "autoMemoryEnabled": fal');
  put(path.join(w.top, '.claude', 'settings.json'), { autoMemoryEnabled: 'no' });
  put(path.join(w.top, '.claude', 'settings.local.json'), '[]');
  assert.strictEqual(check.inspect({ top: w.top, env: w.env }).line, 'auto memory: state unknown');
});

test('doctor-auto-memory: note files for this repository mean "on"', () => {
  const w = world();
  const memory = path.join(w.config, 'projects', check.projectKey(w.top), 'memory');
  fs.mkdirSync(memory, { recursive: true });
  assert.strictEqual(check.inspect({ top: w.top, env: w.env }).line, 'auto memory: state unknown');
  put(path.join(memory, 'MEMORY.md'), '- note\n');
  put(path.join(memory, 'notes.txt'), 'x');
  const one = check.inspect({ top: w.top, env: w.env });
  assert.strictEqual(one.status, 'warn');
  assert.match(one.line, /^auto memory: on \(1 note file for this repository\)/);
  put(path.join(memory, 'style.md'), 'x\n');
  assert.match(check.inspect({ top: w.top, env: w.env }).line, /\(2 note files for this repository\)/);
  assert.strictEqual(check.inspect({ top: null, env: w.env }).line, 'auto memory: state unknown');
  put(path.join(w.config, 'settings.json'), { autoMemoryEnabled: false });
  assert.strictEqual(check.inspect({ top: w.top, env: w.env }).status, 'ok');
});

test('doctor-auto-memory: the project key has only letters, digits and "-"', () => {
  assert.match(check.projectKey(path.join(root, 'my repo', 'a.b_c')), /^[A-Za-z0-9-]+$/);
  assert.ok(check.projectKey(path.join(root, 'my repo')).endsWith('my-repo'));
});

test('doctor-auto-memory: the check only reads, and run() uses the env and the repo of the ctx', () => {
  const w = world();
  put(path.join(w.config, 'settings.json'), { autoMemoryEnabled: true });
  put(path.join(w.config, 'projects', check.projectKey(w.top), 'memory', 'MEMORY.md'), '- note\n');
  const before = tree(w.dir);
  const found = check.run({ repo: { top: w.top }, env: w.env });
  assert.strictEqual(found.status, 'warn');
  assert.match(found.line, /^auto memory: on \(user settings\)/);
  assert.strictEqual(check.run({ repo: null, env: w.env }).status, 'warn');
  assert.deepStrictEqual(tree(w.dir), before);
  assert.strictEqual(check.name, 'auto-memory');
});

test('doctor-auto-memory: the doctor library loads the check and never gets "fail" from it', async () => {
  const doctor = require('../scripts/lib/doctor');
  const loaded = doctor.loadChecks ? doctor.loadChecks(path.join(__dirname, '..', 'scripts', 'doctor')) : null;
  if (loaded) assert.ok(loaded.some((item) => item.name === 'auto-memory' && typeof item.run === 'function'));
  const w = world();
  for (const env of [w.env, Object.assign({}, w.env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' })]) {
    const found = check.run({ repo: { top: w.top }, env });
    assert.ok(['ok', 'warn'].includes(found.status));
    assert.ok(!/[\r\n]/.test(found.line + found.fix));
    assert.ok(found.line.length <= 200);
  }
});
