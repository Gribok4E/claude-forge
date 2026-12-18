'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeWorld } = require('./fixtures/06-parallel/world');
const created = require('../scripts/lib/created');
const slots = require('../scripts/lib/slots');
const store = require('../scripts/lib/store');

const ITEMS = [
  { id: 'F-01', slug: 'pay-refunds' }, { id: 'F-02', slug: 'pay-export' }, { id: 'F-03', slug: 'pay-audit' },
  { id: 'F-04', slug: 'pay-limits' }, { id: 'F-05', slug: 'pay-linked' }, { id: 'F-06', slug: 'Bad Slug' },
];
const SETS = [['F-01', 'F-02', 'F-03', 'F-04']];

function programStub(sets) {
  return {
    parseRoadmap(text) { return { items: text.includes('roadmap') ? ITEMS : [] }; },
    parallelSets() { return sets || SETS; },
  };
}

function programWorld(t, options) {
  const w = makeWorld(t, Object.assign({ feature: 'shop', tier: 'L', kind: 'program', agent: null, brief: false }, options));
  w.repo.write('docs/shop/roadmap.md', '# roadmap\n');
  w.deps = { program: programStub() };
  w.add = (item, deps) => slots.addCheckout(w.ctxAt(w.repo.top), item, { deps: deps || w.deps });
  w.target = (slug) => path.join(w.repo.root, `repo-${slug}`);
  return w;
}

function codeOf(fn) {
  try {
    fn();
  } catch (err) {
    return { code: err.code, message: err.message };
  }
  return { code: null, message: null };
}

test('slots: slotOf is 0 for the main checkout, an unknown folder and a broken file', (t) => {
  const w = programWorld(t);
  const ctx = w.ctxAt(w.repo.top);
  assert.strictEqual(slots.slotOf(ctx.controlRoot, w.repo.top), 0);
  assert.strictEqual(slots.slotOf(ctx.controlRoot, path.join(w.repo.root, 'nowhere')), 0);
  assert.strictEqual(slots.slotOf(null, w.repo.top), 0);
  fs.writeFileSync(path.join(ctx.controlRoot, slots.FILE), '{"slots":');
  assert.strictEqual(slots.slotOf(ctx.controlRoot, w.repo.top), 0);
  assert.deepStrictEqual(slots.read(ctx.controlRoot), []);
});

test('slots: when git cannot write .git/worktrees (the sandbox), add refuses with the command for the user terminal and keeps no live record', { skip: process.platform === 'win32' && 'chmod does not make a folder read-only on Windows' }, (t) => {
  const w = programWorld(t);
  const ctx = w.ctxAt(w.repo.top);
  const denied = path.join(w.repo.top, '.git', 'worktrees');
  fs.mkdirSync(denied, { recursive: true });
  const before = created.list(ctx, {}).length;
  const mode = fs.statSync(denied).mode & 0o777;
  fs.chmodSync(denied, 0o555);
  let got;
  try {
    got = codeOf(() => w.add('F-01'));
  } finally {
    fs.chmodSync(denied, mode);
  }
  assert.strictEqual(got.code, 'ESLOT_SANDBOX');
  assert.match(got.message, /^refused: git cannot write the new checkout from here .+ The user runs it in a terminal: cd ".+" && node ".+cli\.js" wt add F-01$/);
  assert.strictEqual(created.list(ctx, {}).length, before);
  assert.deepStrictEqual(slots.read(ctx.controlRoot).filter((row) => row.slot > 0), []);
  assert.strictEqual(w.add('F-01').slot, 1, 'a later run outside the sandbox works');
});

