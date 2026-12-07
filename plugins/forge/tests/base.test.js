'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, envFor, touchAlive, isolateGit } = require('./helpers/store');
const store = require('../scripts/lib/store');
const live = require('../scripts/lib/live');
const base = require('../scripts/commands/base');

isolateGit();

function setup(t, options) {
  const opts = Object.assign({ base: 'origin/main', remote: true, behind: true }, options);
  const repo = makeRepo({ files: { 'shared.txt': 'one\ntwo\nthree\n', 'b.txt': 'b\n' } });
  t.after(() => repo.cleanup());
  if (opts.remote) {
    const bare = path.join(repo.root, 'remote.git');
    execFileSync('git', ['init', '-q', '--bare', bare], { stdio: 'ignore' });
    repo.git(['remote', 'add', 'origin', bare]);
    repo.git(['push', '-q', 'origin', 'main']);
  }
  repo.git(['checkout', '-q', '-b', 'feature/x']);
  repo.write('shared.txt', 'one\nFEATURE\nthree\n');
  repo.commit('feature 1');
  if (opts.behind) {
    repo.git(['checkout', '-q', 'main']);
    repo.write('shared.txt', 'one\nBASE\nthree\n');
    repo.commit('base 1');
    repo.write('b.txt', 'b2\n');
    repo.commit('base 2');
    if (opts.remote) repo.git(['push', '-q', 'origin', 'main']);
    repo.git(['checkout', '-q', 'feature/x']);
  }
  if (opts.remote && opts.fetch !== false) repo.git(['fetch', '-q', 'origin']);
  const lines = [];
  const stream = { write(text) { lines.push(...String(text).split(/\r?\n/).filter(Boolean)); return true; } };
  const ctx = ctxFor(repo, { env: envFor(repo), stream, origin: 'cli', command: 'base', now: opts.now });
  fs.mkdirSync(path.join(repo.top, 'docs', 'feat'), { recursive: true });
  store.arm(ctx, {
    feature: 'feat', branch: ctx.branch, kind: 'feature', program: null, tier: 'M', depth: 'standard', repoType: 'existing',
    docsPath: 'docs/feat', domainPath: 'docs/domain.md', base: { ref: opts.base, sha: live.head(ctx.repo) },
    dirtyAtIntake: [], idea: 'fixture feature', ticket: null, extra: opts.extra || {},
  });
  touchAlive(repo);
  ctx.reload();
  return { repo, ctx, lines };
}

async function exitOf(ctx, argv) {
  try {
    const code = await base.run(ctx, argv || []);
    ctx.out.finish();
    return { code, message: null };
  } catch (err) {
    if (!Number.isInteger(err.exit)) throw err;
    return { code: err.exit, message: err.message };
  }
}

test('base: the module has the command shape', () => {
  assert.strictEqual(base.name, 'base');
  assert.deepStrictEqual(base.needs, { repo: true, feature: true, alive: 'armed' });
  assert.ok(base.summary.length > 10 && base.usage === 'forgectl base');
});

test('base: prints behind, overlap and the conflict, writes base.checked and touches nothing', async (t) => {
  const { repo, ctx, lines } = setup(t);
  const head = repo.git(['rev-parse', 'HEAD']);
  const status = repo.git(['status', '--porcelain']);
  assert.deepStrictEqual(await exitOf(ctx), { code: 0, message: null });
  const sha = repo.git(['rev-parse', '--short=7', 'origin/main']);
  assert.match(lines[0], new RegExp(`^base: origin/main @ ${sha} \\(fetched \\d+ min ago\\)$`));
  assert.deepStrictEqual(lines.slice(1), [
    'branch: feature/x  ahead 1, behind 2',
    'changed on both sides: 1 file',
    '  shared.txt',
    'merge rehearsal: CONFLICT in 1 file (the working tree was not touched)',
    '  shared.txt',
    'published: no',
    'next: ask the user: merge origin/main now, or later (the final report will say "behind 2")',
  ]);
  const event = store.lastEvent(ctx, 'base.checked');
  assert.deepStrictEqual(Object.keys(event.data).sort(), ['ahead', 'behind', 'conflicts', 'fetchedAt', 'overlap', 'published', 'ref', 'sha', 'tree']);
  assert.strictEqual(event.data.tree, ctx.live.tree());
  assert.deepStrictEqual([event.data.ref, event.data.sha, event.data.behind, event.data.ahead, event.data.overlap, event.data.conflicts, event.data.published], ['origin/main', sha, 2, 1, 1, 1, false]);
  assert.strictEqual(repo.git(['rev-parse', 'HEAD']), head);
  assert.strictEqual(repo.git(['status', '--porcelain']), status);
});

