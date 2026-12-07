'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { armFixture, ctxFor, envFor, isolateGit } = require('./helpers/store');
const created = require('../scripts/lib/created');

isolateGit();

function setup(t, options) {
  const opts = options || {};
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  const bin = path.join(repo.root, 'empty-bin');
  fs.mkdirSync(bin);
  const env = envFor(repo, { PATH: bin, HOME: path.join(repo.root, 'home') });
  const ctx = opts.arm ? armFixture(repo, { tier: 'S', ctx: { env } }) : ctxFor(repo, { env });
  t.after(() => {
    fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
    repo.cleanup();
  });
  return { repo, ctx, env };
}

function rawLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('created: add writes one line with the fields of the format', (t) => {
  const { ctx } = setup(t);
  const { id } = created.add(ctx, { kind: 'branch', ref: 'forge/x/T-001', by: 'wave start', meta: { a: 1 } });
  assert.match(id, /^c-[a-z0-9]+-[0-9a-f]{4}$/);
  const lines = rawLines(path.join(ctx.controlRoot, 'created.jsonl'));
  assert.strictEqual(lines.length, 1);
  assert.deepStrictEqual(Object.keys(lines[0]), ['id', 'ts', 'feature', 'kind', 'ref', 'scope', 'pid', 'by', 'meta']);
  assert.strictEqual(lines[0].scope, 'run');
  assert.strictEqual(lines[0].pid, process.pid);
  assert.strictEqual(lines[0].feature, null);
  assert.strictEqual(lines[0].by, 'wave start');
});

test('created: a feature entry goes to the file of the feature, another one to the repo file', (t) => {
  const { ctx } = setup(t, { arm: true });
  created.add(ctx, { kind: 'branch', ref: 'forge/feat/T-001', scope: 'feature' });
  created.add(ctx, { kind: 'branch', ref: 'forge/none/T-001', feature: null });
  assert.strictEqual(rawLines(ctx.feature.paths.created)[0].feature, 'feat');
  assert.strictEqual(rawLines(path.join(ctx.controlRoot, 'created.jsonl'))[0].feature, null);
  assert.strictEqual(created.list(ctx).length, 2);
  assert.deepStrictEqual(created.list(ctx, { feature: 'feat' }).map((e) => e.ref), ['forge/feat/T-001']);
  assert.deepStrictEqual(created.list(ctx, { scope: 'run' }).map((e) => e.ref), ['forge/none/T-001']);
});

test('created: record first', (t) => {
  const { ctx } = setup(t);
  const made = created.makeTemp(ctx, { purpose: 'Temp Clone' });
  assert.ok(fs.statSync(made.path).isDirectory());
  assert.match(path.basename(made.path), /^temp-clone-[0-9a-f]{6}$/);
  assert.strictEqual(path.dirname(made.path), ctx.tempRoot);
  assert.strictEqual(created.list(ctx)[0].ref, made.path);
  assert.strictEqual(created.tempRoot(ctx), ctx.tempRoot);

  fs.rmSync(ctx.tempRoot, { recursive: true, force: true });
  const file = path.join(ctx.controlRoot, 'created.jsonl');
  fs.rmSync(file);
  fs.mkdirSync(file);
  assert.throws(() => created.makeTemp(ctx, { purpose: 'x' }));
  assert.strictEqual(fs.existsSync(ctx.tempRoot), false, 'no folder may exist when the line could not be written');
});

