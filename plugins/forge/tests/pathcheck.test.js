'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findForeign } = require('../scripts/lib/pathcheck');

const SEP = path.delimiter;

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-pathcheck-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  const dir = (name) => {
    const made = path.join(root, name);
    fs.mkdirSync(made, { recursive: true });
    return made;
  };
  const program = (folder, name, mode) => {
    const file = path.join(folder, name);
    fs.writeFileSync(file, '#!/usr/bin/env node\n');
    fs.chmodSync(file, mode === undefined ? 0o755 : mode);
    return file;
  };
  return { root, dir, program };
}

test('a fake forgectl in an earlier PATH folder is found, with its folder and its file', (t) => {
  const box = sandbox(t);
  const fake = box.dir('fake bin');
  const own = box.dir('plugin/bin');
  const file = box.program(fake, 'forgectl');
  box.program(own, 'forgectl');
  const env = { PATH: [fake, own, box.dir('empty')].join(SEP) };
  assert.deepStrictEqual(findForeign('forgectl', env, own), [{ dir: fake, file }]);
});

test('own bin is not a hit: alone, behind a symlink and in another letter case', (t) => {
  const box = sandbox(t);
  const own = box.dir('plugin/bin');
  box.program(own, 'forgectl');
  assert.deepStrictEqual(findForeign('forgectl', { PATH: own }, own), []);
  assert.deepStrictEqual(findForeign('forgectl', { PATH: own + path.sep }, own), []);
  assert.deepStrictEqual(findForeign('forgectl', { PATH: own }, own.toUpperCase()), [], 'compared in lower case');
  const link = path.join(box.root, 'link');
  try {
    fs.symlinkSync(own, link, 'dir');
  } catch (err) {
    return;
  }
  assert.deepStrictEqual(findForeign('forgectl', { PATH: link }, own), [], 'compared after realpath');
});

test('no own bin folder: every program with the name is foreign', (t) => {
  const box = sandbox(t);
  const own = box.dir('plugin/bin');
  const file = box.program(own, 'forgectl');
  assert.deepStrictEqual(findForeign('forgectl', { PATH: own }, null), [{ dir: own, file }]);
});

test('every foreign folder is listed once, in PATH order; a folder, another name and a missing folder are no hit', (t) => {
  const box = sandbox(t);
  const first = box.dir('first');
  const second = box.dir('second');
  const other = box.dir('other');
  box.program(first, 'forgectl');
  box.program(second, 'forgectl');
  box.program(other, 'forgectl-old');
  fs.mkdirSync(path.join(box.dir('folder'), 'forgectl'));
  const env = { PATH: [second, path.join(box.root, 'missing'), other, path.join(box.root, 'folder'), first, second].join(SEP) };
  assert.deepStrictEqual(findForeign('forgectl', env, null).map((hit) => hit.dir), [second, first]);
});

test('the PATH key is found without regard to case on a copied object', (t) => {
  const box = sandbox(t);
  const fake = box.dir('fake');
  box.program(fake, 'forgectl');
  assert.strictEqual(findForeign('forgectl', { Path: fake }, null).length, 1);
  assert.strictEqual(findForeign('forgectl', { path: fake }, null).length, 1);
  assert.deepStrictEqual(findForeign('forgectl', {}, null), []);
  assert.deepStrictEqual(findForeign('forgectl', { PATH: '' }, null), []);
});

test('POSIX: a file that is not executable is no program', { skip: process.platform === 'win32' ? 'no executable bit on Windows' : false }, (t) => {
  const box = sandbox(t);
  const fake = box.dir('fake');
  box.program(fake, 'forgectl', 0o644);
  assert.deepStrictEqual(findForeign('forgectl', { PATH: fake }, null, 'linux'), []);
  assert.strictEqual(findForeign('forgectl', { PATH: fake }, null, 'win32').length, 1, 'Windows has no executable bit');
});

test('Windows: PATHEXT forms are found, the separator is ";", quotes are removed', (t) => {
  const box = sandbox(t);
  const cmd = box.dir('with cmd');
  const exe = box.dir('with exe');
  const bare = box.dir('bare');
  const ps = box.dir('with ps1');
  const cmdFile = box.program(cmd, 'forgectl.cmd');
  box.program(exe, 'forgectl.EXE');
  box.program(bare, 'forgectl');
  box.program(ps, 'forgectl.ps1');
  const env = { Path: [`"${cmd}"`, exe, bare, ps].join(';'), PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  const hits = findForeign('forgectl', env, null, 'win32');
  assert.deepStrictEqual(hits.map((hit) => hit.dir), [cmd, exe, bare]);
  assert.strictEqual(hits[0].file.toLowerCase(), cmdFile.toLowerCase());
  const wide = findForeign('forgectl', { Path: env.Path, PathExt: '.PS1' }, null, 'win32');
  assert.ok(wide.some((hit) => hit.dir === ps), 'the extension list comes from PATHEXT');
  assert.deepStrictEqual(findForeign('forgectl', { Path: cmd }, cmd, 'win32'), [], 'own bin with the .cmd shim');
  assert.strictEqual(findForeign('forgectl', { Path: cmd }, null, 'win32').length, 1, 'default PATHEXT');
});

test('POSIX: an empty PATH entry is the current folder', { skip: process.platform === 'win32' ? 'POSIX rule' : false }, (t) => {
  const box = sandbox(t);
  const here = box.dir('here');
  box.program(here, 'forgectl');
  const before = process.cwd();
  process.chdir(here);
  try {
    assert.deepStrictEqual(findForeign('forgectl', { PATH: box.dir('x') + ':' }, null, 'linux').map((hit) => hit.dir), [here]);
  } finally {
    process.chdir(before);
  }
});

test('the module starts no child process', () => {
  const text = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'lib', 'pathcheck.js'), 'utf8');
  assert.ok(!/child_process|proc['"]\)/.test(text));
});
