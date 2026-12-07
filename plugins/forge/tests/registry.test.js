'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const gitdir = require('../scripts/lib/gitdir');
const registry = require('../scripts/lib/registry');
const { makeRepo } = require('./helpers/repo');

const FIX = path.join(__dirname, 'fixtures', '01');
const LIB = path.join(__dirname, '..', 'scripts', 'lib', 'registry.js');
const repos = [];

function repoWith(fixture, branch) {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' }, branch: branch || 'feature/inv-export' });
  repos.push(repo);
  if (fixture) plant(repo, JSON.parse(fs.readFileSync(path.join(FIX, fixture), 'utf8')));
  return repo;
}
function plant(repo, data) {
  const root = path.join(repo.top, '.git', 'forge');
  fs.mkdirSync(root, { recursive: true });
  for (const name of Object.keys(data.branches)) {
    if (data.branches[name].home) data.branches[name].home = repo.top;
  }
  fs.writeFileSync(path.join(root, 'registry.json'), JSON.stringify(data));
}
const look = (dir) => registry.lookup(gitdir.findRepo(dir));

test.after(() => { for (const repo of repos) repo.cleanup(); });

test('the hook fast path loads only fs, path, gitdir and jsonfile', () => {
  const { spawnSync } = require('node:child_process');
  const code = `require(${JSON.stringify(LIB)}); const lib = Object.keys(require.cache).map((f) => require('path').basename(f)).sort(); console.log(JSON.stringify(lib));`;
  const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8' });
  assert.deepStrictEqual(JSON.parse(r.stdout), ['gitdir.js', 'jsonfile.js', 'registry.js']);
});

test('read: a missing registry is empty; a broken one throws EDAMAGED', () => {
  const repo = repoWith(null);
  const root = path.join(repo.top, '.git', 'forge');
  assert.deepStrictEqual(registry.read(root), { v: 1, branches: {} });
  fs.mkdirSync(root, { recursive: true });
  fs.copyFileSync(path.join(FIX, 'registry-broken.json'), path.join(root, 'registry.json'));
  assert.throws(() => registry.read(root), { code: 'EDAMAGED' });
  assert.throws(() => look(repo.top), { code: 'EDAMAGED' });
  fs.writeFileSync(path.join(root, 'registry.json'), '{"v":1}');
  assert.throws(() => registry.read(root), { code: 'EDAMAGED' });
  fs.writeFileSync(path.join(root, 'registry.json'), '{"v":1,"branches":{"main":"x"}}');
  assert.throws(() => registry.read(root), { code: 'EDAMAGED' });
});

test('write: runs fn under the lock, writes atomically, false skips the write', () => {
  const repo = repoWith(null);
  const root = path.join(repo.top, '.git', 'forge');
  registry.write(root, (reg) => {
    assert.ok(fs.existsSync(path.join(root, 'registry.lock')));
    reg.branches.main = { feature: 'shop', kind: 'feature', state: 'armed' };
  });
  assert.strictEqual(registry.read(root).branches.main.feature, 'shop');
  const before = fs.statSync(path.join(root, 'registry.json')).mtimeMs;
  registry.write(root, (reg) => { reg.branches.x = { feature: 'x' }; return false; });
  assert.strictEqual(registry.read(root).branches.x, undefined);
  assert.strictEqual(fs.statSync(path.join(root, 'registry.json')).mtimeMs, before);
  assert.throws(() => registry.write(root, () => { throw Object.assign(new Error('no'), { code: 'EEXISTS' }); }), { code: 'EEXISTS' });
  assert.deepStrictEqual(fs.readdirSync(root), ['registry.json']);
});

test('rule 6: no registry, or no record for the branch', () => {
  const repo = repoWith(null, 'main');
  assert.deepStrictEqual(look(repo.top), { armed: false, ambiguous: false, feature: null, kind: null, state: null, via: null, branch: 'main', record: null, recordBranch: null });
  plant(repo, JSON.parse(fs.readFileSync(path.join(FIX, 'registry-armed.json'), 'utf8')));
  const got = look(repo.top);
  assert.strictEqual(got.armed, false);
  assert.strictEqual(got.feature, null);
  assert.strictEqual(registry.lookup(null).armed, false);
});

test('rule 1: the branch has a record; from a deep folder and for a path that does not exist yet', () => {
  const repo = repoWith('registry-armed.json');
  for (const dir of [repo.top, path.join(repo.top, 'src', 'deep', 'New.cs')]) {
    const got = look(dir);
    assert.strictEqual(got.armed, true);
    assert.strictEqual(got.feature, 'inv-export');
    assert.strictEqual(got.via, 'branch');
    assert.strictEqual(got.branch, 'feature/inv-export');
    assert.strictEqual(got.recordBranch, 'feature/inv-export');
    assert.strictEqual(got.state, 'armed');
  }
});

