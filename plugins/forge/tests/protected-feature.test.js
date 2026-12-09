'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const gitdir = require('../scripts/lib/gitdir');
const registry = require('../scripts/lib/registry');
const pf = require('../scripts/lib/protected-feature');
const protectedStore = require('../scripts/lib/protected');
const { makeRepo } = require('./helpers/repo');

const repos = [];
test.after(() => { for (const repo of repos) repo.cleanup(); });

function repoOn(branch) {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' }, branch: branch || 'main' });
  repos.push(repo);
  const root = path.join(repo.top, '.git', 'forge');
  fs.mkdirSync(root, { recursive: true });
  return { repo, root };
}

const look = (top) => registry.lookup(gitdir.findRepo(top));

test('the record file lives in the protected folder and is no feature name', () => {
  const { root } = repoOn();
  pf.note(root, { feature: 'shop', branch: 'main', state: 'armed' });
  assert.ok(fs.existsSync(path.join(protectedStore.repoDir(root), pf.FILE)));
  assert.strictEqual(require('../scripts/lib/paths').validFeatureName(pf.FILE.replace('.jsonl', '')), false);
});

test('note writes only a change; bad input and broken lines are ignored; latest wins', () => {
  const { root } = repoOn();
  assert.strictEqual(pf.note(root, { feature: 'shop', branch: 'main', state: 'armed', home: '/x' }), true);
  assert.strictEqual(pf.note(root, { feature: 'shop', branch: 'main', state: 'armed' }), false);
  assert.strictEqual(pf.note(root, { feature: 'shop', branch: '', state: 'armed' }), false);
  assert.strictEqual(pf.note(root, { feature: 'shop', branch: 'main', state: 'quick' }), false);
  fs.appendFileSync(path.join(root, 'approvals', pf.FILE), '{"v":1,"feature":\nnot json\n');
  assert.strictEqual(pf.note(root, { feature: 'shop', branch: 'other', state: 'armed' }), false, 'note never moves the branch');
  assert.strictEqual(pf.note(root, { feature: 'shop', branch: 'other', state: 'paused' }), true);
  assert.deepStrictEqual([...pf.latest(root).values()].map((r) => [r.feature, r.branch, r.state, r.home]), [['shop', 'main', 'paused', '/x']]);
  assert.strictEqual(pf.move(root, 'shop', 'wrong', 'other'), false, 'from must be the protected branch');
  assert.strictEqual(pf.move(root, 'shop', 'main', 'main'), false);
  assert.strictEqual(pf.move(root, 'nothing', 'main', 'other'), false);
  assert.strictEqual(pf.move(root, 'shop', 'main', 'other'), true);
  assert.strictEqual(pf.note(root, { feature: 'shop', branch: 'other', state: 'armed' }), true);
  assert.deepStrictEqual([...pf.latest(root).values()].map((r) => [r.feature, r.branch, r.state]), [['shop', 'other', 'armed']]);
  assert.deepStrictEqual(pf.lost(root), [{ feature: 'shop', branch: 'other', home: '/x' }]);
});

test('tryNote returns false when the folder cannot be written', () => {
  const { root } = repoOn();
  fs.writeFileSync(path.join(root, 'approvals'), 'a file, not a folder');
  assert.strictEqual(pf.tryNote(root, { feature: 'shop', branch: 'main', state: 'armed' }), false);
  assert.throws(() => pf.note(root, { feature: 'shop', branch: 'main', state: 'armed' }));
});

test('lookup: a protected armed record without a ledger locks its branch and its task branches, not other branches', () => {
  const { repo, root } = repoOn('feature/shop');
  assert.strictEqual(look(repo.top).armed, false);
  pf.note(root, { feature: 'shop', branch: 'feature/shop', state: 'armed', home: repo.top });
  const got = look(repo.top);
  assert.deepStrictEqual([got.armed, got.ambiguous, got.feature, got.kind, got.via, got.missing, got.recordBranch], [true, false, 'shop', 'feature', 'protected', true, 'feature/shop']);
  repo.git(['checkout', '-q', '-b', 'forge/shop/t1']);
  assert.strictEqual(look(repo.top).feature, 'shop');
  repo.git(['checkout', '-q', '-b', 'other']);
  assert.strictEqual(look(repo.top).armed, false);
});