test('slots: lowest free slot; a 4th checkout refused; a non-program refused; linked items refused', (t) => {
  const w = programWorld(t);
  const ctx = w.ctxAt(w.repo.top);
  const first = w.add('F-01');
  assert.deepStrictEqual(first, { path: w.target('pay-refunds'), branch: 'feature/pay-refunds', slot: 1, item: 'F-01', slug: 'pay-refunds' });
  assert.strictEqual(w.git(first.path, ['rev-parse', '--abbrev-ref', 'HEAD']), 'feature/pay-refunds');
  assert.strictEqual(w.git(first.path, ['rev-parse', 'HEAD']), w.base);
  assert.strictEqual(slots.slotOf(ctx.controlRoot, first.path), 1);
  assert.deepStrictEqual(store.lastEvent(ctx, 'wt.added').data,
    { item: 'F-01', slug: 'pay-refunds', branch: 'feature/pay-refunds', pathRel: '../repo-pay-refunds', slot: 1 });
  const made = created.list(ctx, { feature: 'shop' }).map((entry) => `${entry.kind}:${path.basename(entry.ref)}`).sort();
  assert.deepStrictEqual(made, ['branch:pay-refunds', 'worktree:repo-pay-refunds']);

  assert.strictEqual(w.add('pay-export').slot, 2);
  w.repo.git(['worktree', 'remove', '--force', first.path]);
  w.repo.git(['branch', '-D', 'feature/pay-refunds']);
  assert.strictEqual(w.add('F-01').slot, 1);
  assert.strictEqual(w.add('F-03').slot, 3);
  const stored = JSON.parse(fs.readFileSync(path.join(ctx.controlRoot, slots.FILE), 'utf8'));
  assert.deepStrictEqual([stored.v, stored.slots.map((row) => row.slot)], [1, [0, 1, 2, 3]]);
  assert.deepStrictEqual(stored.slots.map((row) => [row.item || null, row.program || null]), [[null, null], ['F-01', 'shop'], ['F-02', 'shop'], ['F-03', 'shop']]);
  assert.deepStrictEqual(slots.rowOf(ctx.controlRoot, w.target('pay-export')),
    { slot: 2, path: w.target('pay-export'), branch: 'feature/pay-export', item: 'F-02', program: 'shop' });
  assert.strictEqual(slots.rowOf(ctx.controlRoot, w.repo.top), null);
  assert.strictEqual(slots.rowOf(ctx.controlRoot, path.join(w.repo.root, 'nowhere')), null);
  assert.strictEqual(slots.rowOf(null, w.repo.top), null);

  const full = codeOf(() => w.add('F-04'));
  assert.deepStrictEqual([full.code, full.message], ['ESLOT_FULL', 'refused: 3 feature checkouts are open; finish one first']);
  assert.ok(!fs.existsSync(w.target('pay-limits')));

  const list = slots.listCheckouts(w.ctxAt(w.repo.top));
  assert.deepStrictEqual(list.map((row) => [row.slot, row.branch, row.feature, row.exists]), [
    [0, 'feature/shop', 'shop', true], [1, 'feature/pay-refunds', null, true], [2, 'feature/pay-export', null, true], [3, 'feature/pay-audit', null, true],
  ]);
});

test('slots: a feature that is no program, and a folder of a program item reached from a plain feature, are refused', (t) => {
  const w = makeWorld(t, { agent: null });
  const plain = codeOf(() => slots.addCheckout(w.ctxAt(w.repo.top), 'F-01', { deps: { program: programStub() } }));
  assert.deepStrictEqual([plain.code, plain.message], ['ESLOT_NOT_PROGRAM', 'refused: only a program (tier L) has parallel features']);
  w.repo.git(['switch', '-q', '-c', 'free']);
  assert.strictEqual(codeOf(() => slots.addCheckout(w.ctxAt(w.repo.top), 'F-01', { deps: { program: programStub() } })).code, 'ESLOT_NOT_PROGRAM');
  assert.deepStrictEqual(slots.listCheckouts(null), []);
});

