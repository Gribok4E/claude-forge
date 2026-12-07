'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const helper = require('./helpers/store');
const store = require('../scripts/lib/store');
const handler = require('../scripts/hooks/session-start');
const harness = require('./fixtures/02/harness');
const session = require('./fixtures/02/session-harness');

const made = [];
test.after(() => made.forEach((item) => item.cleanup()));

function armed(options) {
  const item = harness.armedRepo(options);
  made.push(item);
  return item;
}

function hook(item, more) {
  return harness.runHook('session-start', session.sample('SessionStart', item.top, more), { env: item.env });
}

const HOOKS = /^Hooks: alive \(node v\d+\.\d+\.\d+, forge \d+\.\d+\.\d+\)$/;

test('the handler is not blocking', () => {
  assert.strictEqual(handler.blocking, false);
});

test('not armed: exit 0 and no output, for every source', () => {
  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(plain);
  const env = harness.hookEnv(path.join(plain.root, 'forge-home'));
  for (const source of ['startup', 'resume', 'clear', 'compact', 'fork']) {
    const result = harness.runHook('session-start', session.sample('SessionStart', plain.top, { source }), { env });
    assert.deepStrictEqual([source, result.status, result.stdout, result.stderr], [source, 0, '', '']);
  }
});

test('not armed, but docs/<name>/verify.md exists: one warning line that names /forge:approve adopt', () => {
  const plain = makeRepo({ files: { 'a.txt': 'a\n', 'docs/old-feature/verify.md': '# Verify\n', 'docs/notes/readme.md': 'x\n' } });
  made.push(plain);
  const env = harness.hookEnv(path.join(plain.root, 'forge-home'));
  for (const source of ['startup', 'resume']) {
    const result = harness.runHook('session-start', session.sample('SessionStart', plain.top, { source }), { env });
    assert.deepStrictEqual([result.status, result.stderr], [0, ''], source);
    assert.strictEqual(result.stdout.replace(/\n$/, ''),
      'forge: documents found in docs/old-feature, but this branch is not armed. To take them over the user types /forge:approve adopt');
  }
});

test('not armed, docs folder without verify.md: no output', () => {
  const plain = makeRepo({ files: { 'a.txt': 'a\n', 'docs/notes/readme.md': 'x\n' } });
  made.push(plain);
  const env = harness.hookEnv(path.join(plain.root, 'forge-home'));
  const result = harness.runHook('session-start', session.sample('SessionStart', plain.top, { source: 'startup' }), { env });
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, '', '']);
});

test('startup, clear and fork: the short card of 3 lines as plain text', () => {
  const item = armed();
  for (const source of ['startup', 'clear', 'fork']) {
    const result = hook(item, { source });
    assert.deepStrictEqual([result.status, result.stderr], [0, ''], source);
    const lines = result.stdout.replace(/\n$/, '').split('\n');
    assert.strictEqual(lines.length, 3, result.stdout);
    assert.strictEqual(lines[0], 'Forge feature "feat" is active on this branch (phase discover).');
    assert.ok(lines[1].includes('Do not continue it on your own.'));
    assert.match(lines[2], HOOKS);
  }
});

test('resume and compact in the bound session: the full card, at most 15 lines', () => {
  const item = armed();
  item.approveAll();
  store.append(item.ctx, 'task.started', { task: 'T-001', milestone: 1 });
  for (const source of ['resume', 'compact']) {
    const result = hook(item, { source });
    assert.deepStrictEqual([result.status, result.stderr], [0, ''], source);
    const lines = result.stdout.replace(/\n$/, '').split('\n');
    assert.ok(lines.length > 3 && lines.length <= 15, result.stdout);
    assert.strictEqual(lines[0], 'Forge state, read from files now. It wins over any summary above.');
    assert.ok(lines.some((line) => line.includes('code: open')), result.stdout);
    assert.ok(lines.some((line) => line.startsWith('current task: T-001')), result.stdout);
    assert.match(lines[lines.length - 1], HOOKS);
    assert.throws(() => JSON.parse(result.stdout));
  }
  const other = hook(item, { source: 'resume', session_id: 'a-session-that-is-not-bound' });
  assert.strictEqual(other.stdout.replace(/\n$/, '').split('\n').length, 3);
});

test('paused: one exact line; quick: no output', () => {
  const item = armed();
  store.setState(item.ctx, 'paused');
  const result = hook(item, { source: 'resume' });
  assert.deepStrictEqual([result.status, result.stdout, result.stderr], [0, 'forge: feature feat is paused on this branch. The gate is off. /forge:start resumes it.\n', '']);
  const quick = hook(armed({ kind: 'quick' }), { source: 'resume' });
  assert.deepStrictEqual([quick.status, quick.stdout, quick.stderr], [0, '', '']);
});

test('hook-env.json: written with node, version and platform; not written again when nothing changed', () => {
  const item = armed();
  const file = path.join(item.personal, 'cache', 'hook-env.json');
  assert.strictEqual(fs.existsSync(file), false);
  hook(item, { source: 'startup' });
  const first = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepStrictEqual(Object.keys(first), ['v', 'node', 'nodeVersion', 'platform', 'pluginVersion', 'time']);
  assert.deepStrictEqual([first.v, first.node, first.nodeVersion, first.platform], [1, process.execPath, process.version, process.platform]);
  assert.match(first.pluginVersion, /^\d+\.\d+\.\d+/);
  assert.strictEqual(typeof first.time, 'number');
  hook(item, { source: 'resume' });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), first);
});

test('writeHookEnv: a changed value or a broken file is written again; a failure never throws', () => {
  const item = armed();
  const file = path.join(item.personal, 'cache', 'hook-env.json');
  assert.strictEqual(handler.writeHookEnv(item.personal, '1.0.0', 1000), true);
  assert.strictEqual(handler.writeHookEnv(item.personal, '1.0.0', 2000), false);
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).time, 1000);
  assert.strictEqual(handler.writeHookEnv(item.personal, '1.0.1', 3000), true);
  assert.deepStrictEqual([JSON.parse(fs.readFileSync(file, 'utf8')).pluginVersion, JSON.parse(fs.readFileSync(file, 'utf8')).time], ['1.0.1', 3000]);
  fs.writeFileSync(file, '{ broken');
  assert.strictEqual(handler.writeHookEnv(item.personal, '1.0.1', 4000), true);
  const blocked = path.join(item.repo.root, 'a-file');
  fs.writeFileSync(blocked, 'x');
  assert.strictEqual(handler.writeHookEnv(blocked, '1.0.1', 5000), false);
});

test('in process: one output call; state none passes and still writes hook-env.json', () => {
  const item = armed();
  const text = session.call(handler, 'session-start', session.sample('SessionStart', item.top, { source: 'startup' }), item);
  assert.strictEqual(text.name, 'text');
  assert.strictEqual(text.stdout.split('\n').length, 4);
  const plain = makeRepo({ files: { 'a.txt': 'a\n' } });
  made.push(plain);
  const personal = path.join(plain.root, 'forge-home');
  const none = session.call(handler, 'session-start', session.sample('SessionStart', plain.top), { personal });
  assert.strictEqual(none.name, 'pass');
  assert.ok(fs.existsSync(path.join(personal, 'cache', 'hook-env.json')));
  assert.strictEqual(helper.SESSION.length > 0, true);
});