test('lookup: a ledger that is there, or a state that is not armed, locks nothing through the protected store', () => {
  const { repo, root } = repoOn('feature/shop');
  pf.note(root, { feature: 'shop', branch: 'feature/shop', state: 'paused' });
  assert.strictEqual(look(repo.top).armed, false);
  pf.note(root, { feature: 'shop', branch: 'feature/shop', state: 'armed' });
  fs.mkdirSync(path.join(root, 'shop'));
  fs.writeFileSync(path.join(root, 'shop', 'ledger.jsonl'), '');
  assert.strictEqual(look(repo.top).missing, true);
  fs.writeFileSync(path.join(root, 'shop', 'ledger.jsonl'), '{"v":1,"seq":1}\n');
  const forged = look(repo.top);
  assert.deepStrictEqual([forged.armed, forged.via, forged.forged, forged.missing], [true, 'protected', true, undefined], 'a ledger that does not arm the feature here is a forgery');
});

test('forgery: a rebranch, a changed kind or a changed domain path in the unprotected ledger keeps the code locked', () => {
  const helper = require('./helpers/store');
  const store = require('../scripts/lib/store');
  helper.isolateGit();
  const attacks = {
    rebranch: (ctx) => store.append(ctx, 'feature.rebranched', { from: 'feature/shop', to: 'nowhere' }),
    kind: (ctx, file) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"kind":"feature"', '"kind":"quick"')),
    domain: (ctx, file) => fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"domainPath":"docs/domain.md"', '"domainPath":"src/a.js"')),
  };
  for (const name of Object.keys(attacks)) {
    const { repo } = repoOn('feature/shop');
    const ctx = helper.armFixture(repo, { feature: 'shop' });
    const before = store.gateView(repo.top);
    assert.deepStrictEqual([before.armed, before.lock.code], [true, 'locked'], name);
    assert.ok(pf.latest(ctx.controlRoot).get('shop').identity, 'the first hook view notes the identity');
    attacks[name](ctx, path.join(ctx.controlRoot, 'shop', 'ledger.jsonl'));
    const after = store.gateView(repo.top);
    assert.deepStrictEqual([name, after.armed, after.lock.code, after.lock.why], [name, true, 'locked', 'damaged']);
  }
});

function denyProtected(ctx, fn) {
  const dir = protectedStore.repoDir(ctx.controlRoot);
  const list = [dir].concat(fs.readdirSync(dir).map((name) => path.join(dir, name)));
  const modes = list.map((file) => fs.statSync(file).mode & 0o777);
  list.forEach((file) => fs.chmodSync(file, fs.statSync(file).isDirectory() ? 0o555 : 0o444));
  try {
    return fn();
  } finally {
    list.forEach((file, i) => fs.chmodSync(file, modes[i]));
  }
}

test('forgery: a rebranch that no hook recorded (sandboxed Bash) does not move the lock; both branches stay locked', () => {
  const helper = require('./helpers/store');
  const store = require('../scripts/lib/store');
  helper.isolateGit();
  const { repo } = repoOn('feature/shop');
  const ctx = helper.armFixture(repo, { feature: 'shop' });
  store.gateView(repo.top);
  repo.git(['checkout', '-q', '-b', 'nowhere']);
  const moved = helper.ctxFor(repo);
  denyProtected(ctx, () => store.rebranch(moved, 'nowhere'));
  assert.strictEqual(require('../scripts/lib/control').load(path.join(ctx.controlRoot, 'shop'), { fresh: true }).branch, 'nowhere', 'the unprotected ledger and registry moved');
  const there = store.gateView(repo.top);
  assert.deepStrictEqual([there.armed, there.lock.code, there.lock.why], [true, 'locked', 'damaged']);
  assert.strictEqual(pf.latest(ctx.controlRoot).get('shop').branch, 'feature/shop', 'a hook view does not take the branch of the ledger');
  repo.git(['checkout', '-q', 'feature/shop']);
  const home = store.gateView(repo.top);
  assert.deepStrictEqual([home.armed, home.lock.code], [true, 'locked']);
});