test('slots: linked items, an unknown item, a taken folder, a taken branch and a missing roadmap are refused', (t) => {
  const w = programWorld(t);
  w.add('F-01');
  const linked = codeOf(() => w.add('F-05'));
  assert.deepStrictEqual([linked.code, linked.message],
    ['ESLOT_LINKED', 'refused: F-05 cannot run next to F-01: the roadmap links them (dependency or shared hot area)']);
  assert.ok(!fs.existsSync(w.target('pay-linked')));
  assert.strictEqual(w.add('F-05', { program: programStub([['F-01', 'F-05']]) }).slot, 2);

  assert.strictEqual(codeOf(() => w.add('F-99')).code, 'ESLOT_UNKNOWN');
  assert.strictEqual(codeOf(() => w.add('F-06')).code, 'ESLOT_UNKNOWN');
  assert.strictEqual(codeOf(() => w.add('')).code, 'ESLOT_UNKNOWN');

  fs.mkdirSync(w.target('pay-export'));
  const folder = codeOf(() => w.add('F-02'));
  assert.deepStrictEqual([folder.code, folder.message], ['ESLOT_EXISTS', `refused: folder ${w.target('pay-export')} exists`]);
  fs.rmdirSync(w.target('pay-export'));
  w.repo.git(['branch', 'feature/pay-export']);
  const branch = codeOf(() => w.add('F-02'));
  assert.deepStrictEqual([branch.code, branch.message], ['ESLOT_EXISTS', 'refused: branch feature/pay-export exists']);

  assert.strictEqual(codeOf(() => w.add('F-03', { program: null })).code, 'ESLOT_NO_ROADMAP');
  fs.rmSync(path.join(w.repo.top, 'docs', 'shop', 'roadmap.md'));
  assert.strictEqual(codeOf(() => w.add('F-03')).code, 'ESLOT_NO_ROADMAP');
  assert.strictEqual(slots.read(w.ctxAt(w.repo.top).controlRoot).length, 3);
});

test('slots: a feature of a program reaches the program record', (t) => {
  const w = programWorld(t);
  w.repo.git(['switch', '-q', '-c', 'feature/pay-refunds']);
  const ctx = w.ctxAt(w.repo.top);
  store.arm(ctx, {
    feature: 'pay-refunds', branch: 'feature/pay-refunds', kind: 'feature', program: 'shop', tier: 'M', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/pay-refunds', domainPath: 'docs/domain.md', base: { ref: null, sha: w.base }, dirtyAtIntake: [], idea: 'x', ticket: null, extra: {},
  });
  const fresh = w.ctxAt(w.repo.top);
  assert.deepStrictEqual([fresh.feature.name, fresh.feature.control.program], ['pay-refunds', 'shop']);
  const result = slots.addCheckout(fresh, 'F-02', { deps: w.deps });
  assert.deepStrictEqual([result.slot, result.branch], [1, 'feature/pay-export']);
  const linked = codeOf(() => slots.addCheckout(w.ctxAt(w.repo.top), 'F-05', { deps: w.deps }));
  assert.strictEqual(linked.code, 'ESLOT_LINKED');
});

test('slots: an open item is found by the item of its row after the branch of that checkout was renamed', (t) => {
  const w = programWorld(t);
  const first = w.add('F-01');
  w.git(first.path, ['branch', '-m', 'feature/2026-12-07-pay-refunds']);
  const linked = codeOf(() => w.add('F-05'));
  assert.strictEqual(linked.code, 'ESLOT_LINKED');
  const list = slots.listCheckouts(w.ctxAt(w.repo.top));
  assert.deepStrictEqual(list.map((row) => row.branch), ['feature/shop', 'feature/2026-12-07-pay-refunds']);
});

test('slots: the branch of a new checkout takes the branch prefix that the repository uses most', (t) => {
  const w = programWorld(t);
  w.repo.git(['branch', 'feat/one']);
  w.repo.git(['branch', 'feat/two']);
  assert.strictEqual(w.add('F-02').branch, 'feat/pay-export');
});