test('base: never fetched says that the freshness is unknown', async (t) => {
  const { ctx, lines } = setup(t, { fetch: false });
  assert.strictEqual((await exitOf(ctx)).code, 0);
  assert.match(lines[0], /^base: origin\/main @ [0-9a-f]{7} \(never fetched: freshness unknown\)$/);
  assert.strictEqual(store.lastEvent(ctx, 'base.checked').data.fetchedAt, null);
});

test('base: no remote compares with the local base branch', async (t) => {
  const { ctx, lines } = setup(t, { remote: false, base: 'main' });
  assert.strictEqual((await exitOf(ctx)).code, 0);
  assert.strictEqual(lines[0], 'base: no remote. Compared with local main.');
  assert.match(lines[1], /^base: main @ [0-9a-f]{7}$/);
  assert.strictEqual(lines[2], 'branch: feature/x  ahead 1, behind 2');
});

test('base: a branch that is not behind has nothing to do', async (t) => {
  const { ctx, lines } = setup(t, { behind: false });
  assert.strictEqual((await exitOf(ctx)).code, 0);
  assert.deepStrictEqual(lines.slice(1), [
    'branch: feature/x  ahead 1, behind 0',
    'changed on both sides: 0 files',
    'merge rehearsal: not needed (the branch is not behind)',
    'published: no',
    'next: nothing to do: the branch holds the whole base',
  ]);
});

test('base: refuses without a stored base, for a base that is gone and for an argument', async (t) => {
  const none = setup(t, { base: null });
  assert.deepStrictEqual(await exitOf(none.ctx), { code: 1, message: 'base: no base branch is stored. Ask the user for the base branch.' });
  assert.strictEqual(store.lastEvent(none.ctx, 'base.checked'), null);
  const gone = setup(t, { base: 'origin/nowhere' });
  assert.deepStrictEqual(await exitOf(gone.ctx), { code: 1, message: 'base: the base origin/nowhere is not in this repository. Ask the user for the base branch.' });
  assert.deepStrictEqual(await exitOf(gone.ctx, ['--fetch']), { code: 2, message: 'forgectl base: usage: forgectl base' });
});

test('base: render covers an old git, a clean rehearsal, old fetches and the rebase mode', () => {
  const state = { known: true, remote: 'origin', base: 'develop', ref: 'origin/develop', sha: '4c1e2aa', behind: 2, ahead: 14, fetchedAt: '2026-01-01T00:00:00Z', overlap: [], rehearsal: null, published: false };
  const at = (iso) => ({ branch: 'feature/x', now: new Date(iso) });
  const old = base.render(state, at('2026-01-01T03:10:00Z'));
  assert.strictEqual(old[0], 'base: origin/develop @ 4c1e2aa (fetched 3 h ago)');
  assert.ok(old.includes('merge rehearsal: skipped (git < 2.38)'));
  assert.strictEqual(base.render(state, at('2026-01-04T00:00:00Z'))[0], 'base: origin/develop @ 4c1e2aa (fetched 3 days ago)');
  const clean = base.render(Object.assign({}, state, { rehearsal: { ok: true, conflicts: [] } }), Object.assign(at('2026-01-01T00:05:00Z'), { sync: 'rebase' }));
  assert.ok(clean.includes('merge rehearsal: clean (the working tree was not touched)'));
  assert.strictEqual(clean[clean.length - 1], 'next: ask the user: rebase on origin/develop now, or later (the final report will say "behind 2")');
  const published = base.render(Object.assign({}, state, { published: true }), Object.assign(at('2026-01-01T00:05:00Z'), { sync: 'rebase' }));
  assert.match(published[published.length - 1], /^next: ask the user: merge origin\/develop now/);
  const many = base.render(Object.assign({}, state, { overlap: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }), at('2026-01-01T00:05:00Z'));
  assert.ok(many.includes('  ... 2 more') && many.length <= 40);
});