test('rule 1: paused, program and quick records are found but not armed', () => {
  const repo = repoWith('registry-mixed.json', 'feature/old');
  assert.deepStrictEqual([look(repo.top).armed, look(repo.top).feature, look(repo.top).state], [false, 'old', 'paused']);
  repo.git(['checkout', '-q', '-b', 'main']);
  assert.deepStrictEqual([look(repo.top).armed, look(repo.top).feature, look(repo.top).kind], [false, 'shop', 'program']);
  repo.git(['checkout', '-q', '-b', 'spike/q']);
  assert.deepStrictEqual([look(repo.top).armed, look(repo.top).feature, look(repo.top).kind], [false, 'q', 'quick']);
});

test('rule 1: a child record resolves to its feature', () => {
  const repo = repoWith('registry-mixed.json', 'worktree-agent-a1b2');
  const got = look(repo.top);
  assert.strictEqual(got.armed, true);
  assert.strictEqual(got.feature, 'inv-export');
  assert.strictEqual(got.kind, 'feature');
  assert.strictEqual(got.recordBranch, 'feature/inv-export');
  assert.strictEqual(got.branch, 'worktree-agent-a1b2');
  const reg = registry.read(path.join(repo.top, '.git', 'forge'));
  reg.branches['feature/inv-export'].state = 'paused';
  plant(repo, reg);
  assert.strictEqual(look(repo.top).armed, false);
});

test('rule 2: a task branch forge/<feature>/... belongs to the feature', () => {
  const repo = repoWith('registry-armed.json', 'forge/inv-export/T-001');
  const got = look(repo.top);
  assert.deepStrictEqual([got.armed, got.feature, got.via], [true, 'inv-export', 'task-branch']);
  repo.git(['checkout', '-q', '-b', 'forge/other/T-001']);
  assert.strictEqual(look(repo.top).armed, false);
  repo.git(['checkout', '-q', '-b', 'xforge/inv-export/T-001']);
  assert.strictEqual(look(repo.top).armed, false);
});

test('rule 3: an agent worktree without a record takes the only armed feature', () => {
  const repo = repoWith('registry-armed.json');
  const wt = path.join(repo.root, 'wt agent');
  repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-zz99', wt]);
  const got = look(path.join(wt, 'src'));
  assert.deepStrictEqual([got.armed, got.ambiguous, got.feature, got.via], [true, false, 'inv-export', 'agent-worktree']);
  const other = path.join(repo.root, 'wt other');
  repo.git(['worktree', 'add', '-q', '-b', 'some-branch', other]);
  assert.strictEqual(look(other).armed, false);
  repo.git(['checkout', '-q', '-b', 'worktree-agent-main']);
  assert.strictEqual(look(repo.top).armed, false);
});

test('rule 3: two armed features and an agent worktree are ambiguous', () => {
  const repo = repoWith('registry-two-armed.json');
  const wt = path.join(repo.root, 'wt');
  repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-zz99', wt]);
  const got = look(wt);
  assert.strictEqual(got.armed, true);
  assert.strictEqual(got.ambiguous, true);
  assert.strictEqual(got.feature, null);
  assert.deepStrictEqual(got.candidates.sort(), ['inv-export', 'tax']);
});

test('rule 3: paused and program records do not count as armed features', () => {
  const repo = repoWith('registry-mixed.json');
  const wt = path.join(repo.root, 'wt');
  repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-zz99', wt]);
  const got = look(wt);
  assert.deepStrictEqual([got.armed, got.ambiguous, got.feature], [true, false, 'inv-export']);
});

test('rule 4: a detached HEAD in the home checkout of an armed feature stays armed', () => {
  const repo = repoWith('registry-armed.json');
  repo.git(['checkout', '-q', '--detach']);
  const got = look(repo.top);
  assert.deepStrictEqual([got.armed, got.feature, got.via, got.branch], [true, 'inv-export', 'home-detached', null]);
  const reg = registry.read(path.join(repo.top, '.git', 'forge'));
  reg.branches['feature/inv-export'].home = path.join(repo.root, 'elsewhere');
  fs.writeFileSync(path.join(repo.top, '.git', 'forge', 'registry.json'), JSON.stringify(reg));
  assert.strictEqual(look(repo.top).armed, false);
});

test('rule 4: several armed features with this home are ambiguous', () => {
  const repo = repoWith('registry-two-armed.json');
  repo.git(['checkout', '-q', '--detach']);
  const got = look(repo.top);
  assert.deepStrictEqual([got.armed, got.ambiguous, got.feature], [true, true, null]);
});

test('during a rebase the branch comes from rebase-merge/head-name', () => {
  const repo = repoWith('registry-armed.json');
  repo.write('a.txt', 'feature\n');
  repo.commit('feature edit');
  repo.git(['checkout', '-q', '-b', 'base', 'HEAD~1']);
  repo.write('a.txt', 'base\n');
  repo.commit('base edit');
  repo.git(['checkout', '-q', 'feature/inv-export']);
  assert.throws(() => repo.git(['rebase', 'base']));
  const found = gitdir.findRepo(repo.top);
  assert.strictEqual(found.head.detached, true);
  assert.strictEqual(registry.effectiveBranch(found), 'feature/inv-export');
  const got = look(repo.top);
  assert.deepStrictEqual([got.armed, got.feature, got.via], [true, 'inv-export', 'branch']);
});

