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
  assert.strictEqual(pf.note(root, { feature: 'shop', branch: 'other', state: 'armed' }), true);
  assert.deepStrictEqual([...pf.latest(root).values()].map((r) => [r.feature, r.branch, r.state]), [['shop', 'other', 'armed']]);
  assert.deepStrictEqual(pf.lost(root), [{ feature: 'shop', branch: 'other', home: null }]);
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
    rebranch: (ctx) => store.rebranch(ctx, 'nowhere'),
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