test('created: fold and aliases', (t) => {
  const { ctx } = setup(t);
  const dir = path.join(ctx.tempRoot, 'clone-1');
  const a = created.add(ctx, { kind: 'temp-clone', path: dir });
  const b = created.add(ctx, { kind: 'compose-project', name: 'forge-abc' });
  const c = created.add(ctx, { kind: 'build-cache', ref: path.join(ctx.tempRoot, 'cache-1') });
  const d = created.add(ctx, { kind: 'process', ref: 4242 });
  let all = created.list(ctx);
  assert.deepStrictEqual(all.map((e) => e.kind), ['dir', 'compose', 'cache', 'process']);
  assert.strictEqual(all[0].meta.purpose, 'temp-clone');
  assert.strictEqual(all[1].ref, 'forge-abc');
  assert.strictEqual(all[3].ref, '4242');

  created.markRemoved(ctx, a.id, { how: 'test', bytes: 12 });
  created.close(ctx, 'forge-abc');
  created.keep(ctx, c.id, 'user: still needed');
  fs.appendFileSync(path.join(ctx.controlRoot, 'created.jsonl'), '{"id":"c-cut","kind":"dir","ref":"/x');
  all = created.list(ctx);
  assert.deepStrictEqual(all.map((e) => e.id), [c.id, d.id]);
  assert.strictEqual(all[0].kept, true);
  assert.strictEqual(all[0].reason, 'user: still needed');
  const every = created.list(ctx, { live: false });
  assert.strictEqual(every.length, 4);
  assert.strictEqual(every.find((e) => e.id === a.id).bytes, 12);
  assert.strictEqual(every.find((e) => e.id === b.id).removed, true);

  created.keep(ctx, 'u-12ab34', 'user: demo');
  assert.deepStrictEqual(created.marks(ctx)['u-12ab34'], { kept: true, reason: 'user: demo', removed: false });
});

test('created: bad input has a code', (t) => {
  const { ctx } = setup(t);
  assert.throws(() => created.add(ctx, { kind: 'nope', ref: 'x' }), { code: 'EBADKIND' });
  assert.throws(() => created.add(ctx, { kind: 'dir', ref: 'relative/path' }), { code: 'EBADREF' });
  assert.throws(() => created.add(ctx, { kind: 'branch' }), { code: 'EBADREF' });
  assert.throws(() => created.keep(ctx, 'c-1', '  '), { code: 'ENOREASON' });
  assert.strictEqual(fs.existsSync(path.join(ctx.controlRoot, 'created.jsonl')), false);
  const outside = ctxFor(fs.mkdtempSync(path.join(path.dirname(ctx.repo.top), 'plain-')));
  assert.throws(() => created.add(outside, { kind: 'branch', ref: 'x' }), { code: 'EREPO' });
});

test('created: concurrent add', async (t) => {
  const { ctx, env } = setup(t);
  const script = path.join(path.dirname(ctx.repo.top), 'add.js');
  fs.writeFileSync(script, [
    `const { createCtx } = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'ctx.js'))});`,
    `const created = require(${JSON.stringify(path.join(__dirname, '..', 'scripts', 'lib', 'created.js'))});`,
    'const ctx = createCtx({ cwd: process.cwd(), stream: { write() { return true; } } });',
    "created.add(ctx, { kind: 'branch', ref: 'forge/x/T-' + process.argv[2] });",
  ].join('\n'));
  const childEnv = Object.assign({}, process.env, env, { PATH: process.env.PATH });
  const runs = [];
  for (let i = 0; i < 20; i += 1) {
    runs.push(new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [script, String(i)], { cwd: ctx.repo.top, env: childEnv, stdio: 'ignore' });
      child.on('error', reject);
      child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('exit ' + code))));
    }));
  }
  await Promise.all(runs);
  const lines = rawLines(path.join(ctx.controlRoot, 'created.jsonl'));
  assert.strictEqual(lines.length, 20);
  assert.strictEqual(new Set(lines.map((line) => line.id)).size, 20);
  assert.strictEqual(new Set(lines.map((line) => line.ref)).size, 20);
});