test('rebranch outside the sandbox moves the protected branch too, so the new branch is gated and not damaged', () => {
  const helper = require('./helpers/store');
  const store = require('../scripts/lib/store');
  helper.isolateGit();
  const { repo } = repoOn('feature/shop');
  const ctx = helper.armFixture(repo, { feature: 'shop' });
  store.gateView(repo.top);
  repo.git(['branch', '-m', 'feature/shop', 'feature/shop-2']);
  store.rebranch(helper.ctxFor(repo), 'feature/shop-2');
  assert.strictEqual(pf.latest(ctx.controlRoot).get('shop').branch, 'feature/shop-2');
  const view = store.gateView(repo.top);
  assert.deepStrictEqual([view.armed, view.feature, view.lock.why === 'damaged'], [true, 'shop', false]);
});

test('moveForStart: the hook moves an armed feature of this checkout to the current branch when its branch is gone', () => {
  const helper = require('./helpers/store');
  const store = require('../scripts/lib/store');
  helper.isolateGit();
  const { repo } = repoOn('feature/shop');
  const ctx = helper.armFixture(repo, { feature: 'shop' });
  store.gateView(repo.top);
  assert.strictEqual(pf.moveForStart(gitdir.findRepo(repo.top)), null, 'the branch holds the feature: no move');
  repo.git(['checkout', '-q', '-b', 'side']);
  repo.git(['commit', '-q', '--allow-empty', '-m', 'side']);
  assert.strictEqual(pf.moveForStart(gitdir.findRepo(repo.top)), null, 'the old branch is there at another commit: no move');
  repo.git(['branch', '-D', 'feature/shop']);
  assert.deepStrictEqual(pf.moveForStart(gitdir.findRepo(repo.top)), { feature: 'shop', from: 'feature/shop', to: 'side' });
  assert.strictEqual(pf.latest(ctx.controlRoot).get('shop').branch, 'side');
  assert.strictEqual(pf.moveForStart(gitdir.findRepo(repo.top)), null, 'done once');
  const view = store.gateView(repo.top);
  assert.deepStrictEqual([view.armed, view.feature, view.lock.code], [true, 'shop', 'locked'], 'locked through the protected row until the entry moves the ledger');
  store.rebranch(helper.ctxFor(repo), 'side');
  assert.notStrictEqual(store.gateView(repo.top).lock.why, 'damaged');
});

test('moveForStart: no move in a linked worktree, for another home, or when two branches are gone', () => {
  const { repo, root } = repoOn('feature/a');
  pf.note(root, { feature: 'a', branch: 'gone-a', state: 'armed', home: repo.top });
  pf.note(root, { feature: 'b', branch: 'gone-b', state: 'armed', home: repo.top });
  pf.note(root, { feature: 'c', branch: 'gone-c', state: 'armed', home: '/elsewhere' });
  assert.strictEqual(pf.moveForStart(gitdir.findRepo(repo.top)), null);
  const wt = path.join(path.dirname(repo.top), 'wt-linked');
  repo.git(['worktree', 'add', '-q', '-b', 'other', wt]);
  assert.strictEqual(pf.moveForStart(gitdir.findRepo(wt)), null);
  assert.deepStrictEqual([...pf.latest(root).values()].map((r) => r.branch), ['gone-a', 'gone-b', 'gone-c']);
});