test('effectiveBranch: rebase-apply and BISECT_START', () => {
  const repo = repoWith(null, 'topic');
  repo.git(['checkout', '-q', '--detach']);
  const gitDir = path.join(repo.top, '.git');
  assert.strictEqual(registry.effectiveBranch(gitdir.findRepo(repo.top)), null);
  fs.writeFileSync(path.join(gitDir, 'BISECT_START'), 'topic\r\n');
  assert.strictEqual(registry.effectiveBranch(gitdir.findRepo(repo.top)), 'topic');
  fs.writeFileSync(path.join(gitDir, 'BISECT_START'), 'a'.repeat(40) + '\n');
  assert.strictEqual(registry.effectiveBranch(gitdir.findRepo(repo.top)), null);
  fs.mkdirSync(path.join(gitDir, 'rebase-apply'));
  fs.writeFileSync(path.join(gitDir, 'rebase-apply', 'head-name'), 'refs/heads/feature/x\n');
  assert.strictEqual(registry.effectiveBranch(gitdir.findRepo(repo.top)), 'feature/x');
  assert.strictEqual(registry.effectiveBranch(null), null);
});

test('rule 5: HEAD refs/heads/.invalid asks git once, only when the registry has a record', () => {
  const repo = repoWith(null, 'main');
  const fake = { top: repo.top, gitDir: path.join(repo.top, '.git'), commonDir: path.join(repo.top, '.git'), linked: false, head: { branch: '.invalid', sha: null, detached: false } };
  assert.strictEqual(registry.lookup(fake).branch, '.invalid');
  const data = JSON.parse(fs.readFileSync(path.join(FIX, 'registry-armed.json'), 'utf8'));
  data.branches.main = data.branches['feature/inv-export'];
  delete data.branches['feature/inv-export'];
  plant(repo, data);
  const got = registry.lookup(fake);
  assert.deepStrictEqual([got.armed, got.feature, got.branch, got.via], [true, 'inv-export', 'main', 'branch']);
});

test('rebuild: a damaged registry is made again from the ledgers; a registry that reads is not changed', () => {
  const { armFixture, isolateGit } = require('./helpers/store');
  const store = require('../scripts/lib/store');
  isolateGit();
  const repo = makeRepo({ files: { 'a.txt': 'a\n' }, branch: 'feature/one' });
  repos.push(repo);
  const ctx = armFixture(repo, { feature: 'one' });
  const root = ctx.controlRoot;
  const file = path.join(root, 'registry.json');
  const before = registry.read(root);
  assert.deepStrictEqual(registry.rebuild(root), { rebuilt: false, branches: {}, skipped: [], kept: null });
  assert.deepStrictEqual(registry.read(root), before);

  store.append(ctx, 'feature.paused', {});
  fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(root, 'empty-folder'), { recursive: true });
  fs.mkdirSync(path.join(root, 'lost'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lost', 'ledger.jsonl'), 'garbage\n');
  fs.writeFileSync(file, '{"v":1,"branches":{"main":');
  assert.throws(() => look(repo.top), { code: 'EDAMAGED' });
  const now = new Date('2026-02-03T04:05:06.000Z');
  const result = registry.rebuild(root, now);
  assert.strictEqual(result.rebuilt, true);
  assert.deepStrictEqual(result.skipped, ['lost']);
  assert.strictEqual(result.kept, path.join(root, `registry.damaged-${now.getTime()}.json`));
  assert.strictEqual(fs.readFileSync(result.kept, 'utf8'), '{"v":1,"branches":{"main":');
  const after = registry.read(root);
  assert.deepStrictEqual(Object.keys(after.branches), ['feature/one']);
  assert.deepStrictEqual(after.branches['feature/one'], {
    feature: 'one', kind: 'feature', state: 'paused', home: before.branches['feature/one'].home, since: now.toISOString(),
  });
  const found = look(repo.top);
  assert.deepStrictEqual([found.feature, found.state, found.armed], ['one', 'paused', false]);
});

test('rebuild: a feature with a damaged ledger keeps its row, so the branch stays locked', () => {
  const { armFixture, isolateGit } = require('./helpers/store');
  isolateGit();
  const repo = makeRepo({ files: { 'a.txt': 'a\n' }, branch: 'feature/two' });
  repos.push(repo);
  const ctx = armFixture(repo, { feature: 'two' });
  const ledger = ctx.feature.paths.ledger;
  fs.writeFileSync(ledger, fs.readFileSync(ledger, 'utf8') + 'garbage line\n{"v":1}\n');
  fs.rmSync(ctx.feature.paths.control, { force: true });
  fs.writeFileSync(path.join(ctx.controlRoot, 'registry.json'), 'not json');
  const result = registry.rebuild(ctx.controlRoot);
  assert.strictEqual(result.rebuilt, true);
  assert.strictEqual(result.branches['feature/two'].state, 'armed');
  const found = look(repo.top);
  assert.deepStrictEqual([found.feature, found.armed], ['two', true]);
  assert.ok(require('../scripts/lib/control').load(ctx.feature.dir).damaged);
});
