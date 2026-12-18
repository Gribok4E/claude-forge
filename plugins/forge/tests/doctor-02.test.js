'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, isolateGit } = require('./helpers/store');
const typedReady = require('../scripts/doctor/typed-ready');
const selfApprove = require('../scripts/doctor/self-approve');

isolateGit();

const PLUGIN_ROOT = path.resolve(__dirname, '..');
const KEY = 'disableSkillShellExecution';

function withDir(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge doctor 02 ')));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
}

function withEnv(values, fn) {
  const before = {};
  for (const name of Object.keys(values)) {
    before[name] = process.env[name];
    if (values[name] === undefined) delete process.env[name];
    else process.env[name] = values[name];
  }
  try {
    return fn();
  } finally {
    for (const name of Object.keys(values)) {
      if (before[name] === undefined) delete process.env[name];
      else process.env[name] = before[name];
    }
  }
}

function fakeForgectl(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const name = process.platform === 'win32' ? 'forgectl.cmd' : 'forgectl';
  const file = path.join(dir, name);
  fs.writeFileSync(file, process.platform === 'win32' ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
  return file;
}

/** The text as the file system compares it: Windows adds the extension in the letter case of PATHEXT. */
function folded(text) {
  return process.platform === 'win32' && typeof text === 'string' ? text.toLowerCase() : text;
}

test('both checks are named like their file and have a run function', () => {
  assert.deepStrictEqual([typedReady.name, typeof typedReady.run], ['typed-ready', 'function']);
  assert.deepStrictEqual([selfApprove.name, typeof selfApprove.run], ['self-approve', 'function']);
});

test('typed-ready judge: off, on, the last file wins, a broken file warns', () => {
  const ok = { status: 'ok', line: `typed forge commands can run (${KEY} is off)`, fix: '' };
  assert.deepStrictEqual(typedReady.judge([]), ok);
  assert.deepStrictEqual(typedReady.judge([{ label: 'user settings.json', value: undefined, broken: false }]), ok);
  assert.deepStrictEqual(typedReady.judge([{ label: 'user settings.json', value: false, broken: false }]), ok);
  const on = typedReady.judge([{ label: 'user settings.json', value: true, broken: false }, { label: '.claude/settings.json', value: undefined, broken: false }]);
  assert.deepStrictEqual(on, {
    status: 'fail',
    line: `${KEY} is on (user settings.json): no typed forge command can run, so nothing can be approved`,
    fix: `set "${KEY}" to false in user settings.json, then start a new session`,
  });
  const turnedOff = typedReady.judge([{ label: 'user settings.json', value: true, broken: false }, { label: '.claude/settings.local.json', value: false, broken: false }]);
  assert.strictEqual(turnedOff.status, 'ok');
  const local = typedReady.judge([{ label: 'user settings.json', value: false, broken: false }, { label: '.claude/settings.local.json', value: true, broken: false }]);
  assert.deepStrictEqual([local.status, local.line.includes('(.claude/settings.local.json)')], ['fail', true]);
  assert.strictEqual(typedReady.judge([{ label: 'a', value: 'true', broken: false }]).status, 'ok');
  const broken = typedReady.judge([{ label: 'user settings.json', value: undefined, broken: true }]);
  assert.deepStrictEqual([broken.status, broken.line], ['warn', `cannot read user settings.json: ${KEY} is not checked there`]);
  const both = typedReady.judge([{ label: 'user settings.json', value: undefined, broken: true }, { label: '.claude/settings.json', value: true, broken: false }]);
  assert.strictEqual(both.status, 'fail');
});

test('typed-ready facts: reads the three settings files, with a BOM, missing and broken files', () => {
  withDir((dir) => {
    const config = path.join(dir, 'claude config');
    const top = path.join(dir, 'my repo');
    assert.deepStrictEqual(typedReady.facts(config, top).map((item) => [item.label, item.value, item.broken]), [
      ['user settings.json', undefined, false], ['.claude/settings.json', undefined, false], ['.claude/settings.local.json', undefined, false],
    ]);
    writeJson(path.join(config, 'settings.json'), '\uFEFF' + JSON.stringify({ [KEY]: true }));
    writeJson(path.join(top, '.claude', 'settings.json'), '{ broken');
    writeJson(path.join(top, '.claude', 'settings.local.json'), { [KEY]: false, other: 1 });
    assert.deepStrictEqual(typedReady.facts(config, top).map((item) => [item.value, item.broken]), [[true, false], [undefined, true], [false, false]]);
    assert.deepStrictEqual(typedReady.facts(config, null).map((item) => item.label), ['user settings.json']);
    writeJson(path.join(config, 'settings.json'), '[1]');
    assert.deepStrictEqual(typedReady.facts(config, null)[0], { label: 'user settings.json', value: undefined, broken: false });
  });
});

test('typed-ready run: reads the config folder of the environment and the repo of the ctx, never the real home', () => {
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  try {
    const config = path.join(repo.root, 'claude-config');
    withEnv({ CLAUDE_CONFIG_DIR: config }, () => {
      const ctx = ctxFor(repo);
      assert.strictEqual(typedReady.run(ctx).status, 'ok');
      writeJson(path.join(config, 'settings.json'), { [KEY]: true });
      assert.strictEqual(typedReady.run(ctx).status, 'fail');
      writeJson(path.join(repo.top, '.claude', 'settings.local.json'), { [KEY]: false });
      assert.strictEqual(typedReady.run(ctx).status, 'ok');
    });
    withEnv({ CLAUDE_CONFIG_DIR: undefined }, () => {
      const ctx = ctxFor(repo);
      fs.rmSync(path.join(repo.top, '.claude'), { recursive: true });
      assert.strictEqual(typedReady.run(ctx).status, 'ok');
      writeJson(path.join(path.dirname(ctx.personal), 'settings.json'), { [KEY]: true });
      assert.strictEqual(typedReady.run(ctx).status, 'fail');
    });
  } finally {
    repo.cleanup();
  }
});

test('self-approve judge: off prints the allow rule; on is ok; on with a foreign program fails with its path', () => {
  assert.deepStrictEqual(selfApprove.judge({ selfApprove: false, foreign: null }), {
    status: 'ok',
    line: 'self-approval is off: Claude Code asks before a forgectl call outside a typed forge command. Allow rule to add: Bash(forgectl *)',
    fix: '',
  });
  assert.strictEqual(selfApprove.judge({ selfApprove: undefined, foreign: '/x/forgectl' }).status, 'ok');
  assert.deepStrictEqual(selfApprove.judge({ selfApprove: true, foreign: null }), { status: 'ok', line: 'self-approval is on: a plain forgectl call runs with no prompt', fix: '' });
  const bad = selfApprove.judge({ selfApprove: true, foreign: '/opt/tools/forgectl' });
  assert.strictEqual(bad.status, 'fail');
  assert.strictEqual(bad.line, 'self-approval is on, but another "forgectl" is in PATH: /opt/tools/forgectl. No forgectl call is approved by forge');
  assert.ok(bad.fix.includes('"selfApprove" to false'));
});

test('self-approve foreign: a program in another PATH folder is found, also behind the bin folder of the plugin; that bin folder is not', () => {
  withDir((dir) => {
    const empty = path.join(dir, 'empty');
    fs.mkdirSync(empty);
    const other = fakeForgectl(path.join(dir, 'other tools'));
    const ownBin = path.join(PLUGIN_ROOT, 'bin');
    assert.strictEqual(selfApprove.foreign({ PATH: empty }, PLUGIN_ROOT), null);
    assert.strictEqual(folded(selfApprove.foreign({ PATH: [empty, path.dirname(other)].join(path.delimiter) }, PLUGIN_ROOT)), folded(other));
    assert.strictEqual(selfApprove.foreign({ PATH: ownBin }, PLUGIN_ROOT), null);
    assert.strictEqual(folded(selfApprove.foreign({ PATH: [ownBin, path.dirname(other)].join(path.delimiter) }, PLUGIN_ROOT)), folded(other));
    assert.strictEqual(selfApprove.foreign({}, PLUGIN_ROOT), null);
  });
});

test('self-approve run: reads the switch of the ctx and the PATH of the process', () => {
  const repo = makeRepo({ files: { 'src/app.js': 'x\n' } });
  try {
    const empty = path.join(repo.root, 'empty');
    fs.mkdirSync(empty);
    const other = fakeForgectl(path.join(repo.root, 'other tools'));
    const ctx = ctxFor(repo);
    assert.ok(selfApprove.run(ctx).line.startsWith('self-approval is off'));
    writeJson(path.join(ctx.personal, 'approved', 'config.json'), { v: 1, selfApprove: true });
    ctx.reload();
    withEnv({ PATH: empty }, () => assert.deepStrictEqual(selfApprove.run(ctx).status, 'ok'));
    withEnv({ PATH: path.dirname(other) }, () => {
      const result = selfApprove.run(ctx);
      assert.deepStrictEqual([result.status, folded(result.line).includes(folded(other))], ['fail', true]);
    });
  } finally {
    repo.cleanup();
  }
});
