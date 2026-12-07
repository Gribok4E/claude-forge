'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cache = require('../scripts/lib/cache');
const paths = require('../scripts/lib/paths');

let dir;
let n = 0;
test.before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge cache ')); });
test.after(() => { fs.rmSync(dir, { recursive: true, force: true }); });
const ctxOf = () => {
  const base = path.join(dir, 'case ' + (n += 1));
  return { personal: path.join(base, 'personal'), repo: { top: path.join(base, 'repo'), commonDir: path.join(base, 'repo', '.git') }, now: () => new Date('2026-12-07T09:30:00.000Z') };
};

test('get: null when missing; put and get round trip; the lock folder is gone', () => {
  const ctx = ctxOf();
  assert.strictEqual(cache.get(ctx, 'doctor'), null);
  assert.strictEqual(fs.existsSync(ctx.personal), false);
  cache.put(ctx, 'doctor', { t: 1, results: [{ name: 'node', status: 'ok' }] });
  assert.deepStrictEqual(cache.get(ctx, 'doctor'), { t: 1, results: [{ name: 'node', status: 'ok' }] });
  assert.ok(fs.existsSync(path.join(ctx.personal, 'cache', 'doctor.json')));
  assert.deepStrictEqual(fs.readdirSync(path.join(ctx.personal, 'locks')), []);
  assert.deepStrictEqual(fs.readdirSync(path.join(ctx.personal, 'cache')), ['doctor.json']);
});

test('update: read-modify-write; a broken file counts as missing', () => {
  const ctx = ctxOf();
  assert.deepStrictEqual(cache.update(ctx, 'counter', (old) => ({ n: (old ? old.n : 0) + 1 })), { n: 1 });
  assert.deepStrictEqual(cache.update(ctx, 'counter', (old) => ({ n: old.n + 1 })), { n: 2 });
  fs.writeFileSync(path.join(ctx.personal, 'cache', 'counter.json'), '{ "n": ');
  assert.strictEqual(cache.get(ctx, 'counter'), null);
  assert.deepStrictEqual(cache.update(ctx, 'counter', (old) => ({ n: old ? 99 : 1 })), { n: 1 });
});

test('the name must match ^[a-z][a-z0-9-]*$', () => {
  const ctx = ctxOf();
  for (const name of ['', 'Doctor', '../x', 'a/b', 'a.b', '9a', null]) {
    assert.throws(() => cache.get(ctx, name), { code: 'ENAME' }, String(name));
    assert.throws(() => cache.put(ctx, name, {}), { code: 'ENAME' }, String(name));
  }
});

test('facts: put and get, in the file facts-<repo hash>.json', () => {
  const ctx = ctxOf();
  assert.strictEqual(cache.getFact(ctx, 'build'), null);
  cache.putFact(ctx, 'build', 'dotnet build Shop.sln --nologo -v q', 41200);
  cache.putFact(ctx, 'test', 'dotnet test Shop.sln --no-build');
  assert.deepStrictEqual(cache.getFact(ctx, 'build'), { value: 'dotnet build Shop.sln --nologo -v q', ms: 41200, valid: true });
  assert.deepStrictEqual(cache.getFact(ctx, 'test'), { value: 'dotnet test Shop.sln --no-build', ms: null, valid: true });
  const stored = JSON.parse(fs.readFileSync(path.join(ctx.personal, 'cache', `facts-${paths.repoHash(ctx.repo)}.json`), 'utf8'));
  assert.strictEqual(stored.v, 1);
  assert.deepStrictEqual(stored.facts.build, { value: 'dotnet build Shop.sln --nologo -v q', t: '2026-12-07T09:30:00.000Z', ms: 41200 });
  cache.putFact(ctx, 'time.build', 39000);
  assert.strictEqual(cache.getFact(ctx, 'time.build').value, 39000);
});

test('facts: a changed manifest makes every fact stale, and the next put drops the stale ones', () => {
  const ctx = ctxOf();
  cache.putFact(ctx, 'build', 'make');
  cache.putFact(ctx, 'test', 'make test');
  const name = `facts-${paths.repoHash(ctx.repo)}`;
  cache.update(ctx, name, (stored) => Object.assign(stored, { manifest: 'sha256:old' }));
  assert.strictEqual(cache.getFact(ctx, 'build').valid, false);
  assert.strictEqual(cache.getFact(ctx, 'test').valid, false);
  cache.putFact(ctx, 'build', 'make all');
  assert.deepStrictEqual(cache.getFact(ctx, 'build'), { value: 'make all', ms: null, valid: true });
  assert.strictEqual(cache.getFact(ctx, 'test'), null);
});

test('facts: unknown key, secret-like or too long value, no repo', () => {
  const ctx = ctxOf();
  assert.throws(() => cache.putFact(ctx, 'deploy', 'x'), { code: 'EKEY' });
  assert.throws(() => cache.getFact(ctx, 'time.deploy'), { code: 'EKEY' });
  for (const value of ['run --password=abc', 'x TOKEN: 123', 'ApiKey = 9', 'x'.repeat(301)]) {
    assert.throws(() => cache.putFact(ctx, 'start', value), { code: 'EVALUE' }, value.slice(0, 20));
  }
  assert.strictEqual(cache.getFact(ctx, 'start'), null);
  assert.throws(() => cache.putFact(Object.assign(ctxOf(), { repo: null }), 'build', 'make'), { code: 'EREPO' });
});
