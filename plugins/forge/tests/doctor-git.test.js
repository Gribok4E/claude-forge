'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeRepo } = require('./helpers/repo');
const { ctxFor, isolateGit } = require('./helpers/store');
const doctor = require('../scripts/lib/doctor');
const identity = require('../scripts/doctor/git-identity');
const signing = require('../scripts/doctor/git-signing');

isolateGit();

function repoFor(t) {
  const repo = makeRepo({ files: { 'a.txt': 'a\n' } });
  t.after(() => repo.cleanup());
  return repo;
}

test('doctor git-identity: the verdicts', () => {
  assert.deepStrictEqual(identity.judge({ name: true, email: true }), { status: 'ok', line: 'user.name and user.email are set', fix: '' });
  const one = identity.judge({ name: true, email: false });
  assert.strictEqual(one.status, 'warn');
  assert.match(one.line, /^user\.email is not set/);
  const both = identity.judge({ name: false, email: false });
  assert.match(both.line, /^user\.name and user\.email are not set/);
  assert.match(both.fix, /yourself/);
});

test('doctor git-identity: reads the repo and never prints the values', (t) => {
  const repo = repoFor(t);
  const ctx = ctxFor(repo);
  const ok = identity.run(ctx);
  assert.strictEqual(ok.status, 'ok');
  repo.git(['config', '--unset', 'user.name']);
  const warn = identity.run(ctx);
  assert.strictEqual(warn.status, 'warn');
  for (const result of [ok, warn]) {
    const text = JSON.stringify(result);
    assert.ok(!text.includes('Forge Test') && !text.includes('forge-test@example.invalid'));
  }
});

test('doctor git-identity: works outside a repository', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'forge-norepo-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const result = identity.run({ repo: null, cwd: dir });
  assert.deepStrictEqual([result.status, result.line.startsWith('user.name and user.email are not set')], ['warn', true]);
});

test('doctor git-signing: the verdicts', () => {
  assert.deepStrictEqual(signing.judge({ on: false, format: 'openpgp', keyFile: null, keyFileExists: null }), { status: 'ok', line: 'commit signing is off', fix: '' });
  assert.strictEqual(signing.judge({ on: true, format: 'ssh', keyFile: 'k', keyFileExists: true }).line, 'commit signing is on (ssh), the key file exists');
  const missing = signing.judge({ on: true, format: 'ssh', keyFile: 'k', keyFileExists: false });
  assert.strictEqual(missing.status, 'warn');
  assert.match(missing.fix, /never turns signing off/);
  const gpg = signing.judge({ on: true, format: 'openpgp', keyFile: null, keyFileExists: null });
  assert.strictEqual(gpg.status, 'ok');
  assert.match(gpg.line, /^commit signing is on \(openpgp\)\. Forge cannot check the key/);
});

test('doctor git-signing: reads the repo and never prints the key path', (t) => {
  const repo = repoFor(t);
  const ctx = ctxFor(repo);
  assert.strictEqual(signing.run(ctx).line, 'commit signing is off');
  const key = path.join(repo.root, 'secret key.pub');
  repo.git(['config', 'commit.gpgsign', 'true']);
  repo.git(['config', 'gpg.format', 'ssh']);
  repo.git(['config', 'user.signingkey', key]);
  const warn = signing.run(ctx);
  assert.strictEqual(warn.status, 'warn');
  assert.ok(!JSON.stringify(warn).includes('secret key'));
  fs.writeFileSync(key, 'ssh-ed25519 AAAA\n');
  assert.strictEqual(signing.run(ctx).status, 'ok');
  assert.strictEqual(repo.git(['config', '--get', 'commit.gpgsign']), 'true');
});

test('doctor git checks: the doctor library runs both from a folder', async (t) => {
  const repo = repoFor(t);
  const dir = path.join(repo.root, 'checks');
  fs.mkdirSync(dir);
  for (const name of ['git-identity', 'git-signing']) {
    const file = path.join(__dirname, '..', 'scripts', 'doctor', name + '.js');
    fs.writeFileSync(path.join(dir, name + '.js'), `module.exports = require(${JSON.stringify(file)});\n`);
  }
  const results = await doctor.runAll(ctxFor(repo), { dir });
  assert.deepStrictEqual(results.map((item) => [item.name, item.status]), [['git-identity', 'ok'], ['git-signing', 'ok']]);
});
