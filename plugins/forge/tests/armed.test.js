'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const armed = require('../scripts/lib/armed');

const SHA = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const FEATURE = { feature: 'inv-export', kind: 'feature', state: 'armed', since: '2026-12-07T09:12:44.120Z' };
let root;
let n = 0;
test.before(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge armed '))); });
test.after(() => { fs.rmSync(root, { recursive: true, force: true }); });

function repoWith(branches, head) {
  const top = path.join(root, 'repo ' + (n += 1));
  fs.mkdirSync(path.join(top, '.git', 'forge'), { recursive: true });
  fs.mkdirSync(path.join(top, 'src', 'deep'), { recursive: true });
  fs.writeFileSync(path.join(top, '.git', 'HEAD'), (head || 'ref: refs/heads/feature/inv-export') + '\n');
  if (branches !== null) setRegistry(top, branches);
  return top;
}

function setRegistry(top, branches) {
  const text = typeof branches === 'string' ? branches : JSON.stringify({ v: 1, branches });
  fs.writeFileSync(path.join(top, '.git', 'forge', 'registry.json'), text);
}

function linked(top, name, dir, head) {
  const gitDir = path.join(top, '.git', 'worktrees', name);
  fs.mkdirSync(gitDir, { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, 'HEAD'), head + '\n');
  fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n');
  fs.writeFileSync(path.join(dir, '.git'), 'gitdir: ' + gitDir + '\n');
  return dir;
}

const main = { 'feature/inv-export': FEATURE };

test('none: no repo, no registry, an empty registry, no record for the branch, a finished feature', () => {
  assert.deepStrictEqual(armed.check(root), { state: 'none', repo: null, controlRoot: null, record: null, ambiguous: false, error: null });
  for (const branches of [null, {}, { main: FEATURE }]) {
    const top = repoWith(branches);
    const got = armed.check(path.join(top, 'src', 'deep', 'new file.cs'));
    assert.strictEqual(got.state, 'none', JSON.stringify(branches));
    assert.strictEqual(got.repo.top, top);
    assert.strictEqual(got.controlRoot, path.join(top, '.git', 'forge'));
    assert.strictEqual(got.record, null);
  }
  const done = armed.check(repoWith({ 'feature/inv-export': Object.assign({}, FEATURE, { state: 'done' }) }));
  assert.deepStrictEqual([done.state, done.record.feature, done.record.state], ['none', 'inv-export', 'done']);
});

test('armed: the record of the branch, from any folder and for a file that does not exist yet', () => {
  const top = repoWith(main);
  for (const start of [top, path.join(top, 'src', 'deep'), path.join(top, 'new', 'folder', 'a.cs')]) {
    const got = armed.check(start);
    assert.strictEqual(got.state, 'armed', start);
    assert.deepStrictEqual(got.record, Object.assign({}, FEATURE, { branch: 'feature/inv-export', via: 'branch', role: null }));
    assert.deepStrictEqual([got.ambiguous, got.error], [false, null]);
  }
});

test('paused, quick and program', () => {
  assert.strictEqual(armed.check(repoWith({ 'feature/inv-export': Object.assign({}, FEATURE, { state: 'paused' }) })).state, 'paused');
  const quick = armed.check(repoWith({ 'feature/inv-export': { feature: 'q1', kind: 'quick', state: 'quick' } }));
  assert.deepStrictEqual([quick.state, quick.record.kind], ['armed', 'quick']);
  const program = armed.check(repoWith({ 'feature/inv-export': { feature: 'shop', kind: 'program', state: 'armed' } }));
  assert.deepStrictEqual([program.state, program.record.kind], ['armed', 'program']);
});

test('broken: a registry that cannot be parsed or has a wrong shape', () => {
  for (const text of ['{ "v": 1, "branches": ', '{"v":1}', '{"v":1,"branches":{"main":{}}}']) {
    const got = armed.check(repoWith(text));
    assert.strictEqual(got.state, 'broken', text);
    assert.ok(typeof got.error === 'string' && got.error.includes('registry.json'), got.error);
    assert.ok(got.repo && got.controlRoot);
  }
});

test('detached HEAD: the branch name comes from rebase-merge, then rebase-apply', () => {
  for (const folder of ['rebase-merge', 'rebase-apply']) {
    const top = repoWith(main, SHA);
    assert.strictEqual(armed.check(top).state, 'none');
    fs.mkdirSync(path.join(top, '.git', folder));
    fs.writeFileSync(path.join(top, '.git', folder, 'head-name'), 'refs/heads/feature/inv-export\r\n');
    assert.strictEqual(armed.check(top).state, 'armed', folder);
  }
});

test('linked task worktree: armed with role task, by branch name and by a child record', () => {
  const top = repoWith(main);
  const byName = linked(top, 't1', path.join(root, 'wt ' + (n += 1)), 'ref: refs/heads/forge/inv-export/t-001');
  let got = armed.check(path.join(byName, 'src', 'a.cs'));
  assert.deepStrictEqual([got.state, got.record.role, got.record.feature, got.record.branch], ['armed', 'task', 'inv-export', 'feature/inv-export']);
  assert.strictEqual(got.repo.linked, true);
  assert.strictEqual(got.controlRoot, path.join(top, '.git', 'forge'));
  setRegistry(top, Object.assign({ 'worktree-agent-x1': { feature: 'inv-export', kind: 'child', state: 'armed', parent: 'feature/inv-export' } }, main));
  const child = linked(top, 'x1', path.join(top, '.claude', 'worktrees', 'agent-x1'), 'ref: refs/heads/worktree-agent-x1');
  got = armed.check(child);
  assert.deepStrictEqual([got.state, got.record.role, got.record.via], ['armed', 'task', 'branch']);
});

test('unregistered: an agent worktree with no record in a repo with an armed feature', () => {
  const top = repoWith(main);
  const agent = linked(top, 'a1', path.join(top, '.claude', 'worktrees', 'agent-a1'), 'ref: refs/heads/worktree-agent-a1');
  let got = armed.check(agent);
  assert.deepStrictEqual([got.state, got.ambiguous, got.record.feature, got.record.role], ['unregistered', false, 'inv-export', null]);
  const detached = linked(top, 'a2', path.join(top, '.claude', 'worktrees', 'agent-a2'), SHA);
  got = armed.check(detached);
  assert.deepStrictEqual([got.state, got.record.feature, got.record.branch], ['unregistered', 'inv-export', 'feature/inv-export']);
  const other = linked(top, 'a3', path.join(root, 'elsewhere ' + (n += 1)), 'ref: refs/heads/topic');
  assert.strictEqual(armed.check(other).state, 'none');
  setRegistry(top, Object.assign({ other: { feature: 'second', kind: 'feature', state: 'armed' } }, main));
  for (const dir of [agent, detached]) {
    got = armed.check(dir);
    assert.deepStrictEqual([got.state, got.ambiguous, got.record], ['unregistered', true, null], dir);
  }
});

test('an agent worktree is "none" when no feature is armed', () => {
  const top = repoWith({ 'feature/inv-export': Object.assign({}, FEATURE, { state: 'paused' }) });
  const agent = linked(top, 'a1', path.join(top, '.claude', 'worktrees', 'agent-a1'), 'ref: refs/heads/worktree-agent-a1');
  assert.strictEqual(armed.check(agent).state, 'none');
  const detached = linked(top, 'a2', path.join(top, '.claude', 'worktrees', 'agent-a2'), SHA);
  assert.strictEqual(armed.check(detached).state, 'none');
});

test('bad start paths give "none" and never throw', () => {
  for (const start of ['', null, undefined, 7, 'a\0b']) assert.strictEqual(armed.check(start).state, 'none');
});

test('armed.js needs only gitdir.js and registry.js and starts no process', () => {
  const text = fs.readFileSync(path.resolve(__dirname, '../scripts/lib/armed.js'), 'utf8');
  assert.deepStrictEqual(text.match(/require\('[^']+'\)/g), ["require('./gitdir')", "require('./registry')"]);
});