test('forgery: a typed pause updates the protected row, so the paused feature is not locked as forged', () => {
  const helper = require('./helpers/store');
  const store = require('../scripts/lib/store');
  helper.isolateGit();
  const { repo } = repoOn('feature/shop');
  const ctx = helper.armFixture(repo, { feature: 'shop' });
  store.gateView(repo.top);
  const typed = helper.ctxFor(repo, { origin: 'typed' });
  store.setState(typed, 'paused');
  assert.strictEqual(pf.latest(ctx.controlRoot).get('shop').state, 'paused');
  assert.strictEqual(store.gateView(repo.top).armed, false);
});

test('lookup: two lost features on one branch are ambiguous; an agent worktree sees every lost feature', () => {
  const { repo, root } = repoOn('feature/shop');
  pf.note(root, { feature: 'shop', branch: 'feature/shop', state: 'armed' });
  pf.note(root, { feature: 'cart', branch: 'feature/shop', state: 'armed' });
  const got = look(repo.top);
  assert.deepStrictEqual([got.armed, got.ambiguous, got.candidates.sort()], [true, true, ['cart', 'shop']]);
  const wt = path.join(path.dirname(repo.top), 'wt');
  repo.git(['worktree', 'add', '-q', '-b', 'worktree-agent-zz99', wt]);
  assert.strictEqual(look(wt).ambiguous, true);
});

test('epoch: a feature name used again after finish and removal is not locked as damaged; the new row takes the new branch and identity', () => {
  const helper = require('./helpers/store');
  const store = require('../scripts/lib/store');
  helper.isolateGit();
  const { repo } = repoOn('feature/shop');
  repo.write('docs/shop/spec.md', '# Spec\n');
  repo.commit('spec');
  const ctx = helper.armFixture(repo, { feature: 'shop', tier: 'S', ui: false });
  helper.approveFixture(ctx, 'spec', ['docs/shop/spec.md']);
  assert.notStrictEqual(store.gateView(repo.top).lock.why, 'damaged');
  const first = pf.latest(ctx.controlRoot).get('shop').identity.armed;
  helper.approveFixture(ctx, 'finish', {}, { tree: 't1' });
  store.gateView(repo.top);
  store.removeFeature(helper.ctxFor(repo), { keepLedger: false });
  assert.strictEqual(pf.latest(ctx.controlRoot).get('shop').state, 'done');
  repo.git(['checkout', '-q', '-b', 'feature/shop-2']);
  const again = helper.armFixture(repo, { feature: 'shop', tier: 'S', ui: false });
  helper.approveFixture(again, 'spec', ['docs/shop/spec.md']);
  const view = store.gateView(repo.top);
  assert.deepStrictEqual([view.armed, view.lock.why === 'damaged', pf.disagrees(ctx.controlRoot, 'shop', view.control)], [true, false, null]);
  const row = pf.latest(ctx.controlRoot).get('shop');
  assert.deepStrictEqual([row.branch, row.state, row.epoch, row.identity.armed !== first], ['feature/shop-2', 'armed', true, true]);
  repo.git(['checkout', '-q', 'feature/shop']);
  assert.strictEqual(store.gateView(repo.top).armed, false, 'the old branch is free');
});

test('epoch: an armed or paused row never takes a new identity through note', () => {
  const { root } = repoOn();
  const id = (armed) => ({ kind: 'feature', docsPath: 'docs/shop', domainPath: null, armed });
  pf.note(root, { feature: 'shop', branch: 'main', state: 'armed', identity: id('sha256:a') });
  assert.strictEqual(pf.note(root, { feature: 'shop', branch: 'other', state: 'armed', identity: id('sha256:b') }), false);
  pf.note(root, { feature: 'shop', branch: 'main', state: 'paused', identity: id('sha256:b') });
  pf.note(root, { feature: 'shop', branch: 'other', state: 'armed', identity: id('sha256:b') });
  assert.deepStrictEqual([pf.latest(root).get('shop').branch, pf.latest(root).get('shop').identity.armed], ['main', 'sha256:a']);
  assert.strictEqual(pf.rearm(root, { feature: 'shop', branch: 'main', state: 'armed' }), false, 'rearm needs an identity');
  assert.strictEqual(pf.rearm(root, { feature: 'shop', branch: 'other', state: 'armed', identity: id('sha256:c') }), true);
  assert.deepStrictEqual([pf.latest(root).get('shop').branch, pf.latest(root).get('shop').identity.armed], ['other', 'sha256:c']);
  assert.strictEqual(pf.rearm(root, { feature: 'shop', branch: 'other', state: 'armed', identity: id('sha256:c') }), false, 'no change: nothing written');
});

