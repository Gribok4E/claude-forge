'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, isolateGit } = require('./helpers/store');
const cache = require('../scripts/lib/cache');
const facts = require('../scripts/commands/facts');

isolateGit();

function setup(files) {
  const repo = makeRepo({ files: files || { 'package.json': '{}\n', 'src/app.js': 'x\n' } });
  const io = { out: '', err: '' };
  const make = () => {
    const ctx = ctxFor(repo, { command: 'facts', stream: { write(text) { io.out += text; return true; } } });
    ctx.stderr = { write(text) { io.err += text; return true; } };
    return ctx;
  };
  const call = (...argv) => {
    io.out = '';
    io.err = '';
    const ctx = make();
    const code = facts.run(ctx, argv);
    ctx.out.finish();
    return { code, out: io.out, err: io.err, lines: io.out.split('\n').filter(Boolean) };
  };
  return { repo, call, make };
}

test('module shape', () => {
  assert.strictEqual(facts.name, 'facts');
  assert.strictEqual(typeof facts.summary, 'string');
  assert.strictEqual(facts.usage, 'forgectl facts [show | get <key> | set <key> <value> | clear]');
  assert.deepStrictEqual(facts.needs, { repo: true, feature: false, alive: 'armed' });
});

test('set, get and show a valid fact', () => {
  const { repo, call, make } = setup();
  try {
    assert.deepStrictEqual(call().lines, ['facts for this repo (manifest ' + call().lines[0].slice(30, 36) + ', 1 file)', 'no facts yet']);
    const saved = call('set', 'build', 'npm', 'run', 'build');
    assert.strictEqual(saved.code, 0);
    assert.deepStrictEqual(saved.lines, ['fact build saved']);
    assert.strictEqual(call('set', 'test', 'npm test').code, 0);
    cache.putFact(make(), 'time.build', 41200);

    const got = call('get', 'build');
    assert.strictEqual(got.code, 0);
    assert.deepStrictEqual(got.lines, ['npm run build']);

    const shown = call('show');
    assert.strictEqual(shown.code, 0);
    assert.match(shown.lines[0], /^facts for this repo \(manifest [0-9a-f]{6}, 1 file\)$/);
    assert.strictEqual(shown.lines[1], 'build   valid  npm run build  (41 s)');
    assert.strictEqual(shown.lines[2], 'test    valid  npm test');
    assert.strictEqual(shown.lines.length, 3);
  } finally {
    repo.cleanup();
  }
});

test('a fact is stale after a manifest edit and names the file', () => {
  const { repo, call } = setup();
  try {
    call('set', 'build', 'npm run build');
    repo.write('package.json', '{"name":"changed"}\n');
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(repo.top, 'package.json'), future, future);

    const got = call('get', 'build');
    assert.strictEqual(got.code, 1);
    assert.deepStrictEqual(got.lines, ['stale']);
    assert.strictEqual(call('show').lines[1], 'build   stale  (manifest changed: package.json)');

    repo.write('tsconfig.json', '{}\n');
    repo.git(['add', 'tsconfig.json']);
    assert.strictEqual(call('show').lines[1], 'build   stale  (manifest changed: tsconfig.json)');

    assert.strictEqual(call('set', 'test', 'npm test').code, 0);
    const after = call('show');
    assert.deepStrictEqual(after.lines.slice(1), ['test    valid  npm test']);
    assert.deepStrictEqual(call('get', 'build').lines, ['missing']);
  } finally {
    repo.cleanup();
  }
});

test('a code edit keeps the facts valid', () => {
  const { repo, call } = setup();
  try {
    call('set', 'start', 'npm start');
    repo.write('src/app.js', 'changed\n');
    assert.strictEqual(call('get', 'start').code, 0);
  } finally {
    repo.cleanup();
  }
});

test('get of a missing key exits 1 and prints missing', () => {
  const { repo, call } = setup();
  try {
    const got = call('get', 'e2e');
    assert.strictEqual(got.code, 1);
    assert.deepStrictEqual(got.lines, ['missing']);
  } finally {
    repo.cleanup();
  }
});

test('refusals: unknown key, secret-like value, long value, usage', () => {
  const { repo, call } = setup();
  try {
    for (const argv of [['get', 'deploy'], ['set', 'deploy', 'x'], ['set', 'time.build', '5']]) {
      const r = call(...argv);
      assert.strictEqual(r.code, 2, argv.join(' '));
      assert.strictEqual(r.err, `forgectl facts: unknown key "${argv[1]}". Keys: build test start e2e lint format runner\n`);
      assert.strictEqual(r.out, '');
    }
    const secret = 'forgectl facts: this value looks like a secret or is too long. Facts hold commands only.\n';
    for (const value of ['dotnet run -- Password=abc', 'curl -H "TOKEN: x"', 'run --apikey =1', 'x'.repeat(301)]) {
      const r = call('set', 'start', value);
      assert.strictEqual(r.code, 1, value.slice(0, 30));
      assert.strictEqual(r.err, secret);
    }
    assert.strictEqual(call('set', 'start', 'x'.repeat(300)).code, 0);
    assert.deepStrictEqual(call('get', 'start').lines, ['x'.repeat(240 - 3) + '...']);
    for (const argv of [['bogus'], ['set', 'build'], ['get'], ['set'], ['clear', 'now'], ['show', 'all']]) {
      const r = call(...argv);
      assert.strictEqual(r.code, 2, argv.join(' '));
      assert.strictEqual(r.err, 'forgectl facts: usage: forgectl facts [show | get <key> | set <key> <value> | clear]\n');
    }
  } finally {
    repo.cleanup();
  }
});

test('clear removes every fact', () => {
  const { repo, call } = setup();
  try {
    call('set', 'build', 'make');
    const cleared = call('clear');
    assert.strictEqual(cleared.code, 0);
    assert.deepStrictEqual(cleared.lines, ['facts cleared']);
    assert.deepStrictEqual(call('show').lines.slice(1), ['no facts yet']);
  } finally {
    repo.cleanup();
  }
});

test('the cache file lives in the personal folder and holds no path of the machine', () => {
  const { repo, call, make } = setup();
  try {
    call('set', 'build', 'make');
    const dir = path.join(make().personal, 'cache');
    const names = fs.readdirSync(dir).filter((name) => /^facts-[0-9a-f]{12}\.json$/.test(name));
    assert.strictEqual(names.length, 1);
    const stored = JSON.parse(fs.readFileSync(path.join(dir, names[0]), 'utf8'));
    assert.deepStrictEqual(stored.files, ['package.json']);
    assert.strictEqual(stored.facts.build.value, 'make');
    assert.ok(!JSON.stringify(stored).includes(repo.root));
  } finally {
    repo.cleanup();
  }
});

test('outside a repository it exits 3', () => {
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'forge-facts-'));
  try {
    let err = '';
    const ctx = ctxFor(dir, { command: 'facts', env: { FORGE_HOME: path.join(dir, 'home') } });
    ctx.stderr = { write(text) { err += text; return true; } };
    assert.strictEqual(facts.run(ctx, []), 3);
    assert.strictEqual(err, 'forgectl: not inside a git repository\n');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
