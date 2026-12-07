'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const { makeWorld } = require('./fixtures/06-parallel/world');
const gitdir = require('../scripts/lib/gitdir');
const wtmark = require('../scripts/lib/wtmark');

const MARK = { feature: 'feat', base: 'a'.repeat(40), branch: 'forge/feat/wt-aa4a1923', task: null };

test('wtmark: mainTop and isAgentWorktree tell the main checkout, an agent worktree and another linked worktree apart', (t) => {
  const w = makeWorld(t);
  const main = gitdir.findRepo(w.repo.top);
  const agent = gitdir.findRepo(w.dir);
  const other = path.join(w.repo.root, 'side tree');
  w.repo.git(['worktree', 'add', '-q', '-b', 'side', other, w.old]);
  assert.strictEqual(wtmark.isAgentWorktree(main), false);
  assert.strictEqual(wtmark.isAgentWorktree(agent), true);
  assert.strictEqual(wtmark.isAgentWorktree(gitdir.findRepo(other)), false);
  assert.strictEqual(wtmark.isAgentWorktree(null), false);
  assert.strictEqual(fs.realpathSync(wtmark.mainTop(agent)), fs.realpathSync(w.repo.top));
  assert.strictEqual(wtmark.markPath(main), null);
});

test('wtmark: write, read and setTask keep the mark in the git dir of the worktree, never in the tree', (t) => {
  const w = makeWorld(t);
  const agent = gitdir.findRepo(w.dir);
  assert.strictEqual(wtmark.readMark(agent), null);
  const written = wtmark.writeMark(agent, MARK);
  assert.strictEqual(written.v, 1);
  assert.deepStrictEqual(wtmark.readMark(agent), Object.assign({ v: 1 }, MARK));
  assert.strictEqual(path.dirname(wtmark.markPath(agent)), agent.gitDir);
  assert.strictEqual(w.git(w.dir, ['status', '--porcelain']), '');
  assert.strictEqual(wtmark.setTask(agent, 'T-001').task, 'T-001');
  assert.strictEqual(wtmark.readMark(agent).task, 'T-001');
  assert.strictEqual(wtmark.readMark(gitdir.findRepo(w.repo.top)), null);
  assert.strictEqual(wtmark.setTask(gitdir.findRepo(w.repo.top), 'T-001'), null);
});

test('wtmark: the main checkout and a mark without feature, base or branch are refused', (t) => {
  const w = makeWorld(t);
  assert.throws(() => wtmark.writeMark(gitdir.findRepo(w.repo.top), MARK), { code: 'EWT_NOT_LINKED' });
  assert.throws(() => wtmark.writeMark(gitdir.findRepo(w.dir), { feature: 'feat' }), { code: 'EWT_BAD_MARK' });
});

test('wtmark: broken JSON = null; no child process', (t) => {
  const w = makeWorld(t);
  const agent = gitdir.findRepo(w.dir);
  const file = wtmark.markPath(agent);
  const libFile = require.resolve('../scripts/lib/wtmark');
  const original = Module.prototype.require;
  Module.prototype.require = function patched(name) {
    if (name === 'child_process' || name === 'node:child_process') throw new Error('wtmark must not start a child process');
    return original.apply(this, arguments);
  };
  t.after(() => {
    Module.prototype.require = original;
    delete require.cache[libFile];
  });
  delete require.cache[libFile];
  const fresh = require('../scripts/lib/wtmark');
  fs.writeFileSync(file, '{"feature":"feat","base":');
  assert.strictEqual(fresh.readMark(agent), null);
  fs.writeFileSync(file, '[1,2]');
  assert.strictEqual(fresh.readMark(agent), null);
  fs.writeFileSync(file, '{"feature":"feat"}');
  assert.strictEqual(fresh.readMark(agent), null);
  fs.writeFileSync(file, '﻿' + JSON.stringify(MARK) + '\r\n');
  assert.strictEqual(fresh.readMark(agent).branch, MARK.branch);
  fresh.writeMark(agent, MARK);
  assert.strictEqual(fresh.isAgentWorktree(agent), true);
  const source = fs.readFileSync(libFile, 'utf8');
  assert.ok(!/child_process|\.\/git'|\.\/proc'/.test(source));
});
