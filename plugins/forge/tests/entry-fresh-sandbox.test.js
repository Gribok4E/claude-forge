'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, envFor, isolateGit } = require('./helpers/store');
const cache = require('../scripts/lib/cache');
const paths = require('../scripts/lib/paths');
const entrylib = require('../scripts/lib/entrylib');
const check = require('../scripts/doctor/sandbox');

isolateGit();
const SKIP = process.platform === 'win32';

function world(t) {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  t.after(() => repo.cleanup());
  const ctx = ctxFor(repo, { env: envFor(repo), origin: 'cli', command: 'entry' });
  const file = path.join(repo.top, '.claude', 'settings.local.json');
  return {
    ctx,
    settings(data) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(data));
    },
    saved(results) {
      cache.put(ctx, 'doctor', { v: 1, t: ctx.now().toISOString(), forge: ctx.version, repo: paths.repoHash(ctx.repo), quick: false, results });
    },
    block() {
      const fix = check.run(ctx).fix;
      return JSON.parse(fix.slice(fix.indexOf('{')));
    },
  };
}

test('dead end: the saved run says the sandbox is off, then the user adds the block: start is not refused', { skip: SKIP }, (t) => {
  const w = world(t);
  w.saved([Object.assign({ name: 'sandbox' }, check.run(w.ctx))]);
  assert.ok(entrylib.machine(w.ctx).fail, 'the sandbox is off: refused');
  w.settings(w.block());
  assert.deepStrictEqual(entrylib.machine(w.ctx), { line: 'Machine: ok (last doctor run)', fail: null });
  assert.strictEqual(entrylib.refusalOf(w.ctx, 'start', 'an idea', ['text', 'machine']), null);
});

test('wrong state is refused: the saved run says ok and the sandbox is off now; another saved failure stays', { skip: SKIP }, (t) => {
  const w = world(t);
  w.saved([{ name: 'sandbox', status: 'ok', line: 'sandbox on', fix: '' }]);
  w.settings({ sandbox: { enabled: false } });
  const no = entrylib.refusalOf(w.ctx, 'start', 'an idea', ['text', 'machine']);
  assert.match(no.reason, /^the machine check failed: sandbox: /);
  assert.strictEqual(no.hint, 'The user types: /forge:doctor');
  w.settings(w.block());
  w.saved([{ name: 'node', status: 'fail', line: 'node 16 is too old', fix: '' }, { name: 'sandbox', status: 'fail', line: 'sandbox is off', fix: '' }]);
  assert.strictEqual(entrylib.machine(w.ctx).fail, 'node 16 is too old');
});