test('epoch: a typed adopt that replaces a damaged ledger writes the new identity, so the feature is not locked as damaged', () => {
  const helper = require('./helpers/store');
  const store = require('../scripts/lib/store');
  const live = require('../scripts/lib/live');
  helper.isolateGit();
  const { repo } = repoOn('feature/shop');
  repo.write('docs/shop/spec.md', '# Spec\n');
  repo.commit('spec');
  const ctx = helper.armFixture(repo, { feature: 'shop', tier: 'S', ui: false });
  store.gateView(repo.top);
  const ledgerFile = path.join(ctx.controlRoot, 'shop', 'ledger.jsonl');
  const lines = fs.readFileSync(ledgerFile, 'utf8').split('\n');
  fs.writeFileSync(ledgerFile, lines[0] + '\nBROKEN LINE\n' + lines.slice(1).join('\n'));
  const typed = helper.ctxFor(repo, { origin: 'typed', command: 'adopt' });
  store.adopt(typed, {
    feature: 'shop', kind: 'feature', program: null, tier: 'S', depth: 'standard', repoType: 'existing', docsPath: 'docs/shop', domainPath: 'docs/domain.md',
    base: { ref: null, sha: live.head(typed.repo) }, dirtyAtIntake: [], idea: 'x', ticket: null, extra: {},
  });
  const view = store.gateView(repo.top);
  assert.deepStrictEqual([view.armed, view.lock.why === 'damaged', view.control.damaged, pf.disagrees(ctx.controlRoot, 'shop', view.control)], [true, false, null, null]);
  assert.strictEqual(pf.latest(ctx.controlRoot).get('shop').rearmed, true);
});

test('forgery: a rebranch written by hand into the ledger and registry, one hook view on the other branch, then back: the branch stays locked', () => {
  const helper = require('./helpers/store');
  const store = require('../scripts/lib/store');
  helper.isolateGit();
  const { repo } = repoOn('feature/shop');
  const ctx = helper.armFixture(repo, { feature: 'shop', tier: 'S', ui: false });
  assert.strictEqual(store.gateView(repo.top).lock.code, 'locked');
  repo.git(['checkout', '-q', '-b', 'other']);
  const ledgerFile = path.join(ctx.controlRoot, 'shop', 'ledger.jsonl');
  const lines = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  const event = Object.assign({}, last, { seq: last.seq + 1, t: new Date().toISOString(), type: 'feature.rebranched', data: { from: 'feature/shop', to: 'other' } });
  fs.appendFileSync(ledgerFile, JSON.stringify(event) + '\n');
  fs.rmSync(path.join(ctx.controlRoot, 'shop', 'control.json'), { force: true });
  const regFile = path.join(ctx.controlRoot, 'registry.json');
  const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
  reg.branches.other = reg.branches['feature/shop'];
  delete reg.branches['feature/shop'];
  fs.writeFileSync(regFile, JSON.stringify(reg));
  const there = store.gateView(repo.top);
  assert.deepStrictEqual([there.armed, there.lock.code, there.lock.why], [true, 'locked', 'damaged']);
  assert.strictEqual(pf.latest(ctx.controlRoot).get('shop').branch, 'feature/shop', 'note never moves the branch');
  repo.git(['checkout', '-q', 'feature/shop']);
  const back = store.gateView(repo.top);
  assert.deepStrictEqual([back.armed, back.lock.code], [true, 'locked']);
});