test('created: the first add of a repo is written to cache/repos.json', (t) => {
  const { ctx } = setup(t);
  created.add(ctx, { kind: 'branch', ref: 'forge/x/T-1' });
  created.add(ctx, { kind: 'branch', ref: 'forge/x/T-2' });
  const stored = JSON.parse(fs.readFileSync(path.join(ctx.personal, 'cache', 'repos.json'), 'utf8'));
  assert.strictEqual(stored.repos.length, 1);
  assert.deepStrictEqual(Object.keys(stored.repos[0]), ['hash', 'commonDir', 'tempRoot', 'lastUsed']);
  assert.strictEqual(stored.repos[0].tempRoot, ctx.tempRoot);
  assert.match(stored.repos[0].lastUsed, /^\d{4}-\d{2}-\d{2}$/);
});

test('created: watchDir records new children, sync and async', async (t) => {
  const { ctx } = setup(t);
  const root = path.join(ctx.tempRoot, 'cache-root');
  fs.mkdirSync(path.join(root, 'old'), { recursive: true });
  const value = created.watchDir(ctx, { root, meta: { cwd: '/somewhere/else' } }, () => {
    fs.mkdirSync(path.join(root, 'new-1'));
    return 7;
  });
  assert.strictEqual(value, 7);
  const later = await created.watchDir(ctx, { root, scope: 'feature' }, async () => {
    fs.mkdirSync(path.join(root, 'new-2'));
    return 'done';
  });
  assert.strictEqual(later, 'done');
  const all = created.list(ctx);
  assert.deepStrictEqual(all.map((e) => [e.kind, path.basename(e.ref), e.scope]), [['cache', 'new-1', 'run'], ['cache', 'new-2', 'feature']]);
  assert.strictEqual(all[0].meta.cwd, '/somewhere/else');
});

test('created: sizeOf never follows a symlink; knownCacheRoots lists only folders that exist', (t) => {
  const { ctx, repo } = setup(t);
  const dir = path.join(repo.root, 'sized');
  const big = path.join(repo.root, 'big');
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.mkdirSync(big);
  fs.writeFileSync(path.join(dir, 'a'), 'x'.repeat(100));
  fs.writeFileSync(path.join(dir, 'sub', 'b'), 'x'.repeat(50));
  fs.writeFileSync(path.join(big, 'huge'), 'x'.repeat(100000));
  let linked = true;
  try {
    fs.symlinkSync(big, path.join(dir, 'link'), 'dir');
  } catch (err) {
    linked = false;
  }
  const size = created.sizeOf(dir);
  assert.ok(size >= 150 && size < 5000, 'size ' + size);
  assert.strictEqual(created.sizeOf(path.join(dir, 'missing')), 0);
  assert.ok(linked || process.platform === 'win32');

  const home = path.join(repo.root, 'home');
  assert.deepStrictEqual(created.knownCacheRoots({ HOME: home }, 'darwin'), []);
  const runfile = path.join(home, 'Library', 'Application Support', 'dotnet', 'runfile');
  fs.mkdirSync(runfile, { recursive: true });
  assert.deepStrictEqual(created.knownCacheRoots({ HOME: home }, 'darwin'), [{ name: 'dotnet-runfile', path: runfile }]);
  assert.deepStrictEqual(created.knownCacheRoots({ HOME: home }, 'linux'), []);
  assert.ok(ctx);
});

test('created: remove deletes a recorded temp folder and marks it; an unknown ref is not touched', (t) => {
  const { ctx } = setup(t);
  const made = created.makeTemp(ctx, { purpose: 'clone' });
  fs.writeFileSync(path.join(made.path, 'f'), 'x'.repeat(10));
  const done = created.remove(ctx, made.path);
  assert.deepStrictEqual(done, { removed: true, bytes: 10, reason: null });
  assert.strictEqual(fs.existsSync(made.path), false);
  assert.deepStrictEqual(created.list(ctx), []);
  assert.deepStrictEqual(created.remove(ctx, '/nowhere/at/all'), { removed: false, bytes: 0, reason: 'not in the list' });
});

test('created: startedAt reads the start time of a live process', { skip: process.platform === 'win32' }, () => {
  const text = created.startedAt(process.pid);
  assert.ok(typeof text === 'string' && text.length > 8, String(text));
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  assert.strictEqual(created.startedAt(dead), null);
});
