'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { isolateGit } = require('./helpers/store');

isolateGit();

const { checkVersionRule, parse, cmp } = require('../scripts/lib/version-rule');

const repos = [];
test.after(() => {
  for (const repo of repos) repo.cleanup();
});

/** A temp repo with a plugin manifest: { top, setV, write, commit, tag, git }. */
function fixture(version, pluginDir = 'plugins/forge') {
  const repo = makeRepo({ files: { 'README.md': 'fixture\n' } });
  repos.push(repo);
  repo.git(['config', 'tag.gpgsign', 'false']);
  const setV = (v) => repo.write(pluginDir + '/.claude-plugin/plugin.json', JSON.stringify({ name: 'forge', version: v }) + '\n');
  const tag = (v, prefix = 'forge--v') => repo.git(['tag', '-a', prefix + v, '-m', 'forge ' + v]);
  if (version !== undefined) setV(version);
  return { top: repo.top, git: repo.git, write: repo.write, commit: repo.commit, setV, tag };
}

test('no tag yet: pass as first release', () => {
  const r = fixture('0.1.0');
  r.commit('a');
  assert.deepStrictEqual(checkVersionRule(r.top), { ok: true, code: 'first-release', version: '0.1.0', last: null });
});

test('a repo without a commit: first release', () => {
  const repo = makeRepo();
  repos.push(repo);
  repo.write('plugins/forge/.claude-plugin/plugin.json', '﻿{"version":"0.1.0"}\r\n');
  assert.strictEqual(checkVersionRule(repo.top).code, 'first-release');
});

test('at the tag, nothing changed: unchanged', () => {
  const r = fixture('0.1.0');
  r.commit('a');
  r.tag('0.1.0');
  assert.deepStrictEqual(checkVersionRule(r.top), { ok: true, code: 'unchanged', version: '0.1.0', last: 'forge--v0.1.0' });
});

test('committed change without a raise: not-raised, with the text of the release script', () => {
  const r = fixture('0.1.0');
  r.commit('a');
  r.tag('0.1.0');
  r.write('plugins/forge/scripts/x.js', '1');
  r.commit('b');
  const result = checkVersionRule(r.top);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'not-raised');
  assert.strictEqual(result.message, 'plugin files changed since forge--v0.1.0 but version is still 0.1.0: raise "version" in plugins/forge/.claude-plugin/plugin.json');
});

test('uncommitted edit without a raise: not-raised', () => {
  const r = fixture('0.1.0');
  r.write('plugins/forge/a.txt', '1');
  r.commit('a');
  r.tag('0.1.0');
  r.write('plugins/forge/a.txt', '2');
  assert.strictEqual(checkVersionRule(r.top).code, 'not-raised');
});

test('new untracked plugin file without a raise: not-raised; an ignored file does not count', () => {
  const r = fixture('0.1.0');
  r.write('.gitignore', '*.log\n');
  r.commit('a');
  r.tag('0.1.0');
  r.write('plugins/forge/run.log', '1');
  assert.strictEqual(checkVersionRule(r.top).code, 'unchanged');
  r.write('plugins/forge/new.js', '1');
  assert.strictEqual(checkVersionRule(r.top).code, 'not-raised');
});

test('change with a raise: raised', () => {
  const r = fixture('0.1.0');
  r.commit('a');
  r.tag('0.1.0');
  r.write('plugins/forge/a.txt', '1');
  r.setV('0.1.1');
  r.commit('b');
  assert.deepStrictEqual(checkVersionRule(r.top), { ok: true, code: 'raised', version: '0.1.1', last: 'forge--v0.1.0' });
});

test('version lower than the last tag: lower', () => {
  const r = fixture('0.2.0');
  r.commit('a');
  r.tag('0.2.0');
  r.setV('0.1.9');
  r.commit('b');
  const result = checkVersionRule(r.top);
  assert.strictEqual(result.code, 'lower');
  assert.strictEqual(result.message, 'version 0.1.9 is lower than the last tag forge--v0.2.0.');
});

test('change outside the plugin folder: unchanged', () => {
  const r = fixture('0.1.0');
  r.commit('a');
  r.tag('0.1.0');
  r.write('README.md', 'x');
  r.write('tools/new.js', 'x');
  r.commit('b');
  assert.strictEqual(checkVersionRule(r.top).code, 'unchanged');
});

test('highest tag wins, by number: 0.10.0 > 0.9.0', () => {
  const r = fixture('0.10.0');
  r.commit('a');
  r.tag('0.10.0');
  r.write('x', '1');
  r.commit('b');
  r.tag('0.9.0');
  r.write('plugins/forge/a.txt', '1');
  r.commit('c');
  const result = checkVersionRule(r.top);
  assert.strictEqual(result.code, 'not-raised');
  assert.strictEqual(result.last, 'forge--v0.10.0');
});

test('a tag that is not merged into HEAD and a tag with another form do not count', () => {
  const r = fixture('0.1.0');
  r.commit('a');
  r.tag('0.1.0');
  r.git(['checkout', '-q', '-b', 'side']);
  r.setV('0.5.0');
  r.commit('side');
  r.tag('0.5.0');
  r.git(['checkout', '-q', 'main']);
  r.tag('next', 'forge--v');
  assert.deepStrictEqual(checkVersionRule(r.top), { ok: true, code: 'unchanged', version: '0.1.0', last: 'forge--v0.1.0' });
});

test('version that is not MAJOR.MINOR.PATCH, or no manifest: bad-version', () => {
  for (const bad of ['1.0', 'v1.0.0', '1.0.0-beta', '']) {
    const r = fixture(bad);
    r.commit('a');
    const result = checkVersionRule(r.top);
    assert.strictEqual(result.ok, false, bad);
    assert.strictEqual(result.code, 'bad-version', bad);
  }
  const none = fixture();
  assert.strictEqual(checkVersionRule(none.top).code, 'bad-version');
});

test('shallow clone: fails loudly, never a silent pass', () => {
  const r = fixture('0.1.0');
  r.commit('a');
  r.write('plugins/forge/a.txt', '1');
  const head = r.commit('b');
  fs.writeFileSync(path.join(r.top, '.git', 'shallow'), head + '\n');
  const result = checkVersionRule(r.top);
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.code, 'shallow');
});

test('another plugin folder and another tag prefix', () => {
  const r = fixture('1.2.3', 'pkg/tool');
  r.commit('a');
  r.tag('1.2.3', 'tool-v');
  r.write('pkg/tool/a.txt', '1');
  assert.strictEqual(checkVersionRule(r.top, 'pkg/tool', 'tool-v').code, 'not-raised');
  assert.strictEqual(checkVersionRule(r.top, 'pkg/tool', 'other-v').code, 'first-release');
});

test('outside a git repository: throws EVERSION_GIT', () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-vr-')));
  try {
    fs.mkdirSync(path.join(dir, 'plugins', 'forge', '.claude-plugin'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'plugins', 'forge', '.claude-plugin', 'plugin.json'), '{"version":"0.1.0"}\n');
    assert.throws(() => checkVersionRule(dir), { code: 'EVERSION_GIT' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('parse and cmp', () => {
  assert.deepStrictEqual(parse('0.10.2'), [0, 10, 2]);
  assert.strictEqual(parse('1.2'), null);
  assert.strictEqual(cmp([0, 10, 0], [0, 9, 0]), 1);
  assert.strictEqual(cmp([1, 0, 0], [1, 0, 0]), 0);
  assert.strictEqual(cmp([0, 9, 9], [1, 0, 0]), -1);
});
